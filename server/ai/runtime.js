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
import { modelForTask, loadManifest, pathForModel, getModelsDir } from './models.js';
import { isCustomModelId, providerForId, probeProvider, chatEndpointFor, hostOf, describeEndpointHttp, sanitizePublicUrl } from './providers.js';
import { defaultThreads, canLoadModel, KV_MARGIN } from './hardware.js';
import { getConfig } from './config.js';
import {
  LLAMA_BIN_NAME,
  ensureLlamaEngine,
  getManagedLlamaDir,
  resolveLlamaServerPath,
} from './llama-installer.js';
import { CONTINUE_INSTRUCTION } from './prompts.js';
import { CONTINUATION_TAIL_CHARS, OVERLAP_CHARS, tailOf, mergeContinuation, sealFence, cutLoop } from './continuation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
/**
 * Bundled & managed engine resolution lives in `./llama-installer.js`:
 *   1. `SPID3R_LLAMA_SERVER` env override (honored verbatim for tests/diagnostics)
 *   2. `<PROJECT_ROOT>/vendor/llama/llama-server[.exe]`
 *   3. Writable managed runtime `<dataRoot>/runtime/llama/llama-server[.exe]`
 *      (auto-provisioned on demand when missing, including on read-only MSIX installs)
 */

const HOST = '127.0.0.1';
const PORT_SCAN_START = 8191;
/** 40 ports, not 10: every orphaned server from a crashed session holds one,
 *  and ten attempts made a crowded machine unable to start at all. */
const PORT_SCAN_ATTEMPTS = 40;
/**
 * How long a spawn→healthy→verified cycle may take. 60 s was tight for a cold
 * page cache on a spinning disk (antivirus scanning 1.1 GB of weights pushes a
 * 1.3 s load past 20 s), and a timeout there looked exactly like a broken
 * model. The value is a *ceiling*, not a wait: a normal start finishes in ~1.5 s.
 */
const STARTUP_TIMEOUT_MS = 90000;
/**
 * How long the post-health inference probe may take. Deliberately much shorter
 * than startup: the weights are already resident by then, so this is one
 * prefill of a two-token prompt. If it cannot answer in this budget the engine
 * is not usable, and saying so now is better than hanging the first question.
 */
const READY_PROBE_MS = 45000;
/**
 * How long a custom endpoint has to answer with response headers. Under the
 * renderer's 90 s silence watchdog on purpose: the user should see "did not
 * answer within 60 s", not a generic timeout with no name attached.
 */
const REMOTE_CONNECT_MS = 60000;
/** Graceful-shutdown budget before the child is force-killed. */
const KILL_GRACE_MS = 5000;
/** How much llama-server stderr is kept for diagnosis (per startup attempt). */
const LOG_LINES = 400;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A failed startup, as a value rather than an exception.
 *
 * `kind` is what the UI keys its advice on, `hint` is the sentence a user can
 * act on, and `retryable` says whether another attempt could plausibly differ.
 * Keeping these apart from `message` is what stops every failure from being
 * reported as "the model did not start" — the four real causes (a missing
 * binary, a taken port, unreadable weights, an engine that loads but cannot
 * infer) need four different sentences.
 */
