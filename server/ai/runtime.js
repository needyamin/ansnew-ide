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
import { modelForTask, pathForModel, MODELS_DIR } from './models.js';
import { isCustomModelId, providerForId, probeProvider, chatEndpointFor, hostOf, describeEndpointHttp } from './providers.js';
import { defaultThreads, canLoadModel, KV_MARGIN } from './hardware.js';
import { getConfig } from './config.js';
import { CONTINUE_INSTRUCTION } from './prompts.js';
import { CONTINUATION_TAIL_CHARS, OVERLAP_CHARS, tailOf, mergeContinuation, sealFence } from './continuation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const LLAMA_SERVER = path.join(PROJECT_ROOT, 'vendor', 'llama', 'llama-server.exe');

const HOST = '127.0.0.1';
const PORT_SCAN_START = 8191;
/** 40 ports, not 10: every orphaned server from a crashed session holds one,
 *  and ten attempts made a crowded machine unable to start at all. */
const PORT_SCAN_ATTEMPTS = 40;
const HEALTH_TIMEOUT_MS = 60000;
/**
 * How long a custom endpoint has to answer with response headers. Under the
 * renderer's 90 s silence watchdog on purpose: the user should see "did not
 * answer within 60 s", not a generic timeout with no name attached.
 */
const REMOTE_CONNECT_MS = 60000;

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
    /**
     * Active custom endpoint, when chat runs on a remote OpenAI-compatible
     * server instead of local weights: { id, label, baseUrl, apiKey, model }.
     *
     * There is no child process to own, so this is the whole "engine". It is
     * deliberately separate from `port`/`apiKey`: `baseUrl` reads this first,
     * which is what keeps `#killChild`'s teardown from turning a remote chat
     * into a request to a dead loopback port.
     */
    this.remote = null;
    /**
     * Provider ids already probed successfully in this session. The probe is
     * one real token, and chat re-enters `ensureStarted` on every message, so
     * paying it once per endpoint (and again only after a failure) is the
     * difference between "honest switch" and "a token of tax on every turn".
     * A later outage is not hidden: the request itself fails with the same
     * mapped message the probe would have produced.
     */
    this.remoteOk = new Set();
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

  /**
   * Where requests go. A custom endpoint wins over the loopback port because
   * the two are mutually exclusive by construction: `#startRemote` clears the
   * local engine and `#prepareAndStart` clears the remote one.
   */
  get baseUrl() {
    if (this.remote) return this.remote.baseUrl;
    return this.port ? `http://${HOST}:${this.port}` : null;
  }

  status() {
    return {
      phase: this.phase,
      model: this.modelEntry
        ? { id: this.modelEntry.id, task: this.modelEntry.task, file: this.modelEntry.file, chatTemplate: this.modelEntry.chatTemplate ?? null }
        : null,
      port: this.port,
      /** Set only while a custom endpoint is the resident chat engine. */
      endpoint: this.remote
        ? { id: this.remote.id, label: this.remote.label, host: hostOf(this.remote.baseUrl), model: this.remote.model }
        : null,
      activeRequests: this.requests.size,
      lastUsedAt: this.lastUsed,
      // Which engine family is resident — llama-server or remote — so the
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

    // A custom endpoint has no weights, no child process and no memory gate,
    // and it serves chat only. Branch *before* modelForTask: otherwise a remote
    // selection falls through to the manifest, and the local start path evicts
    // it — leaving the user's endpoint looking broken the first time they
    // press Generate.
    if (isCustomModelId(preferredId)) return this.#ensureRemote(preferredId);

    const entry = await modelForTask(task, preferredId);
    if (!entry) {
      // With chat on a custom API, "no code model" is the expected state of a
      // machine that never downloaded weights — say why, instead of pointing at
      // a manifest the user has no reason to care about.
      const remoteHint = isCustomModelId(getConfig().chatModelId)
        ? ' Chat is set to a custom API, which serves chat only — Generate, Refactor, Multi-file and inline completion still need local weights.'
        : '';
      const msg = `no ${task} model found on disk (looked in ${MODELS_DIR}).${remoteHint} See models/manifests/models.json.`;
      // Inline completion fires on every keystroke. A hard error there would
      // flip the status chip to "error" while the user types, so a machine
      // that deliberately keeps no local weights stays quiet in the background
      // — the pane's "local code model missing" button is the visible signal.
      if (task === 'completion') {
        throw Object.assign(new Error(msg), { name: 'AbortError' });
      }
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
   * Switches chat onto a user-supplied endpoint.
   *
   * Shares the single-resident rule with the local engines — the loopback
   * server is stopped first — because "which model is answering" must have
   * exactly one answer, and a stale local server holding 1.1 GB while a remote
   * one answers is a leak with no upside.
   */
  async #ensureRemote(providerId) {
    const provider = providerForId(providerId);
    if (!provider) {
      const msg = `the custom endpoint behind this chat model is gone (${providerId}) — pick another chat model`;
      this.phase = 'error';
      this.lastError = msg;
      throw new Error(msg);
    }
    if (this.phase === 'ready' && this.remote?.id === provider.id) {
      this.lastUsed = Date.now();
      return this.status();
    }
    if (this.startingPromise) {
      if (this.startingFor === provider.id) return this.startingPromise;
      await this.startingPromise.catch(() => {});
      return this.#ensureRemote(providerId);
    }
    this.startingPromise = this.#startRemote(provider).finally(() => {
      this.startingPromise = null;
      this.startingFor = null;
    });
    this.startingFor = provider.id;
    return this.startingPromise;
  }

  /**
   * "Ready" must mean ready to answer, not "the URL parsed" — the same rule the
   * local engine's health check follows. The probe is one real token, so a
   * wrong key, a wrong path or a model id the server does not have all surface
   * here, on the switch, instead of as an empty reply on the first question.
   */
  async #startRemote(provider) {
    this.phase = 'starting';
    this.lastError = null;
    const startedAt = Date.now();
    try {
      if (this.child) await this.#killChild(`switching to ${provider.label}`);
      this.#clearEngineState();
      this.intentionalStop = false;
      this.phase = 'starting';

      const probe = this.remoteOk.has(provider.id)
        ? { ok: true }
        : await probeProvider(provider, { timeoutMs: 30000 });
      if (!probe.ok) {
        this.remoteOk.delete(provider.id);
        throw new Error(probe.error);
      }
      this.remoteOk.add(provider.id);

      this.remote = {
        id: provider.id,
        label: provider.label,
        baseUrl: provider.baseUrl,
        // Resolved once, through the URL parser, so a base carrying a query
        // string (`…/v1?api-version=…`) still produces a valid endpoint.
        chatUrl: chatEndpointFor(provider),
        apiKey: provider.apiKey,
        model: provider.model,
      };
      this.backendTag = 'remote';
      this.gatewayModelId = provider.model;
      this.modelEntry = {
        id: provider.id,
        task: 'chat',
        tasks: ['chat'],
        backend: 'remote',
        // `file` is what the status frame carries; for a remote engine the
        // meaningful location is the endpoint, not a path on disk.
        file: provider.baseUrl,
        contextTokens: provider.contextTokens,
        chatTemplate: null,
      };
      this.phase = 'ready';
      this.port = null;
      this.apiKey = provider.apiKey;
      this.restartAttempts = 0;
      this.lastUsed = Date.now();
      this.startedAt = Date.now();
      this.threads = null;
      this.ctxTokens = provider.contextTokens;
      this.residentBytes = 0;
      this.onLog(
        `[ai] ready: ${provider.id} via ${hostOf(provider.baseUrl)} in ${Date.now() - startedAt} ms (custom endpoint, model ${provider.model})`
      );
      return this.status();
    } catch (err) {
      this.phase = 'error';
      this.lastError = err.message;
      this.onLog(`[ai] custom endpoint failed: ${err.message}`);
      throw err;
    }
  }

  /**
   * Forgets which engine is resident without touching a process. Every field
   * `status()` reports lives here, so a half-cleared switch cannot report a
   * port that no longer has a server behind it.
   */
  #clearEngineState() {
    this.modelEntry = null;
    this.port = null;
    this.apiKey = null;
    this.backendTag = null;
    this.gatewayModelId = null;
    this.remote = null;
    this.threads = null;
    this.ctxTokens = null;
    this.residentBytes = 0;
    this.startedAt = null;
    this.phase = 'stopped';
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
      // Local weights are about to become the resident engine, so any remote
      // endpoint is no longer the one answering — clear it explicitly rather
      // than relying on #killChild, which returns early when no child exists.
      this.remote = null;

      const memory = canLoadModel(entry.bytes, entry.ramBytes ?? null);
      if (!memory.ok) {
        // Two bases: normally the gate is file size + KV margin; an entry that
        // carries `ramBytes` (a backend whose RAM profile is not the file size,
        // e.g. memory-mapped expert weights) gates on that published figure
        // instead, because file size would understate the real need.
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
    this.#clearEngineState();
  }

  /**
   * Stops one server child. llama-server is a single process with no children,
   * so a plain kill is enough — there is no tree to walk.
   */
  #stopChild(child) {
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
    this.backendTag = 'llama-server';
    this.gatewayModelId = null;
    const port = await findFreePort(PORT_SCAN_START);
    const apiKey = randomBytes(24).toString('base64url');

    const cfg = getConfig();
    const threads = cfg.threads ?? defaultThreads();
    const ctxTokens = entry.contextTokens || cfg.contextTokens;

    let child;
    const startedAt = Date.now();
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
        if (this.child) this.#stopChild(this.child);
        this.phase = 'error';
        this.lastError = `inference server did not become healthy within ${HEALTH_TIMEOUT_MS} ms`;
        throw new Error(`inference server did not become healthy within ${HEALTH_TIMEOUT_MS} ms. Tail: ${logs.slice(-6).join('').slice(-500)}`);
      }
      try {
        // Each attempt is bounded: a server that accepts TCP but stalls (cold
        // weight load, antivirus, slow first paint) must not hang this loop
        // forever — the deadline below is what bounds startup, and an
        // un-timeouted fetch never lets the loop reach it.
        const res = await fetch(`http://${HOST}:${port}/health`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(2000),
        });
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
          this.onLog(
            `[ai] ready: ${entry.id} on :${port} in ${Date.now() - startedAt} ms (${threads} threads, ctx ${ctxTokens})`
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
    // A remote engine has no child, so #killChild returned early — clear it
    // here or "stopped" would still report a live endpoint.
    this.#clearEngineState();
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
      // llama-server is a single process, so #stopChild's plain kill is enough
      // here — but it must still happen before the state is cleared, or the
      // server keeps holding its port and its RAM with nothing pointing at it.
      this.#stopChild(this.child);
      this.child = null;
    }
    this.phase = 'stopped';
    this.port = null;
    this.apiKey = null;
    this.modelEntry = null;
    this.backendTag = null;
    this.gatewayModelId = null;
    this.remote = null;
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
        // A third-party endpoint speaks plain OpenAI: it understands `model`
        // and nothing else here. cache_prompt / stream_options are llama-server
        // extensions a strict gateway answers with 400.
        const remote = this.backendTag === 'remote';
        if (remote && !isChat) {
          throw new Error('a custom endpoint serves chat only — inline completion and code generation need local weights');
        }
        const outputCap = { max_tokens: maxTokens };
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
              ...(remote
                ? { model: this.gatewayModelId || this.modelEntry?.id }
                : { cache_prompt: true, stream_options: { include_usage: true } }),
            }
          : { prompt, ...outputCap, temperature, stream: true, cache_prompt: true };
        const url = remote ? this.remote.chatUrl : `${this.baseUrl}${isChat ? '/v1/chat/completions' : '/v1/completions'}`;
        const headers = { 'Content-Type': 'application/json' };
        // An endpoint on the LAN may need no auth at all; sending an empty
        // "Bearer " is a 401 on some gateways.
        if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

        // A remote endpoint has no health check behind it. Without a deadline
        // a hung host looks exactly like a slow model, and the pane sits on "…"
        // until the client's 90 s silence watchdog. This one is shorter, so the
        // failure is named instead of timed out.
        let res;
        if (remote) {
          const connect = new AbortController();
          const relay = () => connect.abort();
          ac.signal.addEventListener('abort', relay, { once: true });
          const timer = setTimeout(() => connect.abort(), REMOTE_CONNECT_MS);
          try {
            res = await fetch(url, { method: 'POST', signal: connect.signal, headers, body: JSON.stringify(body) });
          } catch (err) {
            if (ac.signal.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
            const host = hostOf(this.remote.baseUrl);
            throw new Error(
              err?.name === 'AbortError'
                ? `${host} did not answer within ${Math.round(REMOTE_CONNECT_MS / 1000)} s`
                : `cannot reach ${host} (${err?.cause?.code || err?.cause?.message || err.message})`
            );
          } finally {
            clearTimeout(timer);
            ac.signal.removeEventListener('abort', relay);
          }
        } else {
          res = await fetch(url, { method: 'POST', signal: ac.signal, headers, body: JSON.stringify(body) });
        }
        if (!res.ok) {
          const detail = (await res.text()).slice(0, 200);
          if (remote) throw new Error(describeEndpointHttp(res.status, detail.replace(/\s+/g, ' ').trim()));
          throw new Error(`inference server HTTP ${res.status}: ${detail}`);
        }
        const streaming = /text\/event-stream/i.test(res.headers.get('content-type') || '');
        let reader;
        if (remote && !streaming) {
          // A proxy in front of the endpoint may ignore `stream: true` and
          // return one JSON body. The SSE parser finds no `data:` lines in
          // that, so the reply arrives empty with no error — turn the body
          // into the single chunk it is and reuse the same parser.
          const single = await res.json().catch(() => null);
          const choice = single?.choices?.[0];
          if (!choice) {
            throw new Error('that endpoint answered, but not with an OpenAI chat completion — check the base URL');
          }
          const chunk = {
            choices: [
              {
                delta: { content: choice.message?.content ?? choice.text ?? '' },
                finish_reason: choice.finish_reason ?? 'stop',
              },
            ],
            usage: single.usage,
          };
          const bytes = new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n`);
          let sent = false;
          reader = {
            read: async () => {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: bytes };
            },
          };
        } else {
          reader = res.body.getReader();
        }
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
