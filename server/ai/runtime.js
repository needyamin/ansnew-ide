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
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { modelForTask, pathForModel, importDirFor, isColibriBackend } from './models.js';
import { defaultThreads, canLoadModel, KV_MARGIN } from './hardware.js';
import { getConfig } from './config.js';
import { CONTINUE_INSTRUCTION } from './prompts.js';
import { CONTINUATION_TAIL_CHARS, OVERLAP_CHARS, tailOf, mergeContinuation, sealFence } from './continuation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const LLAMA_SERVER = path.join(PROJECT_ROOT, 'vendor', 'llama', 'llama-server.exe');
const COLIBRI_DIR = process.env.SPID3R_COLIBRI_DIR || path.join(PROJECT_ROOT, 'vendor', 'colibri');

const HOST = '127.0.0.1';
const PORT_SCAN_START = 8191;
/** 40 ports, not 10: every orphaned server from a crashed session holds one,
 *  and ten attempts made a crowded machine unable to start at all. */
const PORT_SCAN_ATTEMPTS = 40;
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
      model: this.modelEntry
        ? { id: this.modelEntry.id, task: this.modelEntry.task, file: this.modelEntry.file, chatTemplate: this.modelEntry.chatTemplate ?? null }
        : null,
      port: this.port,
      activeRequests: this.requests.size,
      lastUsedAt: this.lastUsed,
      // Which engine family is resident — llama-server or colibri — so the
      // switcher can show what is actually loaded rather than what is chosen.
      backend: this.backendTag ?? 'cpu',
      // The persisted chat preference; the renderer's switcher initialises
      // from this so the choice survives reloads.
      preferredChatModelId: getConfig().chatModelId ?? null,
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
    const preferredId = task === 'chat' ? getConfig().chatModelId : null;
    const entry = await modelForTask(task, preferredId);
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

      const memory = canLoadModel(entry.bytes, entry.ramBytes ?? null);
      if (!memory.ok) {
        // Two bases: llama entries gate on file size + KV margin; colibri MoE
        // entries (when the manifest carries ramBytes) gate on the backend's
        // published RAM profile — its experts are memory-mapped, so the file
        // size is not the RAM need.
        const need = memory.ramOverride
          ? `the backend RAM profile ${Math.round(memory.requiredBytes / 1e9)} GB (experts are memory-mapped)`
          : `including a ${Math.round(KV_MARGIN * 100)}% KV margin`;
        throw new Error(
          `not enough free memory to load ${entry.id} (need ~${Math.round(memory.requiredBytes / 1e6)} MB ` +
            `${need}, free ${Math.round(memory.freeBytes / 1e6)} MB)`
        );
      }
      return await this.#start(entry);
    } catch (err) {
      this.phase = 'error';
      this.lastError = err.message;
      // Start failures were invisible in the log — twice a memory refusal and
      // a port exhaustion surfaced only as a client-side timeout.
      this.onLog(`[ai] start failed: ${err.message}`);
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
      const timer = setTimeout(resolve, 8000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.#stopChild(child);
    await exited;
    if (this.child === child) this.child = null;
    this.onLog(`[ai] evicted ${this.modelEntry?.id ?? 'server'} (${reason})`);
    this.modelEntry = null;
    this.port = null;
    this.apiKey = null;
    this.backendTag = null;
    this.gatewayModelId = null;
    this.threads = null;
    this.ctxTokens = null;
    this.residentBytes = 0;
    this.startedAt = null;
    this.phase = 'stopped';
  }

  /**
   * Stops one server child. A plain `child.kill()` is enough for llama-server,
   * but the colibri path is `cmd.exe → python gateway → qwen36.exe`: on
   * Windows a killed parent leaves its children running (measured: cmd.exe
   * died, the engine held its port and 2.5 GB). taskkill /T kills the tree.
   */
  #stopChild(child) {
    if (this.backendTag === 'colibri' && process.platform === 'win32' && child.pid) {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      return;
    }
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }

  async #start(entry) {
    this.intentionalStop = false;
    this.phase = 'starting';
    this.lastError = null;
    const colibri = isColibriBackend(entry);
    this.backendTag = colibri ? 'colibri' : 'llama-server';
    this.gatewayModelId = entry.gatewayModelId ?? null;
    const port = await findFreePort(PORT_SCAN_START);
    const apiKey = randomBytes(24).toString('base64url');

    const cfg = getConfig();
    const threads = cfg.threads ?? defaultThreads();
    const ctxTokens = entry.contextTokens || cfg.contextTokens;

    let child;
    const startedAt = Date.now();
    if (colibri) {
      // The colibri gateway is `coli serve`: one OpenAI-compatible HTTP/SSE
      // server (Python launcher + the C qwen36 engine as its child). It takes
      // an imported model directory, not the GGUF. Threads go through
      // OMP_NUM_THREADS — the engine reads it at startup.
      //
      // No `--ctx`: colibri sizes its own context, and pinning it from here
      // overrode the engine's choice for no reason. The 8 K→16 K change we made
      // for llama-server was a workaround for our own prompt budget, not a
      // property of the model. Same for the output cap — see `generate`.
      const args = [
        'serve',
        '--model', importDirFor(entry),
        '--host', HOST,
        '--port', String(port),
        '--api-key', apiKey,
        '--no-think',
        '--model-id', entry.gatewayModelId || entry.id,
      ];
      child = spawn('cmd.exe', ['/c', 'coli.cmd', ...args], {
        cwd: COLIBRI_DIR,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, OMP_NUM_THREADS: String(threads) },
      });
    } else {
      const args = [
        '-m', pathForModel(entry),
        '--host', HOST,
        '--port', String(port),
        '-t', String(threads),
        '-c', String(ctxTokens),
        '--cache-reuse', '256',
        '--api-key', apiKey,
      ];
      child = spawn(LLAMA_SERVER, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    }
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

    // Colibri's engine memory-maps 2.5 GB of ternary weights on first use and
    // its gateway answers /health only after that — a cold start measured past
    // 100 s once, so the deadline is backend-aware.
    const deadline = Date.now() + (colibri ? 180000 : HEALTH_TIMEOUT_MS);
    for (;;) {
      if (Date.now() > deadline) {
        if (this.child) this.#stopChild(this.child);
        this.phase = 'error';
        this.lastError = `inference server did not become healthy within ${HEALTH_TIMEOUT_MS} ms`;
        throw new Error(`inference server did not become healthy within ${HEALTH_TIMEOUT_MS} ms. Tail: ${logs.slice(-6).join('').slice(-500)}`);
      }
      try {
        // Each attempt is bounded: a gateway that accepts TCP but stalls (cold
        // engine load, antivirus, slow first paint) must not hang this loop
        // forever — the deadline below is what bounds startup, and an
        // un-timeouted fetch never lets the loop reach it. Measured: a stalled
        // colibri gateway kept #start alive past 120 s with no log at all.
        const res = await fetch(`http://${HOST}:${port}/health`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) {
          // Colibri reports healthy as soon as the gateway is up, but loads the
          // weights lazily on the first completion — measured cold start past
          // 100 s. Force that load now: "ready" must mean ready to answer, not
          // "port open". A failed warm-up is logged, not fatal — the first real
          // request will surface the same error with full context.
          if (colibri) {
            const warmStart = Date.now();
            try {
              const warm = await fetch(`http://${HOST}:${port}/v1/chat/completions`, {
                method: 'POST',
                // Bounded well below the client's 90 s silence watchdog: if the
                // load stalls, the switch still completes and the first real
                // chat pays whatever remains of the load.
                signal: AbortSignal.timeout(45000),
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                body: JSON.stringify({
                  model: entry.gatewayModelId || entry.id,
                  messages: [{ role: 'user', content: 'warm' }],
                  max_tokens: 1,
                  temperature: 0,
                  stream: false,
                }),
              });
              this.onLog(`[ai] colibri warm-up: HTTP ${warm.status} in ${Date.now() - warmStart} ms`);
            } catch (warmErr) {
              this.onLog(`[ai] colibri warm-up failed after ${Date.now() - warmStart} ms (non-fatal): ${warmErr.message}`);
            }
          }
          this.phase = 'ready';
          this.lastError = null;
          this.port = port;
          this.apiKey = apiKey;
          this.modelEntry = entry;
          this.restartAttempts = 0;
          this.lastUsed = Date.now();
          this.startedAt = Date.now();
          this.threads = threads;
          // colibri picks its own context size, so reporting a number here
          // would be a lie the status bar repeats back to the user.
          this.ctxTokens = colibri ? null : ctxTokens;
          // Weights + the documented KV margin — the same arithmetic the
          // memory check uses, so the reported figure and the gate agree.
          this.residentBytes = Math.round(entry.bytes * (1 + KV_MARGIN));
          this.onLog(
            `[ai] ready: ${entry.id} on :${port} in ${Date.now() - startedAt} ms (${threads} threads, ctx ${
              colibri ? 'colibri default' : ctxTokens
            })`
          );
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
      // Must be the tree-kill, not child.kill(): a colibri child is
      // cmd.exe → python gateway → qwen36.exe, and a plain kill orphans the
      // engine — measured at ~2.8 GB per leaked process, five of which ate
      // every spare gigabyte and tripped the memory guard on the next start.
      this.#stopChild(this.child);
      this.child = null;
    }
    this.phase = 'stopped';
    this.port = null;
    this.apiKey = null;
    this.modelEntry = null;
    this.backendTag = null;
    this.gatewayModelId = null;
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
   *
   * `continueOnLength` closes the truncation hole. llama-server reports
   * `finish_reason: "length"` when it hits `max_tokens`; without reading that
   * field a half-written function was indistinguishable from a finished one,
   * and the caller silently dropped it at parse-validation. With it, a reply
   * that ran out of budget is resumed — the tail is handed back as an
   * assistant turn and the model is asked to keep going — up to
   * `maxContinuations` rounds or `continuationBudgetChars` total characters,
   * whichever comes first. Only the chat path qualifies: the raw completions
   * path is the FIM infiller, whose short output is a snippet by design.
   */
  async generate({
    requestId,
    prompt,
    messages,
    fileKey,
    maxTokens = 128,
    temperature = 0.0,
    onToken = () => {},
    continueOnLength = false,
    maxContinuations = 0,
    continuationBudgetChars = 12000,
  }) {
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
    let completionTokens = 0;
    let pieces = 0;
    let finishReason = null;
    let continuations = 0;
    const canContinue = continueOnLength && isChat;
    const maxRounds = canContinue ? Math.max(1, maxContinuations + 1) : 1;
    try {
      for (let round = 0; round < maxRounds; round += 1) {
        // The two gateways speak the same OpenAI shapes but not the same extra
        // fields: cache_prompt / stream_options are llama-server extensions the
        // colibri gateway has no use for, and colibri requires the model id it
        // was started with (`--model-id`) on every request.
        const colibri = this.backendTag === 'colibri';
        // colibri's own output limit is the right one: its engine decides when
        // to stop, and imposing `max_tokens` here cut answers that the server
        // would have finished on its own. llama-server keeps the explicit cap —
        // it stops when told and needs a number to stop at.
        const outputCap = colibri ? {} : { max_tokens: maxTokens };
        const body = isChat
          ? {
              messages:
                round === 0
                  ? messages
                  : [
                      ...messages,
                      { role: 'assistant', content: tailOf(text, CONTINUATION_TAIL_CHARS) },
                      { role: 'user', content: CONTINUE_INSTRUCTION },
                    ],
              ...outputCap,
              temperature,
              stream: true,
              ...(colibri
                ? { model: this.gatewayModelId || this.modelEntry?.id }
                : { cache_prompt: true, stream_options: { include_usage: true } }),
            }
          : { prompt, ...outputCap, temperature, stream: true, cache_prompt: true };
        const res = await fetch(`${this.baseUrl}${isChat ? '/v1/chat/completions' : '/v1/completions'}`, {
          method: 'POST',
          signal: ac.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`inference server HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        /** The text a continuation round was asked to resume from. */
        const carry = round === 0 ? '' : text.slice(-OVERLAP_CHARS);
        let roundRaw = '';
        /** Characters this round actually contributed after the seam was cleaned. */
        let roundAdded = 0;
        /** Round 0 streams straight through; later rounds buffer their head. */
        let headFlushed = round === 0;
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
            const choice = obj.choices?.[0];
            // Why generation stopped. `length` means the token cap cut it off,
            // which is the only signal that a continuation is owed.
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            const delta = choice?.delta?.content ?? choice?.text ?? '';
            if (obj.usage) {
              usage = obj.usage;
              completionTokens += obj.usage.completion_tokens ?? 0;
            }
            if (!delta) continue;
            if (ttfb === null) ttfb = performance.now() - t0;
            pieces += 1;
            if (headFlushed) {
              text += delta;
              roundAdded += delta.length;
              onToken(delta);
              continue;
            }
            // Hold the head of a continuation round until the repeated tail can
            // be measured, so the repeat never reaches the screen.
            roundRaw += delta;
            if (roundRaw.length < OVERLAP_CHARS) continue;
            headFlushed = true;
            const merged = mergeContinuation(carry, roundRaw);
            text += merged;
            roundAdded += merged.length;
            if (merged) onToken(merged);
          }
        }
        // A short continuation round never reaches the overlap window; splice
        // what it did produce rather than dropping it.
        if (!headFlushed) {
          const merged = mergeContinuation(carry, roundRaw);
          text += merged;
          roundAdded += merged.length;
          if (merged) onToken(merged);
        }

        if (finishReason !== 'length') break;
        // The FIM path never continues: its short output is a snippet by
        // design, so `length` there means "the snippet is done", not "cut off".
        if (!canContinue) break;
        if (continuations >= maxContinuations) break;
        if (text.length >= continuationBudgetChars) break;
        // A round that added nothing means the model is echoing what it was
        // given; another pass would cost a full prefill and change nothing.
        if (round > 0 && roundAdded === 0) break;
        continuations += 1;
        this.onLog(
          `[ai] generate ${requestId} hit the token cap; continuing (${continuations}/${maxContinuations})`
        );
      }

      // A reply cut off inside a fence leaves the block unparseable. Closing it
      // keeps the partial code readable and lets the caller's parse check give
      // an honest verdict instead of "no code found".
      text = sealFence(text);

      const totalMs = Math.round(performance.now() - t0);
      const genTokens = completionTokens || pieces;
      this.lastPerf = {
        at: Date.now(),
        task: isChat ? 'chat' : 'completion',
        model: this.modelEntry?.id ?? null,
        ttfbMs: ttfb != null ? Math.round(ttfb) : null,
        totalMs,
        promptTokens: usage?.prompt_tokens ?? null,
        genTokens,
        genTokPerSec: null,
      };
      this.onLog(
        `[ai] generate ${requestId} finished in ${totalMs} ms (${pieces} chunks, ${text.length} chars${
          continuations ? `, ${continuations} continuation(s)` : ''
        })`
      );
      // Generation rate excludes prompt processing. Phase 1's table divided by
      // total time, which understated decode speed by 2× on long prompts —
      // fixed here, and the correction is recorded in plan §14 Phase 7.
      const genMs = totalMs - (ttfb ?? totalMs);
      const genTokPerSec = genMs > 0 ? Math.round((genTokens / (genMs / 1000)) * 10) / 10 : null;
      this.lastPerf = { ...this.lastPerf, genTokens, genTokPerSec };
      return { text, ttfbMs: this.lastPerf.ttfbMs, totalMs, genTokens, genTokPerSec, finishReason, continuations };
    } catch (err) {
      // Surface why a request never answered — a silent hang is the worst
      // failure mode this pane has had, and it is invisible in the log alone.
      const elapsedMs = Math.round(performance.now() - t0);
      this.onLog(
        `[ai] generate ${requestId} aborted after ${elapsedMs} ms (${pieces} chunks, ${text.length} chars so far): ${err.message}`
      );
      throw err;
    } finally {
      this.requests.delete(requestId);
      if (fileKey && this.fileRequests.get(fileKey) === requestId) this.fileRequests.delete(fileKey);
    }
  }
}
