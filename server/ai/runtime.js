/**
 * AI inference runtime — plan.md §2 Component B / §14 Phase 2.
 *
 * Owns the llama-server child process and all requests to it. The renderer
 * never talks to the inference server; it talks to the bridge, which talks to
 * this module.
 *
 * Security posture (plan §13 / decision #16):
 * - The only child this module ever spawns is the bundled llama-server with
 *   fixed arguments and a per-session API key. No model output ever reaches a
 *   shell or a command line.
 * - The server binds to loopback only, on a port chosen by probing for a free
 *   one, and every request carries the session key so no other local process
 *   can drive it.
 * - An idle server is stopped after ten minutes; the IDE degrades gracefully
 *   the same way it does when the language server dies (plan §8, §11).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { modelForTask, pathForModel } from './models.js';
import { defaultThreads, canLoadModel, KV_MARGIN } from './hardware.js';
import { getConfig } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const LLAMA_SERVER = path.join(PROJECT_ROOT, 'vendor', 'llama', 'llama-server.exe');

const HOST = '127.0.0.1';
const PORT_SCAN_START = 8191;
const PORT_SCAN_ATTEMPTS = 10;
const HEALTH_TIMEOUT_MS = 60000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Finds a free loopback port by binding and releasing. */
function findFreePort(startPort) {
  return new Promise((resolve, reject) => {
    let port = startPort;
    let attempts = 0;
    const tryNext = () => {
      if (attempts++ >= PORT_SCAN_ATTEMPTS) {
        reject(new Error('no free port found for the inference server'));
        return;
      }
      const probe = net.createServer();
      probe.once('error', () => {
        port += 1;
        tryNext();
      });
      probe.once('listening', () => {
        probe.close(() => resolve(port));
      });
      probe.listen(port, HOST);
    };
    tryNext();
  });
}

export class AiRuntime {
  constructor({ onLog = () => {} } = {}) {
    this.onLog = onLog;
    this.child = null;
    this.phase = 'stopped'; // stopped | starting | ready | error
    this.modelEntry = null;
    this.port = null;
    this.apiKey = null;
    this.startingPromise = null;
    /** Which model the in-flight startup is for — see ensureStarted. */
    this.startingFor = null;
    this.intentionalStop = false;
    this.restartAttempts = 0;
    this.requests = new Map(); // requestId -> AbortController
    this.fileRequests = new Map(); // fileKey -> requestId (same-file preemption)
    this.lastUsed = Date.now();
    /** Phase 7 reporting: what the resident server is actually doing. */
    this.startedAt = null;
    this.threads = null;
    this.ctxTokens = null;
    this.residentBytes = 0;
    this.lastPerf = null;
    this.lastError = null;
    this.idleTimer = setInterval(() => this.stopIfIdle(), 60000);
    this.idleTimer.unref();
  }

  get baseUrl() {
    return this.port ? `http://${HOST}:${this.port}` : null;
  }

  status() {
    return {
      phase: this.phase,
      model: this.modelEntry ? { id: this.modelEntry.id, task: this.modelEntry.task, file: this.modelEntry.file } : null,
      port: this.port,
      activeRequests: this.requests.size,
      lastUsedAt: this.lastUsed,
      // Phase 7 performance reporting (§8: report the numbers, don't imply them)
      backend: 'cpu',
      threads: this.threads,
      ctxTokens: this.ctxTokens,
      residentBytes: this.residentBytes,
      startedAt: this.startedAt,
      perf: this.lastPerf,
      lastError: this.lastError,
    };
  }

  stopIfIdle() {
    const idleStopMs = getConfig().idleStopMinutes * 60000;
    if (this.phase === 'ready' && this.requests.size === 0 && Date.now() - this.lastUsed > idleStopMs) {
      this.onLog('[ai] idle — stopping inference server');
      void this.stop();
    }
  }