const fail = ({ kind, message, hint = null, retryable = false, logs = null }) => ({
  ok: false,
  kind,
  message,
  hint,
  retryable,
  logs,
});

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
  constructor({ onLog = () => {}, portStart = PORT_SCAN_START, threadsOverride = null, ctxTokensOverride = null } = {}) {
    this.onLog = onLog;
    this.portStart = Number(portStart) > 0 ? Number(portStart) : PORT_SCAN_START;
    this.threadsOverride = threadsOverride != null ? Number(threadsOverride) : null;
    this.ctxTokensOverride = ctxTokensOverride != null ? Number(ctxTokensOverride) : null;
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
    /**
     * Bumped by every deliberate stop/shutdown. A scheduled crash-restart
     * captures the value it was created under and refuses to run if it changed
     * — otherwise "stop, then a queued restart fires" resurrects a server the
     * user had just turned off, on a port nothing is tracking.
     */
    this.lifecycle = 0;
    /** Pending crash-restart timer, so stop()/start() can cancel it. */
    this.restartTimer = null;
    /**
     * Startup progress, for the UI. `phase` alone cannot distinguish "spawning
     * the process" from "loading 1.1 GB of weights" from "proving it can
     * actually infer", and a pane that says only "starting…" for 20 s is
     * indistinguishable from one that has hung.
     */
    this.startupPhase = 'idle'; // idle | spawning | loading | verifying | ready
    this.startupAttempts = 0;
    this.startupMs = null;
    /** Machine-readable failure class: spawn | port | model | memory | inference | crash | timeout | config */
    this.errorKind = null;
    /** One sentence the user can act on, alongside the raw error. */
    this.hint = null;
    /** Tail of the last failed startup, for the console and the error card. */
    this.startupLogTail = null;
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
    this.statusListeners = new Set();
    this.idleTimer = setInterval(() => this.stopIfIdle(), 60000);
    this.idleTimer.unref();
  }

  /** Subscribes to intermediate startup/engine status updates. Returns unsubscribe. */
  onStatusChange(fn) {
    if (typeof fn !== 'function') return () => {};
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  #emitStatus() {
    if (!this.statusListeners.size) return;
    const st = this.status();
    for (const fn of this.statusListeners) {
      try {
        fn(st);
      } catch {
        /* listener errors must not disrupt runtime transitions */
      }
    }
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
      /**
       * Finer-grained than `phase`, and only meaningful while starting:
       * 'spawning' (process created) → 'loading' (weights being read) →
       * 'verifying' (one real generation in flight) → 'ready'.
       */
      startupPhase: this.startupPhase,
      startupAttempts: this.startupAttempts,
      /** How long the resident engine took to become ready, in ms. */
      startupMs: this.startupMs,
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
      /**
       * Why it failed, in two shapes: a machine-readable class and one
       * actionable sentence. A single string could not be both, and the pane
       * needs the class to decide between "Retry" and "Open model manager".
       */
      errorKind: this.errorKind,
      hint: this.hint,
      /** Bounded tail of llama-server's own output from the failed attempt. */
      startupLogTail: this.startupLogTail,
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
    // The picker in the chat pane is labelled "chat model", but Generate,
    // Refactor and the multi-file agent run on the *same* local weights. With
    // one bundled model that distinction did not exist; now that a 7 B entry
    // exists, honouring the preference only for `chat` would leave the agent on
    // the 1.5 B — the upgrade would be invisible exactly where quality matters
    // most. So a local preference applies to `code` too.
    //
    // Two exceptions, both deliberate:
    //  - `completion` never follows the preference. Ghost text fires on every
    //    keystroke; a 7 B model at ~1/3 the throughput is unusable there, and
    //    manifest order (1.5 B first) keeps it pinned.
    //  - a `custom:` preference is never carried into `code`. A remote endpoint
    //    serves chat only, and handing the code path a chat endpoint throws at
    //    request time instead of at selection time.
    const chatPreference = getConfig().chatModelId;
    const customPrefProvider = isCustomModelId(chatPreference) ? providerForId(chatPreference) : null;
    const customServesCode = Boolean(customPrefProvider?.supportsCode);
    const localPreference = isCustomModelId(chatPreference) ? null : chatPreference;
    const preferredId =
      task === 'completion'
        ? null
        : task === 'chat'
          ? chatPreference
          : customServesCode
            ? chatPreference
            : localPreference;

    // A custom endpoint serves chat (and code / completion fallback only when
    // explicitly opted in via `supportsCode`). Branch *before* modelForTask so
    // remote preferences stay coherent.
    if (isCustomModelId(preferredId)) return this.#ensureRemote(preferredId);

    const entry = await modelForTask(task, preferredId);
    if (!entry && task === 'completion' && customServesCode) {
      // No local GGUF completion weights exist, and the active custom API
      // explicitly opted into code capabilities: serve inline suggestions via
      // remote chat-infilling instead of silently cancelling keystrokes.
      return this.#ensureRemote(chatPreference);
    }
    if (!entry) {
      // With chat on a custom API, "no code model" is the expected state of a
      // machine that never downloaded weights — say why, instead of pointing at
      // a manifest the user has no reason to care about.
      const remoteHint = isCustomModelId(getConfig().chatModelId)
        ? ' Chat is set to a custom API, which serves chat only — Generate, Refactor, Multi-file and inline completion still need local weights.'
        : '';
      const msg = `no ${task} model found on disk (looked in ${getModelsDir()}).${remoteHint} See models/manifests/models.json.`;
      // Inline completion fires on every keystroke. A hard error there would
      // flip the status chip to "error" while the user types, so a machine
      // that deliberately keeps no local weights stays quiet in the background
      // — the pane's "local code model missing" button is the visible signal.
      if (task === 'completion') {
        throw Object.assign(new Error(msg), { name: 'AbortError' });
      }
      this.phase = 'error';
      this.errorKind = 'model';
      this.hint = 'Open Local AI models to download weights, or add a Custom API (+ API).';
      this.lastError = msg;
      this.#emitStatus();
      throw new Error(msg);
    }
    if (this.phase === 'ready' && this.modelEntry?.id === entry.id) {
      // "Ready" must be re-checked against the process, not just the flag. A
      // child killed from outside (Task Manager, the reaper, a crashed console)
      // leaves the flag saying ready while nothing is listening, and every
      // request then fails with a connection refused that looks like a model
      // bug. Re-starting is cheap; lying is not.
      if (this.backendTag === 'remote' || this.#childAlive()) {
        this.lastUsed = Date.now();
        return this.status();
      }
      this.onLog('[ai] the resident server is gone but was still marked ready — restarting it');
      this.phase = 'error';
      this.lastError = 'the inference server stopped unexpectedly';
      this.errorKind = 'crash';
      this.#clearEngineState();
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
   * Starts a specific manifest model by exact `modelId` without mutating
   * persisted user config (`config.local.json`). Used by DualModelPool so
   * Architect (Bonsai 9B) and Coder (Qwen2.5 7B) slots stay isolated.
   */
  async ensureModelStarted(modelId, { ctxTokensOverride = null } = {}) {
    if (!modelId) throw new Error('modelId is required');
    if (ctxTokensOverride != null) {
      this.ctxTokensOverride = Number(ctxTokensOverride);
    }
    const manifest = await loadManifest();
    const entry = (manifest.models ?? []).find((m) => m.id === modelId);
    if (!entry) throw new Error(`unknown manifest model: ${modelId}`);
    const weightPath = pathForModel(entry);
    if (!fs.existsSync(weightPath) || fs.statSync(weightPath).size <= 0) {
      throw new Error(`weights missing for ${modelId} (expected at ${weightPath})`);
    }
    if (this.phase === 'ready' && this.modelEntry?.id === entry.id) {
      if (this.#childAlive()) {
        this.lastUsed = Date.now();
        return this.status();
      }
      this.#clearEngineState();
    }
    if (this.startingPromise) {
      if (this.startingFor === entry.id) return this.startingPromise;
      await this.startingPromise.catch(() => {});
      return this.ensureModelStarted(modelId, { ctxTokensOverride });
    }
    this.startingPromise = this.#prepareAndStart(entry).finally(() => {
      this.startingPromise = null;
      this.startingFor = null;
    });
    this.startingFor = entry.id;
    return this.startingPromise;
  }

  /**
   * Starts the exact model the user picked, regardless of task routing.
   *
   * `ensureStarted(task)` deliberately maps `code` onto the local weights and
   * skips a custom endpoint that did not opt into `supportsCode`. That is right
   * for background generation, but wrong for an explicit "use my selected
   * model" request such as Magic Fix / Quick Fix. `modelId` here is that
   * explicit choice: custom endpoints are served remotely (they speak the chat
   * shape repair uses), manifest entries are started by exact id.
   */
  async ensureSelectedModel(modelId, { task = 'chat' } = {}) {
    const id = String(modelId ?? '').trim();
    if (!id) return this.ensureStarted(task);
    if (isCustomModelId(id)) return this.#ensureRemote(id);
    const manifest = await loadManifest();
    const entry = (manifest.models ?? []).find((m) => m.id === id);
    if (!entry) {
      throw new Error(`the selected model is not available anymore (${id}) — pick another model`);
    }
    const tasks = entry.tasks ?? [entry.task];
    if (task && !tasks.includes(task) && !tasks.includes('code')) {
      throw new Error(`${id} cannot serve ${task} requests — pick another model`);
    }
    return this.ensureModelStarted(id);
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
        tasks: provider.supportsCode ? ['chat', 'code'] : ['chat'],
        backend: 'remote',
        // `file` is what the status frame carries; for a remote engine the
        // meaningful location is the sanitized endpoint, never a raw query key.
        file: sanitizePublicUrl(provider.baseUrl),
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

  /** Whether the child we own is still running. `exitCode` is set on death. */
  #childAlive() {
    const child = this.child;
    if (!child) return false;
    // `killed` matters as much as the exit code: after `kill()` the process is
    // on its way out but `exitCode` stays null until the exit event is
    // processed, so a request arriving in that window was told "ready" and then
    // failed against a socket that was already closing.
    return child.exitCode === null && child.signalCode === null && !child.killed;
  }

  /** Cancels a queued crash-restart. Called by every deliberate transition. */
  #cancelRestart() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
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
      /**
       * A queued crash-restart must not fire behind this start. It would spawn
       * a second engine for the same weights, and only one of them would be
       * reachable through `this.child` — the other would sit on ~1.4 GB and a
       * port for the life of the process. That is precisely the duplicate
       * process this method exists to prevent, and a restart timer racing a
       * user's Retry produced it.
       */
      this.#cancelRestart();
      if (this.child) {
        await this.#killChild(`switching to ${entry.id}`);
        // Let the OS reclaim resident pages & socket handles before checking free RAM.
        await sleep(150);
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
        throw Object.assign(
          new Error(
            `not enough free memory to load ${entry.id} (need ~${Math.round(memory.requiredBytes / 1e6)} MB ` +
              `${need}, free ${Math.round(memory.freeBytes / 1e6)} MB)`
          ),
          {
            kind: 'memory',
            hint: 'close other applications (or another IDE window holding an engine), then press Retry — the check runs again on every start',
          }
        );
      }
      return await this.#start(entry);
    } catch (err) {
      this.phase = 'error';
      this.startupPhase = 'idle';
      this.lastError = err.message;
      this.errorKind = err.kind ?? 'config';
      this.hint = err.hint ?? null;
      // Start failures were invisible in the log — twice a memory refusal and
      // a port exhaustion surfaced only as a client-side timeout.
      this.onLog(`[ai] start failed: ${err.message}`);
      throw err;
    }
  }

  /**
   * Kills the resident server and waits for the OS to release it.
   *
   * Three properties, each fixing a measured failure:
   *  - the child is claimed (`this.child = null`) before the kill, so a second
   *    caller cannot kill a process this one already owns and the crash path
   *    stays out of it;
   *  - an already-exited child is not waited on. `once('exit')` never fires a
   *    second time, so the old code sat out its full 8 s timeout on every retry
   *    after a startup timeout;
   *  - a child that ignores the graceful signal is force-killed, because a
   *    half-dead engine holds its port and its RAM with nothing pointing at it.
   */
  async #killChild(reason) {
    const child = this.child;
    this.child = null;
    if (!child) {
      this.#clearEngineState();
      return;
    }
    // Suppress the crash-restart path: this exit is ours.
    this.intentionalStop = true;
    const dead = child.exitCode !== null || child.signalCode !== null;
    if (!dead) {
      const exited = new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        child.once('exit', done);
        setTimeout(done, KILL_GRACE_MS);
      });
      this.#stopChild(child);
      await exited;
      if (child.exitCode === null && child.signalCode === null) {
        this.onLog('[ai] the engine ignored the stop signal — forcing it down');
        this.#stopChild(child, 'SIGKILL');
        await sleep(250);
      }
    }
    this.onLog(`[ai] evicted ${this.modelEntry?.id ?? 'server'} (${reason})`);
    this.#clearEngineState();
  }

  /**
   * Stops one server child. llama-server is a single process with no children,
   * so a plain kill is enough — there is no tree to walk.
   */
  #stopChild(child, signal) {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }

  /**
   * Detaches a child whose startup failed and makes sure it is dead.
   *
   * The detach matters as much as the kill: nulling `this.child` first means
   * the exit handler's ownership test fails, so a startup failure is reported
   * once by the wait loop below instead of also triggering a crash-restart for
   * an engine that never worked.
   */
  async #releaseFailedChild(child) {
    if (this.child === child) this.child = null;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.#stopChild(child, 'SIGKILL');
    await exited;
  }

  /**
   * Starts the engine, retrying only the failures that can actually differ.
   *
   * A port that was stolen between the scan and the spawn is worth another
   * attempt on the next port. Corrupt weights, a missing DLL or a memory
   * refusal are not — retrying those three times is what made the old code
   * spend 90 s proving the same thing, and the Phase 9 finding was explicit:
   * report, don't loop.
   */
  async #start(entry) {
    this.intentionalStop = false;
    this.phase = 'starting';
    this.startupPhase = 'spawning';
    this.lastError = null;
    this.errorKind = null;
    this.hint = null;
    this.startupLogTail = null;
    this.startupMs = null;
    this.backendTag = 'llama-server';
    this.gatewayModelId = null;
    this.#emitStatus();

    const cfg = getConfig();
    const threads = this.threadsOverride ?? cfg.threads ?? defaultThreads();
    const rawCtx = entry.contextTokens || cfg.contextTokens;
    const ctxTokens = this.ctxTokensOverride ? Math.min(rawCtx, this.ctxTokensOverride) : rawCtx;
    const timeoutMs = Number(cfg.startupTimeoutMs) > 0 ? Number(cfg.startupTimeoutMs) : STARTUP_TIMEOUT_MS;
    const maxAttempts = Math.max(1, Number(cfg.startupAttempts) || 1);

    let failure = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      this.startupAttempts = attempt;
      failure = await this.#attemptStart(entry, { threads, ctxTokens, timeoutMs });
      if (failure.ok) return this.status();
      this.startupLogTail = failure.logs ?? null;
      if (!failure.retryable || attempt === maxAttempts) break;
      this.onLog(
        `[ai] start attempt ${attempt}/${maxAttempts} failed: ${failure.message} — retrying on a fresh port`
      );
      await sleep(200 * attempt);
    }

    this.phase = 'error';
    this.startupPhase = 'idle';
    this.errorKind = failure.kind;
    this.hint = failure.hint;
    this.lastError = failure.message;
    this.onLog(`[ai] start failed (${failure.kind}): ${failure.message}${failure.hint ? ` — ${failure.hint}` : ''}`);
    throw Object.assign(new Error(failure.message), { kind: failure.kind, hint: failure.hint });
  }

  /**
   * One spawn → healthy → verified cycle. Never throws: a startup failure is a
   * value (`fail()`), because every caller needs the same four facts about it
   * (class, sentence, hint, retryability) and an exception carries only one.
   */
  async #attemptStart(entry, { threads, ctxTokens, timeoutMs }) {
    // A missing binary is resolved before spawn: `spawn`'s own ENOENT arrives
    // as an event and reads like a crash. When `SPID3R_LLAMA_SERVER` is not
    // explicitly overriding the binary, auto-provision into writable managed
    // storage so MSIX/NSIS/start.bat installs self-heal seamlessly.
    const resolved = resolveLlamaServerPath(PROJECT_ROOT);
    let llamaServerPath = resolved.path;
    if (resolved.source === 'env' && !resolved.exists) {
      return fail({
        kind: 'spawn',
        message: `the inference engine is missing — ${llamaServerPath} does not exist`,
        hint: 'SPID3R_LLAMA_SERVER points to a missing binary; unset it or restore vendor/llama in ANSNEW IDE',
      });
    }
    if (resolved.source === 'missing') {
      this.startupPhase = 'downloading-engine';
      this.#emitStatus();
      try {
        const installed = await ensureLlamaEngine({
          projectRoot: PROJECT_ROOT,
          targetDir: getManagedLlamaDir(PROJECT_ROOT),
          onLog: this.onLog,
        });
        llamaServerPath = installed.binPath;
        this.startupPhase = 'spawning';
        this.#emitStatus();
      } catch (dlErr) {
        return fail({
          kind: 'spawn',
          message: `the inference engine is missing — ${resolved.bundledPath} does not exist (auto-download failed: ${dlErr.message})`,
          hint: 'Connect to the internet once so ANSNEW IDE can download the local AI engine automatically, run "npm run llama:ensure", or reinstall ANSNEW IDE.',
        });
      }
    } else if (!fs.existsSync(llamaServerPath)) {
      return fail({
        kind: 'spawn',
        message: `the inference engine is missing — ${llamaServerPath} does not exist`,
        hint: 'Restore vendor/llama, run "npm run llama:ensure", or reinstall ANSNEW IDE.',
      });
    }

    let port;
    try {
      port = await findFreePort(this.portStart);
    } catch (err) {
      return fail({
        kind: 'port',
        message: err.message,
        hint: `every port from ${this.portStart} to ${this.portStart + PORT_SCAN_ATTEMPTS} is held — orphaned engines from a crashed window are the usual cause; close other ANSNEW IDE windows`,
      });
    }
    const apiKey = randomBytes(24).toString('base64url');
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
    const gpuLayers = Number(getConfig().gpuLayers);
    if (Number.isFinite(gpuLayers) && gpuLayers > 0) {
      args.push('-ngl', String(Math.round(gpuLayers)));
    }

    const llamaDir = path.dirname(llamaServerPath);
    const spawnEnv = { ...process.env };
    if (process.platform === 'linux') {
      spawnEnv.LD_LIBRARY_PATH = spawnEnv.LD_LIBRARY_PATH ? `${llamaDir}:${spawnEnv.LD_LIBRARY_PATH}` : llamaDir;
    } else if (process.platform === 'darwin') {
      spawnEnv.DYLD_LIBRARY_PATH = spawnEnv.DYLD_LIBRARY_PATH ? `${llamaDir}:${spawnEnv.DYLD_LIBRARY_PATH}` : llamaDir;
    }

    let child;
    try {
      child = spawn(llamaServerPath, args, {
        cwd: llamaDir,
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      return fail({
        kind: 'spawn',
        message: `the inference engine could not be started: ${err.message}`,
        hint: `antivirus or an execution policy may be blocking ${llamaServerPath}`,
      });
    }

    this.child = child;
    this.startupPhase = 'loading';
    this.#emitStatus();
    const logs = [];
    const collect = (d) => {
      logs.push(d.toString());
      if (logs.length > LOG_LINES) logs.shift();
    };
    const tail = () => logs.join('').slice(-900);

    /** Set when spawn fails (missing DLL, EACCES). No 'exit' follows it. */
    let spawnError = null;
    /** Set when the process exits. */
    let exitInfo = null;

    child.on('error', (err) => {
      /**
       * This listener is load-bearing. A ChildProcess that emits 'error' with
       * no handler re-throws inside the event loop and takes the whole bridge
       * down — one missing DLL in vendor/llama killed every socket the IDE
       * had, which is indistinguishable from "the model failed to start".
       */
      spawnError = err;
      this.onLog(`[ai] inference engine error: ${err.message}`);
    });
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal };
      // Only react if this is still the child we own — a stale exit from a
      // server we already replaced must not trigger a restart.
      if (this.child !== child) return;
      this.child = null;
      if (this.intentionalStop) return;
      // A failure during startup is reported by the wait loop below, which has
      // the log tail; restarting here would retry the identical failure three
      // times (corrupt weights, bad port, missing DLL) — the Phase 9 finding.
      if (this.phase !== 'ready') return;
      this.#onCrash(code, signal, tail());
    });

    const deadline = startedAt + timeoutMs;
    for (;;) {
      if (spawnError) {
        await this.#releaseFailedChild(child);
        const code = spawnError.code || spawnError.errno || '';
        return fail({
          kind: 'spawn',
          message: `the inference engine could not be started${code ? ` (${code})` : ''}: ${spawnError.message}`,
          hint: 'a required DLL is probably missing from vendor/llama, or antivirus blocked the executable',
          logs: tail(),
        });
      }
      if (exitInfo) {
        await this.#releaseFailedChild(child);
        return this.#classifyStartupExit(exitInfo, tail());
      }
      if (Date.now() > deadline) {
        await this.#releaseFailedChild(child);
        return fail({
          kind: 'timeout',
          message: `the inference engine did not become healthy within ${Math.round(timeoutMs / 1000)} s`,
          hint: 'the machine is busy or the weights are on a slow disk — raise startupTimeoutMs in server/ai/config.local.json, or retry',
          retryable: true,
          logs: tail(),
        });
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
        if (res.ok) break;
      } catch {
        /* not up yet */
      }
      await sleep(150);
    }

    /**
     * Healthy is not ready. `/health` answers as soon as the weights are
     * mapped, so an engine with a broken chat template, a truncated GGUF tail
     * or a context it cannot allocate still reports healthy — and then fails
     * every real request with an HTTP 500 the user reads as "the model is
     * broken". One real generation is the only proof that "ready" means ready,
     * so nothing is announced until it succeeds.
     */
    this.startupPhase = 'verifying';
    this.#emitStatus();
    const probe = await this.#probeInference(port, apiKey);
    if (!probe.ok) {
      await this.#releaseFailedChild(child);
      return fail({
        kind: 'inference',
        message: probe.error,
        hint: 'the weights loaded but the engine could not generate — open the model manager and run Verify, then download again if it fails',
        logs: tail(),
      });
    }

    this.phase = 'ready';
    this.startupPhase = 'ready';
    this.lastError = null;
    this.errorKind = null;
    this.hint = null;
    this.startupLogTail = null;
    this.port = port;
    this.apiKey = apiKey;
    this.modelEntry = entry;
    this.restartAttempts = 0;
    this.lastUsed = Date.now();
    this.startedAt = Date.now();
    this.startupMs = Date.now() - startedAt;
    this.threads = threads;
    this.ctxTokens = ctxTokens;
    // Weights + the documented KV margin — the same arithmetic the memory
    // check uses, so the reported figure and the gate agree.
    this.residentBytes = Math.round(entry.bytes * (1 + KV_MARGIN));
    this.onLog(
      `[ai] ready: ${entry.id} on :${port} in ${this.startupMs} ms ` +
        `(${threads} threads, ctx ${ctxTokens}, inference verified in ${probe.latencyMs} ms)`
    );
    return { ok: true };
  }

  /**
   * Proves the engine can actually generate. One token, greedy, no streaming:
   * the cheapest request that exercises tokenisation, the chat template's
   * absence, KV allocation and the sampler in one round trip.
   */
  async #probeInference(port, apiKey) {
    const started = Date.now();
    try {
      const res = await fetch(`http://${HOST}:${port}/v1/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ prompt: 'Spid3r', max_tokens: 1, temperature: 0, stream: false }),
        signal: AbortSignal.timeout(READY_PROBE_MS),
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200);
        return {
          ok: false,
          error: `the engine loaded but rejected a test generation (HTTP ${res.status}${detail ? `: ${detail}` : ''})`,
        };
      }
      const body = await res.json().catch(() => null);
      if (!body || !Array.isArray(body.choices)) {
        return { ok: false, error: 'the engine answered the health check but returned no completion for a test prompt' };
      }
      return { ok: true, latencyMs: Date.now() - started };
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return {
        ok: false,
        error: timedOut
          ? `the engine did not produce a token within ${Math.round(READY_PROBE_MS / 1000)} s`
          : `the test generation failed: ${err?.cause?.code || err.message}`,
      };
    }
  }

  /**
   * Turns llama-server's own dying words into a sentence the user can act on.
   *
   * Without this every startup failure was "exited during startup (code=…)" —
   * four completely different problems wearing one message, and the fix for
   * each (free a port / re-download weights / close applications / restore the
   * binary) is somewhere else in the UI.
   */
  #classifyStartupExit({ code, signal }, tail) {
    const text = String(tail ?? '');
    const how = `code=${code}${signal ? `, signal=${signal}` : ''}`;
    if (/address already in use|failed to bind|EADDRINUSE|bind\(\) failed|couldn't bind/i.test(text)) {
      return fail({
        kind: 'port',
        message: `the inference port was taken while the engine was starting (${how})`,
        hint: 'another process grabbed the port between the scan and the spawn — retrying on the next free port',
        retryable: true,
        logs: text,
      });
    }
    if (/error loading model|failed to load model|invalid gguf|unknown model architecture|failed to load vocab|bad magic/i.test(text)) {
      return fail({
        kind: 'model',
        message: `the weights could not be loaded (${how})`,
        hint: 'the model file is corrupt or incomplete — open the model manager, run Verify, and download it again if the hash does not match',
        logs: text,
      });
    }
    if (/out of memory|failed to allocate|cannot allocate|bad_alloc/i.test(text)) {
      return fail({
        kind: 'memory',
        message: `the engine ran out of memory while loading the weights (${how})`,
        hint: 'close other applications, or lower contextTokens in server/ai/config.local.json (32 K costs ~900 MB of KV cache)',
        logs: text,
      });
    }
    if (/could not open|no such file|cannot open|0xc0000135|specified module could not be found/i.test(text)) {
      return fail({
        kind: 'spawn',
        message: `the engine exited before it loaded anything (${how})`,
        hint: 'a required DLL is missing from vendor/llama — re-extract the bundled llama.cpp build',
        logs: text,
      });
    }
    return fail({
      kind: 'crash',
      message: `the inference engine exited during startup (${how})`,
      hint: text ? `last engine output: ${text.slice(-240)}` : 'the engine produced no output before it exited',
      logs: text,
    });
  }

  /**
   * An engine that died while resident. Restart with capped backoff, through
   * the same single-flight as a normal start, so a crash and a user request
   * arriving together produce one engine rather than two.
   */
  #onCrash(code, signal, tail) {
    const limit = Math.max(0, Number(getConfig().restartLimit) || 0);
    this.restartAttempts += 1;
    this.phase = 'error';
    this.startupPhase = 'idle';
    this.port = null;
    this.apiKey = null;
    this.threads = null;

    if (this.restartAttempts > limit) {
      this.errorKind = 'crash';
      this.lastError = `the inference engine stopped ${limit + 1} time(s) (code=${code}${signal ? `, signal=${signal}` : ''})`;
      this.hint = "it will not be restarted automatically — press Retry, and check the console window for the engine's own error";
      this.startupLogTail = tail || null;
      this.onLog(`[ai] engine exited ${limit + 1} times; giving up. Tail: ${String(tail).slice(-400)}`);
      return;
    }

    const delay = Math.min(8000, 800 * 2 ** (this.restartAttempts - 1));
    this.errorKind = 'crash';
    this.lastError = `the inference engine stopped unexpectedly (code=${code}); restarting in ${delay} ms…`;
    this.hint = null;
    this.onLog(`[ai] engine exited (code=${code}); restart ${this.restartAttempts}/${limit} in ${delay} ms`);

    const lifecycle = this.lifecycle;
    this.#cancelRestart();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      // A stop, a shutdown or a model switch since this was queued wins.
      if (lifecycle !== this.lifecycle || this.intentionalStop || !this.modelEntry) return;
      /**
       * An engine that is up, or a start already in flight, means there is
       * nothing to recover. This guard is not theoretical: a crash is detected
       * on the event loop, so a user request that starts a replacement can
       * begin *before* this timer is even scheduled. Without it the timer fires
       * 800 ms later, sees a healthy engine, and starts a second one — the
       * duplicate-process leak, arriving through the recovery path.
       */
      if (this.startingPromise || this.phase === 'ready' || this.#childAlive()) {
        this.onLog('[ai] crash restart skipped: an engine is already up or starting');
        return;
      }
      this.#restartNow().catch((err) => {
        this.phase = 'error';
        this.lastError = err.message;
        this.errorKind = err.kind ?? 'crash';
        this.hint = err.hint ?? null;
        this.onLog(`[ai] restart failed: ${err.message}`);
      });
    }, delay);
    this.restartTimer.unref?.();
  }

  /** Restarts the model that was resident, under the normal start mutex. */
  #restartNow() {
    const entry = this.modelEntry;
    if (!entry) return Promise.reject(new Error('nothing to restart — no model was resident'));
    this.startingPromise = this.#prepareAndStart(entry).finally(() => {
      this.startingPromise = null;
      this.startingFor = null;
    });
    this.startingFor = entry.id;
    return this.startingPromise;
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
    // Invalidate anything queued against the previous life of this runtime:
    // a crash-restart timer that fires after a stop resurrects an engine the
    // user just turned off, on a port nothing is tracking.
    this.lifecycle += 1;
    this.#cancelRestart();
    this.intentionalStop = true;
    this.lastError = null;
    this.errorKind = null;
    this.hint = null;
    this.startupPhase = 'idle';
    this.startupLogTail = null;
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
    this.lifecycle += 1;
    this.#cancelRestart();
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
    this.startupPhase = 'idle';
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
    onReasoning = () => {},
    chatTemplateKwargs = null,
    jsonSchema = null,
    schemaName = 'spid3r_schema',
    grammar = null,
    continueOnLength = false,
    maxContinuations = 0,
    continuationBudgetChars = 12000,
  }) {
    if (this.phase !== 'ready') {
      // "not running" was the whole message for every state this engine can be
      // in. A user reading it cannot tell "still loading" from "crashed three
      // times" — so name the state, and carry the actionable hint when there is
      // one.
      const state =
        this.phase === 'starting'
          ? `the inference engine is still starting (${this.startupPhase})`
          : this.lastError
            ? `the inference engine is not running: ${this.lastError}`
            : 'the inference engine is not running';
      throw new Error(this.hint ? `${state} — ${this.hint}` : state);
    }
    this.lastUsed = Date.now();
    if (fileKey) {
      const previous = this.fileRequests.get(fileKey);
      if (previous && previous !== requestId) {
        this.cancel(previous);
      }
      this.fileRequests.set(fileKey, requestId);
    }
    const prevAc = this.requests.get(requestId);
    if (prevAc) prevAc.abort();
    const ac = new AbortController();
    this.requests.set(requestId, ac);
    const isChat = Array.isArray(messages);
    const t0 = performance.now();
    let ttfb = null;
    let text = '';
    let reasoning = '';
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
        const mergedTemplateKwargs =
          this.modelEntry?.chatTemplateKwargs || chatTemplateKwargs
            ? { ...(this.modelEntry?.chatTemplateKwargs ?? {}), ...(chatTemplateKwargs ?? {}) }
            : null;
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
                : {
                    cache_prompt: true,
                    stream_options: { include_usage: true },
                    ...(mergedTemplateKwargs ? { chat_template_kwargs: mergedTemplateKwargs } : {}),
                    ...(jsonSchema
                      ? {
                          response_format: {
                            type: 'json_schema',
                            json_schema: {
                              name: schemaName || 'spid3r_schema',
                              strict: true,
                              schema: jsonSchema,
                            },
                          },
                        }
                      : {}),
                    ...(grammar ? { grammar } : {}),
                  }),
            }
          : {
              prompt,
              ...outputCap,
              temperature,
              stream: true,
              cache_prompt: true,
              ...(!remote && grammar ? { grammar } : {}),
            };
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
          /**
           * ONE controller for the whole attempt, not just the connect.
           *
           * The old code aborted a *separate* connect controller and detached
           * the relay from `ac.signal` as soon as the headers arrived. From
           * that point on `cancel()` had no effect on the fetch at all: the
           * reader kept draining a stream the user had already stopped, so a
           * Stop on a custom endpoint billed the remaining tokens and held the
           * engine busy until the model finished on its own. The relay now
           * stays attached for the life of the request; only the timer is
           * scoped to the connect phase, and `timedOut` keeps the two failure
           * messages distinct.
           */
          const connect = new AbortController();
          let timedOut = false;
          const relay = () => connect.abort();
          ac.signal.addEventListener('abort', relay, { once: true });
          const timer = setTimeout(() => {
            timedOut = true;
            connect.abort();
          }, REMOTE_CONNECT_MS);
          try {
            res = await fetch(url, { method: 'POST', signal: connect.signal, headers, body: JSON.stringify(body) });
          } catch (err) {
            if (ac.signal.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
            const host = hostOf(this.remote.baseUrl);
            throw new Error(
              timedOut || err?.name === 'AbortError'
                ? `${host} did not answer within ${Math.round(REMOTE_CONNECT_MS / 1000)} s`
                : `cannot reach ${host} (${err?.cause?.code || err?.cause?.message || err.message})`
            );
          } finally {
            // The timer, not the relay: `ac.abort()` must still reach the
            // streaming body after this point.
            clearTimeout(timer);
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
          // Cancellation must not depend on the transport honouring the abort:
          // a proxy that holds the connection open would otherwise keep this
          // loop draining until the model finished on its own, which is exactly
          // the "Stop did nothing" behaviour a paid endpoint makes expensive.
          if (ac.signal.aborted) {
            if (typeof reader.cancel === 'function') await reader.cancel().catch(() => {});
            throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
          }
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
            const rDelta = choice?.delta?.reasoning_content ?? '';
            if (rDelta) {
              if (ttfb === null) ttfb = performance.now() - t0;
              reasoning += rDelta;
              onReasoning(rDelta);
            }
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

      const isConstrained = Boolean(jsonSchema || grammar);
      if (!isConstrained) {
        text = sealFence(text);
      }

      let validParsedJson = false;
      if (isConstrained) {
        try {
          JSON.parse(text.trim());
          validParsedJson = true;
        } catch {
          validParsedJson = false;
        }
      }

      const loop = validParsedJson ? { cut: false, text, removedChars: 0 } : cutLoop(text);
      if (loop.cut) {
        text = loop.text;
        this.onLog(
          `[ai] generate ${requestId} repeated itself (cycle ${loop.removedChars} chars) — cut at the first repetition`
        );
      }

      // `length` at the end of the loop means the answer is still incomplete:
      // the continuations ran out, or the budget was reached. Callers must not
      // present that as a complete reply.
      const incomplete = finishReason === 'length';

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
      return {
        text,
        reasoning,
        ttfbMs: this.lastPerf.ttfbMs,
        totalMs,
        genTokens,
        genTokPerSec,
        finishReason,
        continuations,
        incomplete,
        loopCut: loop.cut,
      };
    } catch (err) {
      // Surface why a request never answered — a silent hang is the worst
      // failure mode this pane has had, and it is invisible in the log alone.
      const elapsedMs = Math.round(performance.now() - t0);
      this.onLog(
        `[ai] generate ${requestId} aborted after ${elapsedMs} ms (${pieces} chunks, ${text.length} chars so far): ${err.message}`
      );
      throw err;
    } finally {
      if (this.requests.get(requestId) === ac) this.requests.delete(requestId);
      if (fileKey && this.fileRequests.get(fileKey) === requestId) this.fileRequests.delete(fileKey);
    }
  }
}