  /**
   * Starts the server for a task's model, reusing it if it is already running
   * with the same weights. Concurrent callers share one startup promise.
   *
   * Comparison is by model id, not task: one entry can serve several tasks
   * (Phase 6 routes generate/refactor to the code model), and switching between
   * two tasks on the same weights must not reload a 1.1 GB file.
   */
  async ensureStarted(task) {
    const entry = await modelForTask(task);
    if (!entry) {
      const msg = `no ${task} model found on disk. Expected under ${path.dirname(LLAMA_SERVER).replace('vendor\\llama', '')}… — see models/manifests/models.json`;
      this.phase = 'error';
      this.lastError = msg;
      throw new Error(msg);
    }
    if (this.phase === 'ready' && this.modelEntry?.id === entry.id) {
      this.lastUsed = Date.now();
      return this.status();
    }

    // Never let background ghost-text completion evict an active chat/code model
    // while a user-initiated request is still running.
    if (
      task === 'completion' &&
      this.requests.size > 0 &&
      this.modelEntry &&
      !(this.modelEntry.tasks ?? [this.modelEntry.task]).includes('completion')
    ) {
      throw Object.assign(new Error('skipped inline completion while AI is busy'), { name: 'AbortError' });
    }

    if (this.startingPromise) {
      // A different model is already loading. Wait for it, then re-enter —
      // returning the wrong model's status would make the next request run on
      // weights it did not ask for.
      if (this.startingFor === entry.id) return this.startingPromise;
      await this.startingPromise.catch(() => {});
      return this.ensureStarted(task);
    }

    this.startingPromise = this.#prepareAndStart(entry).finally(() => {
      this.startingPromise = null;
      this.startingFor = null;
    });
    this.startingFor = entry.id;
    return this.startingPromise;
  }

  /**
   * One server at a time (plan §8 memory rule).
   *
   * Phase 6 could ask for the chat model while the code model was resident;
   * without eviction that leaves two llama-server processes holding ~4.2 GB —
   * a leak that only shows up as "the machine got slow". Evict first, then
   * check memory against what is actually free, then start.
   */
  async #prepareAndStart(entry) {
    try {
      if (this.child) {
        await this.#killChild(`switching to ${entry.id}`);
      }

      const memory = canLoadModel(entry.bytes);
      if (!memory.ok) {
        throw new Error(
          `not enough free memory to load ${entry.id} (need ~${Math.round(memory.requiredBytes / 1e6)} MB ` +
            `including a ${Math.round(KV_MARGIN * 100)}% KV margin, free ${Math.round(memory.freeBytes / 1e6)} MB)`
        );
      }
      return await this.#start(entry);
    } catch (err) {
      this.phase = 'error';
      this.lastError = err.message;
      throw err;
    }
  }

  /** Kills the resident server and waits for the OS to release it. */
  async #killChild(reason) {
    const child = this.child;
    if (!child) return;
    // Suppress the crash-restart path: this exit is ours.
    this.intentionalStop = true;
    const exited = new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    await exited;
    if (this.child === child) this.child = null;
    this.onLog(`[ai] evicted ${this.modelEntry?.id ?? 'server'} (${reason})`);
    this.modelEntry = null;
    this.port = null;
    this.apiKey = null;
    this.threads = null;
    this.ctxTokens = null;
    this.residentBytes = 0;
    this.startedAt = null;
    this.phase = 'stopped';
  }

  async #start(entry) {
    this.intentionalStop = false;
    this.phase = 'starting';
    this.lastError = null;
    const port = await findFreePort(PORT_SCAN_START);
    const apiKey = randomBytes(24).toString('base64url');

    const cfg = getConfig();
    const threads = cfg.threads ?? defaultThreads();
    const ctxTokens = entry.contextTokens || cfg.contextTokens;
    const args = [
      '-m', pathForModel(entry),
      '--host', HOST,
      '--port', String(port),
      '-t', String(threads),
      '-c', String(ctxTokens),
      '--cache-reuse', '256',
      '--api-key', apiKey,
    ];

    const startedAt = Date.now();
    const child = spawn(LLAMA_SERVER, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    const logs = [];
    const collect = (d) => {
      logs.push(d.toString());
      if (logs.length > 200) logs.shift();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('exit', (code) => {
      // Only react if this is still the child we own — a stale exit from a
      // server we already replaced must not trigger a restart.
      if (this.child !== child) return;
      this.child = null;
      if (this.intentionalStop) return;
      // Capture before overwriting: 'starting' vs 'ready' decides whether a
      // crash-restart is meaningful.
      const wasStarting = this.phase === 'starting';
      this.phase = 'error';
      if (wasStarting) {
        // Phase 9 finding: a server that never reached healthy would re-enter
        // the crash-restart loop and retry the identical failure three times
        // (corrupt weights, bad port, missing DLL). Report, don't loop.
        this.lastError = `inference server exited during startup (code=${code})`;
        this.onLog(`[ai] server exited during startup (code=${code}) — not restarting`);
        return;
      }
      // Crash restart with capped backoff — mirrors the language-server policy.
      const restartLimit = getConfig().restartLimit;
      this.restartAttempts++;
      if (this.restartAttempts <= restartLimit) {
        const delay = 1000 * 2 ** (this.restartAttempts - 1);
        this.lastError = `inference server exited (code=${code}); restarting…`;
        this.onLog(`[ai] server exited (code=${code}); restart ${this.restartAttempts}/${restartLimit} in ${delay} ms`);
        setTimeout(() => {
          if (!this.intentionalStop && this.modelEntry) {
            this.#start(this.modelEntry).catch((err) => {
              this.lastError = err.message;
              this.onLog(`[ai] restart failed: ${err.message}`);
            });
          }
        }, delay);
      } else {
        this.lastError = `inference server exited ${restartLimit} times (code=${code})`;
        this.onLog(`[ai] server exited ${restartLimit} times; giving up. Tail: ${logs.slice(-6).join('').slice(-500)}`);
      }
    });

    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    for (;;) {
      if (Date.now() > deadline) {
        this.child?.kill();
        this.phase = 'error';
        this.lastError = `inference server did not become healthy within ${HEALTH_TIMEOUT_MS} ms`;
        throw new Error(`inference server did not become healthy within ${HEALTH_TIMEOUT_MS} ms. Tail: ${logs.slice(-6).join('').slice(-500)}`);
      }
      try {
        const res = await fetch(`http://${HOST}:${port}/health`, { headers: { Authorization: `Bearer ${apiKey}` } });
        if (res.ok) {
          this.phase = 'ready';
          this.lastError = null;
          this.port = port;
          this.apiKey = apiKey;
          this.modelEntry = entry;
          this.restartAttempts = 0;
          this.lastUsed = Date.now();
          this.startedAt = Date.now();
          this.threads = threads;
          this.ctxTokens = ctxTokens;
          // Weights + the documented KV margin — the same arithmetic the
          // memory check uses, so the reported figure and the gate agree.
          this.residentBytes = Math.round(entry.bytes * (1 + KV_MARGIN));
          this.onLog(`[ai] ready: ${entry.id} on :${port} in ${Date.now() - startedAt} ms (${threads} threads, ctx ${ctxTokens})`);
          return this.status();
        }
      } catch {
        /* not up yet */
      }
      if (this.child === null) throw new Error(`inference server exited during startup. Tail: ${logs.slice(-6).join('').slice(-500)}`);
      await sleep(200);
    }
  }

  /**
   * Stops the inference server and waits for the OS to release it.
   *
   * Awaited on purpose: `stop → start` must not race a half-dead child, or the
   * new server spawns while the old one still holds its port and memory —
   * found by the Phase 9 shutdown test, where "stop" returned before Windows
   * had torn the process down.
   */
  async stop() {
    this.intentionalStop = true;
    this.lastError = null;
    for (const ac of this.requests.values()) ac.abort();
    this.requests.clear();
    await this.#killChild('stopped');
    this.restartAttempts = 0;
  }

  /**
   * Best-effort teardown for process exit — the parent is dying, so there is
   * no event loop left to await anything on. `child.kill()` still issues the
   * OS-level termination, which is what the Phase 9 orphan test measures.
   */
  shutdown() {
    clearInterval(this.idleTimer);
    this.intentionalStop = true;
    this.lastError = null;
    for (const ac of this.requests.values()) ac.abort();
    this.requests.clear();
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        /* already gone */
      }
      this.child = null;
    }
    this.phase = 'stopped';
    this.port = null;
    this.apiKey = null;
    this.modelEntry = null;
    this.threads = null;
    this.ctxTokens = null;
    this.residentBytes = 0;
    this.startedAt = null;
  }

  cancel(requestId) {
    const ac = this.requests.get(requestId);
    if (ac) {
      ac.abort();
      this.requests.delete(requestId);
    }
  }

  // NOTE: there is deliberately no `cancelAll()` here. One existed and the
  // socket close handler called it, so every one-shot `status` socket that
  // closed killed the chat request streaming on the main socket. Cancellation
  // must stay scoped to the ids a socket actually started (socket.js `owned`).

  /**
   * Runs a generation. Either `prompt` (raw /v1/completions — FIM and
   * benchmark paths) or `messages` (OpenAI chat format — chat task).
   * `onToken(delta)` streams as pieces arrive. Resolves with timing.
   *
   * `fileKey` enables same-file preemption (§10): a newer request for the
   * same file cancels the older in-flight one, because its answer would only
   * describe code the user has already changed. The preempted request's
   * caller observes an AbortError.
   */
  async generate({ requestId, prompt, messages, fileKey, maxTokens = 128, temperature = 0.0, onToken = () => {} }) {
    if (this.phase !== 'ready') throw new Error('inference server is not running');
    this.lastUsed = Date.now();
    if (fileKey) {
      const previous = this.fileRequests.get(fileKey);
      if (previous && previous !== requestId) {
        this.cancel(previous);
      }
      this.fileRequests.set(fileKey, requestId);
    }
    const ac = new AbortController();
    this.requests.set(requestId, ac);
    const isChat = Array.isArray(messages);
    const t0 = performance.now();
    let ttfb = null;
    let text = '';
    let usage = null;
    let pieces = 0;
    try {
      const res = await fetch(`${this.baseUrl}${isChat ? '/v1/chat/completions' : '/v1/completions'}`, {
        method: 'POST',
        signal: ac.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(
          isChat
            ? {
                messages,
                max_tokens: maxTokens,
                temperature,
                stream: true,
                cache_prompt: true,
                // Without this llama-server omits `usage` on streamed chat
                // replies, and the performance report has no prompt-token count.
                stream_options: { include_usage: true },
              }
            : { prompt, max_tokens: maxTokens, temperature, stream: true, cache_prompt: true }
        ),
      });
      if (!res.ok) throw new Error(`inference server HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === '[DONE]') continue;
          let obj;
          try {
            obj = JSON.parse(payload);
          } catch {
            continue;
          }
          const delta = obj.choices?.[0]?.delta?.content ?? obj.choices?.[0]?.text ?? '';
          if (obj.usage) usage = obj.usage;
          if (delta) {
            if (ttfb === null) ttfb = performance.now() - t0;
            pieces++;
            text += delta;
            onToken(delta);
          }
        }
      }

      const totalMs = Math.round(performance.now() - t0);
      // Generation rate excludes prompt processing. Phase 1's table divided by
      // total time, which understated decode speed by 2× on long prompts —
      // fixed here, and the correction is recorded in plan §14 Phase 7.
      const genTokens = usage?.completion_tokens ?? pieces;
      const genMs = totalMs - (ttfb ?? totalMs);
      const genTokPerSec = genMs > 0 ? Math.round((genTokens / (genMs / 1000)) * 10) / 10 : null;
      this.lastPerf = {
        at: Date.now(),
        task: isChat ? 'chat' : 'completion',
        model: this.modelEntry?.id ?? null,
        ttfbMs: ttfb != null ? Math.round(ttfb) : null,
        totalMs,
        promptTokens: usage?.prompt_tokens ?? null,
        genTokens,
        genTokPerSec,
      };
      return { text, ttfbMs: this.lastPerf.ttfbMs, totalMs, genTokens, genTokPerSec };
    } finally {
      this.requests.delete(requestId);
      if (fileKey && this.fileRequests.get(fileKey) === requestId) this.fileRequests.delete(fileKey);
    }
  }
}
