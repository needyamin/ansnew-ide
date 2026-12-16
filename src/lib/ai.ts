import { wsUrl } from './api';
export { shortModelName } from './exact-patch';

/**
 * Renderer-side AI client — talks to the bridge's `/ai` WebSocket (plan §6).
 * The renderer never touches the inference server; this client's only job is
 * request framing, token streaming and cancellation.
 *
 * Phase 6 adds the assistant surface: generate / refactor / explain / diagnose.
 * A generate or refactor reply carries a **proposal** — the region the model
 * wants to replace, the diff against the live buffer, and the compiler's
 * verdict. The renderer applies nothing until the user approves, and it applies
 * through the editor (undoable), never through a file write (plan §13).
 */

export interface AiStatus {
  phase: 'stopped' | 'starting' | 'ready' | 'error';
  /**
   * Finer-grained than `phase`, and only meaningful while starting:
   * `spawning` → `loading` (weights being read) → `verifying` (one real
   * generation in flight) → `ready`. Lets the pane say what is happening
   * instead of "starting…" for twenty seconds.
   */
  startupPhase?: 'idle' | 'downloading-engine' | 'spawning' | 'loading' | 'verifying' | 'ready';
  startupAttempts?: number;
  /** How long the resident engine took to become ready, in ms. */
  startupMs?: number | null;
  model: { id: string; task: string; file: string } | null;
  port: number | null;
  activeRequests: number;
  /** Which engine family is resident: 'llama-server' or 'remote'. */
  backend?: string;
  /**
   * Present only while a custom endpoint is the resident chat engine. `host`
   * is what the pane shows — never the full URL, which may carry a query key.
   */
  endpoint?: { id: string; label: string; host: string; model: string } | null;
  /** The persisted chat-model preference (null = manifest default). */
  preferredChatModelId?: string | null;
  threads?: number | null;
  ctxTokens?: number | null;
  residentBytes?: number;
  startedAt?: number | null;
  lastError?: string | null;
  /**
   * Why the engine is not running: `spawn` | `port` | `model` | `memory` |
   * `inference` | `crash` | `timeout` | `config`. The pane uses it to decide
   * between "Retry" and "Open model manager" — one string cannot say both.
   */
  errorKind?: string | null;
  /** One sentence the user can act on, alongside `lastError`. */
  hint?: string | null;
  /** Tail of llama-server's own output from the failed attempt. */
  startupLogTail?: string | null;
  perf?: {
    at: number;
    task: string;
    model: string | null;
    ttfbMs: number | null;
    totalMs: number;
    promptTokens: number | null;
    genTokens: number;
    genTokPerSec: number | null;
  } | null;
}

export interface AiHardwareRecommendation {
  supported: boolean;
  defaultEnabled: boolean;
  effectiveLocalAiEnabled?: boolean;
  tier: 'unsupported' | 'light' | 'balanced' | 'performance';
  recommendedModelId: string | null;
  reason: string;
  totalRamGB: number;
  logicalCores: number;
  modelFits: Record<string, 'recommended' | 'compatible' | 'heavy'>;
}

export interface AiModelInfo {
  id: string;
  task: string;
  /** Tasks this entry can serve (Phase 6+: one entry may serve several). */
  tasks?: string[];
  /** Engine family: 'llama-server' (default) or 'remote' for a custom endpoint. */
  backend?: string;
  license: string;
  quant?: string | null;
  present: boolean;
  /** Ready to serve — the weights are on disk. */
  usable?: boolean;
  recommended?: boolean;
  fit?: 'recommended' | 'compatible' | 'heavy' | null;
  sizeBytes: number;
  /** Size declared by the manifest — known before anything is downloaded. */
  manifestBytes?: number;
  contextTokens: number;
  /** Remote only: display name, endpoint base and the model id it was given. */
  label?: string;
  baseUrl?: string;
  model?: string;
}

/** A user-supplied OpenAI-compatible endpoint, as the UI is allowed to see it. */
export interface ProviderInfo {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  contextTokens: number;
  supportsCode?: boolean;
  addedAt: number | null;
  hasKey: boolean;
  /** `fdec…0c5` — recognisable, not usable. */
  keyHint: string;
}

export interface ActiveDownloadInfo {
  id: string;
  modelId: string;
  phase: 'downloading' | 'verifying' | 'done';
  receivedBytes: number;
  totalBytes: number;
}

export interface DiskSpaceInfo {
  dir: string;
  freeBytes: number | null;
  totalBytes: number | null;
}

export interface AiSettings {
  threads: number | null;
  contextTokens: number;
  temperatureChat: number;
  temperatureCode: number;
  gpuLayers: number;
  idleStopMinutes: number;
  autoRepair: boolean;
}

/** Verdict from a one-token probe of an endpoint. */
export interface ProbeResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
  status?: number;
  /** false = the endpoint lists models and this id is not among them. */
  modelFound?: boolean | null;
  models?: string[];
  reply?: string | null;
}

/** An approval unit: one region, one diff, one compiler verdict. */
export interface Proposal {
  path: string;
  regionStart: number;
  regionEnd: number;
  original: string;
  proposed: string;
  diff: string;
  added: number;
  removed: number;
  /**
   * How the region was found: `search-replace`, `exact`, `declaration`,
   * `normalized`, `anchor`, `region`, `insert`, `repair` or `compiler-fix`.
   * Surfaced so a bad anchor is visible in the card instead of looking like a
   * normal diff.
   */
  strategy?: string;
  /** True when the bridge repaired the code after the compiler rejected it. */
  repaired?: boolean;
  /**
   * Why this proposal exists, when it was not the model that produced it. Set
   * for `compiler-fix`, where the compiler named the file and the change.
   */
  reason?: string;
  /**
   * A non-blocking compiler finding. The card parses (no lexer/parser error),
   * but `check` still reports this — for example an import that resolves to
   * nothing. Shown as a warning because applying it produces code that runs
   * wrong, not code that fails to build.
   */
  semantic?: { code: string | null; message: string } | null;
  /** `spid3r check` verdict on the whole candidate file. */
  valid: boolean;
  invalidReason: string | null;
}

/** One file's worth of an agent turn. */
export interface AgentProposal extends Proposal {
  /** The complete candidate file, for a path that is not open in a tab. */
  text?: string;
  /** Set when creating a file that did not exist yet. */
  isNewFile?: boolean;
  /** Set when this file could not be patched at all. */
  error?: string;
}

export interface CompletionResult {
  text: string;
  ttfbMs: number | null;
  totalMs: number;
  /** Parse-validation verdict — present on the completion path (§5A). */
  valid?: boolean;
  invalidReason?: string | null;
  /** Present on generate/refactor (§5B/§5E). */
  proposal?: Proposal | null;
  /** The compiler diagnostic that made a proposal invalid, when there is one. */
  diagnostic?: Record<string, unknown> | null;
  /** True when the bridge repaired a rejected proposal automatically. */
  repaired?: boolean;
  /**
   * The model id that actually answered a repair / Magic Fix request. Set on
   * `repair` replies so the UI can name the selected model in its toast.
   */
  modelId?: string | null;
  /** True when the selected model authored the repair, false on a local fallback. */
  modelUsed?: boolean;
  /** Why the selected model could not repair, when a deterministic fallback answered. */
  modelError?: string | null;
  /** Present on an `agent` reply — one proposal per changed file. */
  proposals?: AgentProposal[];
  /** How many files the agent touched. */
  files?: number;
  note?: string | null;
  /**
   * How many times the reply was resumed after hitting its token cap. `0` means
   * it finished in one pass; anything above is the bridge stitching a cut-off
   * answer back together.
   */
  continuations?: number;
  /**
   * True when the reply is STILL cut off after every continuation round. The
   * pane must not present it as a complete answer: it marks the message and
   * offers Continue.
   */
  incomplete?: boolean;
  /** Engine-reported token count and decode rate. Reported rather than derived:
   * a speed claim the user can check is worth more than one they cannot.
   */
  genTokens?: number;
  genTokPerSec?: number | null;
  /** Present on a `verify` reply — the manifest hash verdict. */
  verify?: VerifyResult;
  /** Refreshed inventory, present on download/verify replies. */
  models?: AiModelInfo[];
  /** Refreshed custom endpoints, present on provider save/delete replies. */
  providers?: ProviderInfo[];
  provider?: ProviderInfo;
  /** Present on a `providerTest` reply. */
  probe?: ProbeResult;
  /** Present on a `providerModels` reply. */
  advertisedModels?: string[];
  /** Autonomous Mission Orchestrator results (Phases 5-6). */
  runId?: string;
  missionStatus?: string;
  checkpointId?: string | null;
  finalCheckpointId?: string | null;
  checkpoints?: MissionCheckpoint[];
  events?: MissionEvent[];
  runs?: Array<Record<string, unknown>>;
  rollback?: { ok: boolean; checkpointId: string; restoredFiles: string[]; deletedFiles: string[] };
}

export interface MissionCheckpoint {
  checkpointId: string;
  stepId?: string | null;
  label?: string;
  fileCount?: number;
  createdAt?: string;
}

export interface MissionEvent {
  ts?: number;
  id?: string;
  runId?: string;
  state: string;
  playbook?: string;
  actor?: string | null;
  tier?: number | null;
  step?: { id: string; index?: number; total?: number; file?: string } | null;
  gate?: Record<string, unknown> | null;
  checkpointId?: string | null;
  message?: string;
}

export interface CompleteHandlers {
  onToken?: (delta: string) => void;
  onMissionEvent?: (event: MissionEvent) => void;
  onDone?: (result: CompletionResult) => void;
  onError?: (message: string) => void;
  onCancelled?: () => void;
}

export interface ProjectFile {
  path: string;
  lines: number;
  bytes: number;
  decls: string[];
}

/** Phase 8 model manager types. */
export interface DownloadProgress {
  phase: 'downloading' | 'verifying' | 'done';
  receivedBytes?: number;
  totalBytes?: number;
  resumedFrom?: number;
  bytes?: number;
}

export interface DownloadHandlers {
  onProgress?: (progress: DownloadProgress) => void;
  onDone?: (result: { bytes: number; models: AiModelInfo[]; deleted?: { freedBytes: number } | null }) => void;
  onError?: (message: string) => void;
  onCancelled?: () => void;
}

export interface VerifyResult {
  ok: boolean;
  expected?: string;
  actual?: string;
  reason?: string;
}

/**
 * Turns a status frame into the reducer action that mirrors it.
 *
 * One place instead of twelve: every dispatch site used to copy `phase`,
 * `modelId` and `lastError` by hand, so a field added to the runtime (the
 * failure class, the hint, the startup sub-phase) reached the pane at whichever
 * call sites somebody remembered to update — and the chip then disagreed with
 * itself depending on which path had refreshed it last.
 */
export function statusToAction(status: AiStatus) {
  return {
    type: 'setAiStatus' as const,
    phase: status.phase,
    modelId: status.model?.id ?? null,
    // `undefined` means "leave the persisted preference alone" — a synthetic
    // status built by the renderer carries no preference and must not clear it.
    preferredChatModelId: status.preferredChatModelId,
    lastError: status.lastError ?? null,
    startupPhase: status.startupPhase ?? (status.phase === 'ready' ? ('ready' as const) : ('idle' as const)),
    errorKind: status.errorKind ?? null,
    hint: status.hint ?? null,
    startupMs: status.startupMs ?? null,
    // Carried through so the composer can size its meter against the real
    // window instead of a hard-coded 32 K.
    ctxTokens: status.ctxTokens ?? null,
  };
}

export class AiClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  /** requestId → handler set. Cancelled requests are simply removed. */
  private pending = new Map<string, CompleteHandlers>();
  /** downloadId → progress handlers (Phase 8). Separate: different frame shape. */
  private downloads = new Map<string, DownloadHandlers>();
  /** Watchdogs so a dropped socket cannot hang the pane forever (see send). */
  private watchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  /** Ids the bridge has acknowledged — proof the frame actually arrived. */
  private acked = new Set<string>();
  /** The exact frame sent per id, so an undelivered request can be resent. */
  private sent = new Map<string, Record<string, unknown>>();
  /** Ids already resent — tracks delivery retry count per request id. */
  private retryCount = new Map<string, number>();
  private connected = false;
  private queue: Array<{ id?: string; payload: string }> = [];
  private statusListeners = new Set<(status: AiStatus) => void>();
  private intentionalClose = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private onWake: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private dedicatedSockets = new Map<string, WebSocket>();
  private dedicatedTried = new Set<string>();
  private lastCloseCode: number | null = null;

  /**
   * How long to wait for the bridge to acknowledge a request. It answers before
   * any await, so this only expires when the frame never arrived (half-open
   * socket, killed bridge). Deliberately short: the answer is "resend", not
   * "keep waiting".
   */
  private static readonly DELIVERY_MS = 8000;
  /**
   * How long a request may be silent *after* delivery. Tokens and 10s
   * keepalives reset this, so a slow 512-token answer or long CPU prefill is
   * not killed halfway through.
   */
  private static readonly SILENCE_MS = 90000;
  private static readonly MISSION_SILENCE_MS = 300000;
  /**
   * How long each retry stage may take to produce an ack. Short on purpose:
   * when the main socket stalls, recovery happens within seconds; when the
   * bridge is actually down, the user learns quickly.
   */
  private static readonly RETRY_MS = 8000;
  private static readonly HEARTBEAT_MS = 25000;
  private static readonly PONG_TIMEOUT_MS = 15000;

  onStatus(cb: (status: AiStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  private emitStatus(status: AiStatus | undefined): void {
    if (!status) return;
    for (const cb of this.statusListeners) {
      try {
        cb(status);
      } catch {
        /* listener errors must not break the socket */
      }
    }
  }

  private clearPongTimer(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongTimer();
  }

  private sendPing(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.pending.size > 0) return;
    this.clearPongTimer();
    try {
      ws.send(JSON.stringify({ type: 'ping' }));
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        if (this.ws === ws && !this.intentionalClose && this.pending.size === 0) {
          this.dropSocket();
          this.connect();
        }
      }, AiClient.PONG_TIMEOUT_MS);
    } catch {
      this.dropSocket();
      this.connect();
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.intentionalClose) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.pending.size > 0) return;
      this.sendPing();
    }, AiClient.HEARTBEAT_MS);
  }

  private toCompletionResult(msg: any): CompletionResult {
    return {
      text: msg.text ?? '',
      ttfbMs: msg.ttfbMs ?? null,
      totalMs: msg.totalMs ?? null,
      valid: typeof msg.valid === 'boolean' ? msg.valid : undefined,
      invalidReason: msg.invalidReason ?? null,
      proposal: msg.proposal ?? null,
      diagnostic: msg.diagnostic ?? null,
      repaired: Boolean(msg.repaired),
      modelId: msg.modelId ?? null,
      modelUsed: typeof msg.modelUsed === 'boolean' ? msg.modelUsed : undefined,
      modelError: msg.modelError ?? null,
      proposals: msg.proposals ?? undefined,
      files: typeof msg.files === 'number' ? msg.files : undefined,
      note: msg.note ?? null,
      continuations: typeof msg.continuations === 'number' ? msg.continuations : 0,
      incomplete: Boolean(msg.incomplete),
      genTokens: typeof msg.genTokens === 'number' ? msg.genTokens : undefined,
      genTokPerSec: typeof msg.genTokPerSec === 'number' ? msg.genTokPerSec : null,
      verify: msg.verify,
      models: msg.models,
      providers: msg.providers,
      provider: msg.provider,
      probe: msg.probe,
      advertisedModels: msg.advertisedModels,
      runId: msg.runId,
      missionStatus: msg.missionStatus,
      checkpointId: msg.checkpointId,
      finalCheckpointId: msg.finalCheckpointId,
      checkpoints: msg.checkpoints,
      events: msg.events,
      runs: msg.runs,
      rollback: msg.rollback,
    };
  }

  private closeDedicatedSocket(id: string, sendCancel = false): void {
    const dws = this.dedicatedSockets.get(id);
    if (!dws) return;
    this.dedicatedSockets.delete(id);
    try {
      if (sendCancel && dws.readyState === WebSocket.OPEN) {
        dws.send(JSON.stringify({ type: 'cancel', id }));
      }
      dws.close();
    } catch {
      /* already closing or closed */
    }
  }

  connect(): void {
    if (this.ws) return;
    this.intentionalClose = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (typeof window !== 'undefined' && !this.onWake) {
      this.onWake = () => {
        if (this.intentionalClose) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (!this.ws || this.ws.readyState === WebSocket.CLOSING || this.ws.readyState === WebSocket.CLOSED) {
          this.dropSocket();
          this.connect();
        } else if (this.ws.readyState === WebSocket.OPEN && this.pending.size === 0) {
          this.sendPing();
        }
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', this.onWake);
      }
      window.addEventListener('online', this.onWake);
    }
    const ws = new WebSocket(wsUrl('/ai'));
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      try {
        ws.send(JSON.stringify({ type: 'status' }));
      } catch {
        this.dropSocket();
        this.connect();
        return;
      }
      // Flush anything queued while the socket was opening or rebuilding,
      // skipping requests already promoted to a dedicated socket or cancelled.
      const flushedIds = new Set<string>();
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        if (item.id && (this.dedicatedSockets.has(item.id) || !this.pending.has(item.id))) {
          continue;
        }
        try {
          ws.send(item.payload);
          if (item.id) flushedIds.add(item.id);
        } catch {
          this.queue.unshift(item);
          this.dropSocket();
          this.connect();
          return;
        }
      }
      // Ensure any pending unacknowledged request not running on a dedicated
      // socket and not just flushed from queue is also sent cleanly.
      for (const [id, msg] of this.sent) {
        if (this.pending.has(id) && !this.acked.has(id) && !this.dedicatedSockets.has(id) && !flushedIds.has(id)) {
          try {
            ws.send(JSON.stringify(msg));
          } catch {
            this.dropSocket();
            this.connect();
            return;
          }
        }
      }
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'pong') {
        this.clearPongTimer();
        return;
      }
      if (msg.type === 'status' || msg.type === 'ready') {
        this.emitStatus(msg.status);
        // A startup/loading frame is progress for a request that is waiting on
        // the engine — see touchAcked().
        this.touchAcked();
        return;
      }
      if (msg.type === 'progress') {
        this.downloads.get(String(msg.id))?.onProgress?.({
          phase: msg.phase,
          receivedBytes: msg.receivedBytes,
          totalBytes: msg.totalBytes,
          resumedFrom: msg.resumedFrom,
          bytes: msg.bytes,
        });
        return;
      }
      if (msg.type === 'cancelled') {
        const id = String(msg.id);
        const dl = this.downloads.get(id);
        if (dl) {
          this.downloads.delete(id);
          dl.onCancelled?.();
          return;
        }
        const handlers = this.pending.get(id);
        if (handlers) {
          this.pending.delete(id);
          this.disarmWatchdog(id);
          this.forget(id);
          this.closeDedicatedSocket(id);
          if (handlers.onCancelled) handlers.onCancelled();
          else handlers.onError?.('AI request was cancelled');
          return;
        }
      }
      if (msg.type === 'accepted') {
        const id = msg.id != null ? String(msg.id) : '';
        // Delivery proven: switch from the short delivery timer to the silence
        // timer, which tokens keep resetting.
        if (id && this.pending.has(id)) {
          this.acked.add(id);
          this.touch(id);
        }
        return;
      }
      if (msg.type === 'keepalive') {
        const id = msg.id != null ? String(msg.id) : '';
        if (id && this.pending.has(id)) {
          this.acked.add(id);
          this.touch(id);
        }
        return;
      }
      if (msg.type === 'mission_event') {
        const id = msg.id != null ? String(msg.id) : '';
        if (id) {
          this.acked.add(id);
          this.touch(id);
          this.pending.get(id)?.onMissionEvent?.(msg as MissionEvent);
        }
        return;
      }
      if (msg.type === 'token' || msg.type === 'done' || msg.type === 'error') {
        // Downloads share the id space but not the frame shape: their `done`
        // carries bytes + a refreshed inventory, not generated text.
        const dl = this.downloads.get(String(msg.id));
        if (dl && msg.type === 'done') {
          this.downloads.delete(String(msg.id));
          dl.onDone?.({ bytes: msg.bytes ?? 0, models: msg.models ?? [], deleted: msg.deleted ?? null });
          return;
        }
        if (dl && msg.type === 'error') {
          this.downloads.delete(String(msg.id));
          dl.onError?.(msg.message);
          return;
        }
        const id = msg.id != null ? String(msg.id) : '';
        const handlers = id ? this.pending.get(id) : undefined;
        if (msg.type === 'token') {
          // Progress is liveness: ensure request stays marked acked and restart silence timer.
          if (id) this.acked.add(id);
          this.touch(id);
          handlers?.onToken?.(msg.data);
        }
        if (msg.type === 'done') {
          this.pending.delete(id);
          this.disarmWatchdog(id);
          this.forget(id);
          this.closeDedicatedSocket(id);
          handlers?.onDone?.(this.toCompletionResult(msg));
        }
        if (msg.type === 'error') {
          if (id) {
            this.pending.delete(id);
            this.disarmWatchdog(id);
            this.forget(id);
            this.closeDedicatedSocket(id);
          }
          handlers?.onError?.(msg.message);
        }
      }
    };
    ws.onclose = (ev) => {
      // A socket we already replaced (delivery retry) must not tear down the
      // state of its successor — that is how a retried request got cancelled
      // by the corpse of the connection it was retried on.
      if (this.ws !== ws) return;
      this.lastCloseCode = ev?.code ?? null;
      this.stopHeartbeat();
      const wasConnected = this.connected;
      this.connected = false;
      this.ws = null;

      // Preserve unacknowledged requests with retries left so a transient drop
      // during startup transparently reconnects and resends them.
      for (const [id, handlers] of [...this.pending.entries()]) {
        if (this.dedicatedSockets.has(id)) continue;
        const attempts = this.retryCount.get(id) ?? 0;
        const origMsg = this.sent.get(id);
        if (!this.acked.has(id) && attempts < 3 && origMsg) {
          if (wasConnected) this.retryCount.set(id, attempts + 1);
          this.armWatchdog(id, AiClient.RETRY_MS);
          const payload = JSON.stringify(origMsg);
          if (!this.queue.some((q) => q.id === id)) {
            this.queue.push({ id, payload });
          }
        } else {
          this.pending.delete(id);
          this.disarmWatchdog(id);
          this.forget(id);
          handlers.onError?.('AI connection closed');
        }
      }

      for (const [, h] of this.downloads) h.onError?.('AI connection closed');
      this.downloads.clear();

      this.emitStatus({
        phase: 'error',
        model: null,
        port: null,
        activeRequests: 0,
        lastError: 'Bridge connection closed — reconnecting…',
      });
      if (!this.intentionalClose && !this.reconnectTimer) {
        const hasPendingToResend = this.queue.length > 0 || [...this.pending.keys()].some((id) => !this.dedicatedSockets.has(id));
        const delays = [1000, 2500, 5000];
        const delay = hasPendingToResend ? 300 : delays[Math.min(this.reconnectAttempt, delays.length - 1)];
        this.reconnectAttempt += 1;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.intentionalClose && !this.ws) this.connect();
        }, delay);
      }
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private enqueue(id: string | undefined, payload: string): void {
    if (id && this.queue.some((item) => item.id === id)) return;
    this.queue.push({ id, payload });
  }

  private send(msg: Record<string, unknown>): void {
    const id = msg.id != null ? String(msg.id) : undefined;
    const payload = JSON.stringify(msg);
    // Reconnect on demand: this socket can drop under the page (bridge
    // restart, laptop sleep, a stale tab).
    if (this.ws && (this.ws.readyState === WebSocket.CLOSING || this.ws.readyState === WebSocket.CLOSED)) {
      this.dropSocket();
    }
    if (!this.ws) this.connect();
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(payload);
        return;
      } catch {
        this.dropSocket();
        this.connect();
      }
    }
    this.enqueue(id, payload);
  }

  /** Abandons the current socket without letting its `onclose` clean up state or wipe queued messages. */
  private dropSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.stopHeartbeat();
    try {
      ws?.close();
    } catch {
      /* already gone */
    }
  }

  /** Clears the bookkeeping for a finished request. */
  private forget(id: string): void {
    this.acked.delete(id);
    this.sent.delete(id);
    this.retryCount.delete(id);
    this.dedicatedTried.delete(id);
  }

  private silenceTimeoutFor(id: string): number {
    const reqType = this.sent.get(id)?.type;
    if (reqType === 'mission_start' || reqType === 'mission_resume') {
      return AiClient.MISSION_SILENCE_MS;
    }
    return AiClient.SILENCE_MS;
  }

  private sendViaDedicatedSocket(id: string, message: Record<string, unknown>): void {
    this.closeDedicatedSocket(id);
    let dws: WebSocket;
    try {
      dws = new WebSocket(wsUrl('/ai'));
    } catch {
      return;
    }
    this.dedicatedSockets.set(id, dws);

    dws.onopen = () => {
      if (this.dedicatedSockets.get(id) !== dws) return;
      // Only rebuild the background main socket once this dedicated handshake has
      // finished so browsers that serialize per-host CONNECTING sockets (Firefox)
      // never queue this request behind a competing reconnect.
      if (!this.intentionalClose && !this.ws) this.connect();
      try {
        dws.send(JSON.stringify(message));
      } catch {
        this.dedicatedSockets.delete(id);
        try {
          dws.close();
        } catch {
          /* ignore */
        }
      }
    };

    dws.onmessage = (ev) => {
      if (this.dedicatedSockets.get(id) !== dws) return;
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'status' || msg.type === 'ready') {
        this.emitStatus(msg.status);
        this.touchAcked();
        return;
      }
      if (msg.type === 'accepted' && String(msg.id) === id) {
        if (this.pending.has(id)) {
          this.acked.add(id);
          this.touch(id);
        }
        return;
      }
      if (msg.type === 'keepalive' && String(msg.id) === id) {
        if (this.pending.has(id)) {
          this.acked.add(id);
          this.touch(id);
        }
        return;
      }
      if (msg.type === 'mission_event' && String(msg.id) === id) {
        this.acked.add(id);
        this.touch(id);
        this.pending.get(id)?.onMissionEvent?.(msg as MissionEvent);
        return;
      }
      if (msg.type === 'cancelled' && String(msg.id) === id) {
        const handlers = this.pending.get(id);
        this.pending.delete(id);
        this.disarmWatchdog(id);
        this.forget(id);
        this.closeDedicatedSocket(id);
        if (handlers) {
          if (handlers.onCancelled) handlers.onCancelled();
          else handlers.onError?.('AI request was cancelled');
        }
        return;
      }
      if ((msg.type === 'token' || msg.type === 'done' || msg.type === 'error') && (!msg.id || String(msg.id) === id)) {
        const handlers = this.pending.get(id);
        if (msg.type === 'token') {
          this.acked.add(id);
          this.touch(id);
          handlers?.onToken?.(msg.data);
        } else if (msg.type === 'done') {
          this.pending.delete(id);
          this.disarmWatchdog(id);
          this.forget(id);
          this.closeDedicatedSocket(id);
          handlers?.onDone?.(this.toCompletionResult(msg));
        } else if (msg.type === 'error') {
          this.pending.delete(id);
          this.disarmWatchdog(id);
          this.forget(id);
          this.closeDedicatedSocket(id);
          handlers?.onError?.(msg.message);
        }
      }
    };

    const onEnd = () => {
      if (this.dedicatedSockets.get(id) !== dws) return;
      this.dedicatedSockets.delete(id);
      if (!this.intentionalClose && !this.ws) this.connect();
      if (this.acked.has(id) && this.pending.has(id)) {
        const handlers = this.pending.get(id);
        this.pending.delete(id);
        this.disarmWatchdog(id);
        this.forget(id);
        handlers?.onError?.('AI connection closed');
      }
    };
    dws.onclose = onEnd;
    dws.onerror = onEnd;
  }

  /**
   * Arms a watchdog for a generation-type request.
   *
   * Two stages, because two different failures were being conflated:
   *  - no `accepted` frame within DELIVERY_MS → the frame never arrived
   *    (half-open socket, killed bridge). Rebuild the socket and resend once.
   *  - delivered but silent for SILENCE_MS → the bridge took the request and
   *    stopped answering. Report it; tokens reset this timer, so a long but
   *    healthy stream is never aborted.
   * Downloads are exempt from the silence stage: a multi-GB transfer
   * legitimately goes quiet between progress frames.
   */
  private armWatchdog(id: string, ms = AiClient.DELIVERY_MS) {
    this.disarmWatchdog(id);
    this.watchdogs.set(
      id,
      setTimeout(() => this.onWatchdog(id), ms)
    );
  }

  /** Restarts the timer after a frame proves the request is alive. */
  private touch(id: string) {
    if (!this.watchdogs.has(id)) return;
    this.armWatchdog(id, this.silenceTimeoutFor(id));
  }

  /**
   * Treats a status frame as liveness for every request the bridge has already
   * accepted.
   *
   * The silence timer was only reset by tokens, so a request waiting on a cold
   * engine — weights loading for 30-60 s on a busy machine, which is exactly
   * when `ensureTaskStarted` is streaming `starting` / `loading` frames — sat
   * with no tokens and was reported as "the bridge accepted it but stopped
   * responding" while the bridge was demonstrably working on it. A status frame
   * IS progress: it comes from the same process, on the same socket, and says
   * what stage the engine is at.
   *
   * Only acknowledged requests are extended. Extending the delivery timer on an
   * unsolicited status frame would mask a frame that genuinely never arrived.
   */
  private touchAcked(): void {
    for (const id of this.acked) this.touch(id);
  }

  private onWatchdog(id: string) {
    this.watchdogs.delete(id);
    const handlers = this.pending.get(id);
    if (!handlers) return;
    const message = this.sent.get(id);
    if (!this.acked.has(id) && message) {
      const attempts = this.retryCount.get(id) ?? 0;
      if (attempts === 0) {
        // Stage 1: rebuild the shared main socket and resend once.
        this.retryCount.set(id, 1);
        this.dropSocket();
        this.armWatchdog(id, AiClient.RETRY_MS);
        this.send(message);
        return;
      }
      if (!this.dedicatedTried.has(id)) {
        // Stage 2: dedicate a clean one-shot /ai socket without racing a concurrent
        // main-socket handshake; the main socket reconnects once dws opens or ends.
        this.dedicatedTried.add(id);
        this.retryCount.set(id, Math.max(attempts, 2));
        this.queue = this.queue.filter((item) => item.id !== id);
        this.dropSocket();
        this.armWatchdog(id, AiClient.RETRY_MS);
        this.sendViaDedicatedSocket(id, message);
        return;
      }
    }
    const wasAcked = this.acked.has(id);
    this.pending.delete(id);
    this.queue = this.queue.filter((item) => item.id !== id);
    this.forget(id);
    this.closeDedicatedSocket(id, true);
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'cancel', id }));
      } catch {
        /* best-effort cancel on timeout */
      }
    }
    if (wasAcked) {
      handlers.onError?.(
        'AI request timed out — the bridge accepted it but stopped responding. Check the console window for a crashed model server, then try again.'
      );
      return;
    }
    const closeHint = this.lastCloseCode != null ? ` (close=${this.lastCloseCode})` : '';
    void (async () => {
      let bridgeUp = false;
      try {
        const res = await fetch('/api/info', { signal: AbortSignal.timeout(2000), cache: 'no-store' });
        const body = res.ok ? await res.json().catch(() => null) : null;
        bridgeUp = Boolean(body?.ok);
      } catch {
        bridgeUp = false;
      }
      if (bridgeUp) {
        this.dropSocket();
        this.connect();
        handlers.onError?.(
          `AI request timed out — the bridge is running, but the /ai socket did not respond${closeHint}. Reconnecting — press Retry.`
        );
      } else {
        handlers.onError?.(
          'AI request timed out — the bridge is not running. Start ANSNEW IDE (start.bat), then press Retry.'
        );
      }
    })();
  }

  private disarmWatchdog(id: string) {
    const t = this.watchdogs.get(id);
    if (t) {
      clearTimeout(t);
      this.watchdogs.delete(id);
    }
  }

  private request(type: string, payload: Record<string, unknown>, handlers: CompleteHandlers): { cancel: () => void } {
    const id = String(this.nextId++);
    this.pending.set(id, handlers);
    const message = { type, id, ...payload };
    this.sent.set(id, message);
    this.armWatchdog(id);
    this.send(message);
    return { cancel: () => this.cancel(id) };
  }

  /**
   * Fetches status + model inventory. Designed so "bridge blip" never becomes
   * "user must press Retry":
   *
   *   1. WebSocket fast path (the same transport the pane uses, 8 s cap)
   *   2. HTTP fallback — GET /api/ai/status answers over plain REST, immune to
   *      half-open WebSocket state (measured all night at ~3 ms)
   *   3. Bounded retry rounds with backoff, covering a bridge that is being
   *      (re)started while the page probes
   *
   * `retries: 0` gives explicit user-triggered commands the fast-fail behaviour.
   */
  static fetchStatus(opts: { retries?: number } = {}): Promise<{
    status: AiStatus;
    models: AiModelInfo[];
    recommendation?: AiHardwareRecommendation;
  }> {
    const rounds = 1 + (opts.retries ?? 3);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const attempt = async (): Promise<{
      status: AiStatus;
      models: AiModelInfo[];
      recommendation?: AiHardwareRecommendation;
    }> => {
      try {
        // Prefer plain HTTP REST so status polling never spawns throwaway /ai
        // WebSockets that contend with Firefox's per-host CONNECTING limit.
        return await AiClient.restStatus(5000);
      } catch {
        return await AiClient.wsStatusOnce(8000);
      }
    };
    return (async () => {
      let lastError: unknown = null;
      for (let round = 0; round < rounds; round++) {
        if (round > 0) await sleep(round === 1 ? 600 : 1500);
        try {
          return await attempt();
        } catch (err) {
          lastError = err;
        }
      }
      throw new Error(
        `AI status unavailable after ${rounds} attempts — the bridge is not running. ` +
          `Start ANSNEW IDE (start.bat); the IDE reconnects by itself once it is up. (${String(lastError).slice(0, 80)})`
      );
    })();
  }

  /** One WebSocket status attempt: open → ask → answer, bounded. */
  private static wsStatusOnce(timeoutMs: number): Promise<{
    status: AiStatus;
    models: AiModelInfo[];
    recommendation?: AiHardwareRecommendation;
  }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl('/ai'));
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          ws.close();
        } catch {
          /* already gone */
        }
        fn();
      };
      const timeout = setTimeout(() => done(() => reject(new Error('websocket status timed out'))), timeoutMs);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'status') {
          done(() => resolve({ status: msg.status, models: msg.models, recommendation: msg.recommendation }));
        } else if (msg.type === 'error') {
          done(() => reject(new Error(msg.message)));
        }
      };
      ws.onerror = () => done(() => reject(new Error('cannot reach the AI bridge')));
      ws.onclose = () => done(() => reject(new Error('AI status connection closed')));
      ws.onopen = () => ws.send(JSON.stringify({ type: 'status' }));
    });
  }

  /** REST fallback for the status probe — no WebSocket state involved. */
  private static async restStatus(timeoutMs: number): Promise<{
    status: AiStatus;
    models: AiModelInfo[];
    recommendation?: AiHardwareRecommendation;
  }> {
    const res = await fetch('/api/ai/status', { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    if (!res.ok) throw new Error(`REST status HTTP ${res.status}`);
    const body = await res.json();
    if (!body?.ok || !body?.status) throw new Error('REST status payload malformed');
    return { status: body.status, models: body.models ?? [], recommendation: body.recommendation };
  }

  /** One-shot workspace index — the real file list the model is grounded in. */
  static fetchProject(): Promise<{ files: ProjectFile[]; truncated: boolean }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl('/ai'));
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          ws.close();
        } catch {
          /* already gone */
        }
        fn();
      };
      const timeout = setTimeout(() => done(() => reject(new Error('project index request timed out'))), 15000);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'project') {
          done(() => resolve({ files: msg.files ?? [], truncated: Boolean(msg.truncated) }));
        } else if (msg.type === 'error') {
          done(() => reject(new Error(msg.message)));
        }
      };
      ws.onerror = () => done(() => reject(new Error('cannot reach the AI bridge')));
      ws.onclose = () => done(() => reject(new Error('project index connection closed')));
      ws.onopen = () => ws.send(JSON.stringify({ type: 'project' }));
    });
  }

  /**
   * Phase 8 — first-run model manager.
   *
   * `download` streams progress frames (throttled by the bridge to ~4/s) and
   * resolves only after the SHA-256 matched; a mismatch is an error, never a
   * silently installed file. Cancelling aborts the transfer but keeps the
   * `.part`, so the next attempt resumes.
   */
  download(modelId: string, handlers: DownloadHandlers): { cancel: () => void } {
    const id = `dl-${this.nextId++}`;
    this.downloads.set(id, handlers);
    this.send({ type: 'download', id, modelId });
    return {
      cancel: () => {
        this.send({ type: 'downloadCancel', id, modelId });
      },
    };
  }

  /** Cancels any active transfer for `modelId`, even started on an earlier modal mount. */
  cancelDownloadByModel(modelId: string): void {
    this.send({ type: 'downloadCancel', modelId });
  }

  /**
   * Phase 8b — deletes a model's on-disk weights: the GGUF and any stale
   * `.part` from an interrupted download. One-shot; the bridge refuses while
   * the model is resident or transferring, and onDone carries the refreshed
   * inventory plus the bytes freed (for the toast that says what the delete
   * bought).
   */
  deleteModel(modelId: string, handlers: DownloadHandlers): void {
    const id = `rm-${this.nextId++}`;
    this.downloads.set(id, handlers);
    this.send({ type: 'modelDelete', id, modelId });
  }

  /** Hash-checks an installed weight file against the manifest. */
  verifyModel(modelId: string): Promise<VerifyResult> {
    const id = `vf-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        onDone: (result: any) => resolve(result?.verify ?? { ok: false, reason: 'no verdict returned' }),
        onError: (message) => reject(new Error(message)),
      });
      this.armWatchdog(id);
      const message = { type: 'verify', id, modelId };
      this.sent.set(id, message);
      this.send(message);
    });
  }

  /**
   * Fetches the model inventory + weights directory.
   *
   * WebSocket first, REST fallback — the same doctrine as fetchStatus: a
   * half-open or stalled /ai socket must not leave the model manager staring
   * at an empty list ("No models in the manifest" was exactly that failure
   * mode, measured in the field on 2026-12-10).
   */
  static async fetchModels(): Promise<{
    models: AiModelInfo[];
    dir: string;
    providers: ProviderInfo[];
    activeDownloads?: ActiveDownloadInfo[];
    diskSpace?: DiskSpaceInfo;
    settings?: AiSettings;
  }> {
    try {
      // Prefer REST status to avoid opening a transient WebSocket when HTTP is healthy.
      const res = await fetch('/api/ai/status', { signal: AbortSignal.timeout(5000), cache: 'no-store' });
      if (!res.ok) throw new Error(`REST status HTTP ${res.status}`);
      const body = await res.json();
      if (!body?.ok || !Array.isArray(body?.models)) throw new Error('REST status payload malformed');
      return {
        models: body.models as AiModelInfo[],
        dir: body.dir ?? '',
        providers: (body.providers ?? []) as ProviderInfo[],
        activeDownloads: (body.activeDownloads ?? []) as ActiveDownloadInfo[],
        diskSpace: body.diskSpace as DiskSpaceInfo | undefined,
        settings: body.settings as AiSettings | undefined,
      };
    } catch {
      return await AiClient.wsModelsOnce(8000);
    }
  }

  /** One WebSocket models attempt: open → ask → answer, bounded. */
  private static wsModelsOnce(timeoutMs: number): Promise<{
    models: AiModelInfo[];
    dir: string;
    providers: ProviderInfo[];
    activeDownloads?: ActiveDownloadInfo[];
    diskSpace?: DiskSpaceInfo;
  }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl('/ai'));
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          ws.close();
        } catch {
          /* already closing */
        }
        fn();
      };
      const timeout = setTimeout(() => done(() => reject(new Error('model inventory request timed out'))), timeoutMs);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'models')
          done(() =>
            resolve({
              models: msg.models ?? [],
              dir: msg.dir ?? '',
              providers: msg.providers ?? [],
              activeDownloads: msg.activeDownloads ?? [],
              diskSpace: msg.diskSpace,
            })
          );
        else if (msg.type === 'error') done(() => reject(new Error(msg.message)));
      };
      ws.onerror = () => done(() => reject(new Error('cannot reach the AI bridge')));
      ws.onclose = () => done(() => reject(new Error('AI models connection closed')));
      ws.onopen = () => ws.send(JSON.stringify({ type: 'models' }));
    });
  }

  /**
   * FIM completion. Returns a cancel handle. `prefix` is code before the
   * cursor, `suffix` after it, `context` the stable per-file preamble (§9).
   */
  complete(
    request: { task?: string; prefix: string; suffix: string; context?: string; maxTokens?: number },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('complete', request, handlers);
  }

  /** Chat request. `messages` optional — falls back to a single user message. */
  chat(
    request: {
      message: string;
      messages?: Array<{ role: string; content: string }>;
      /** Grounding: the open buffer, or the selection when there is one. */
      path?: string;
      text?: string;
      selection?: string;
      /** Include the project file index (pane toggle). */
      project?: boolean;
      maxTokens?: number;
    },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('chat', request, handlers);
  }

  /** Feature B — natural language to Spid3r, returned as an approval proposal. */
  generate(
    request: {
      instruction: string;
      text: string;
      path?: string;
      regionStart?: number;
      regionEnd?: number;
      project?: boolean;
      maxTokens?: number;
    },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('generate', request, handlers);
  }

  /**
   * Turns code the model already produced (a chat reply) into an approval
   * proposal. No inference: the bridge diffs the bytes against the live buffer
   * and runs `spidr check` on the candidate file, so a chat snippet gets the
   * same gate as Generate instead of a blind insert.
   *
   * `locate: true` asks the bridge to find where the code belongs, using its
   * patch engine, instead of trusting the offsets this side sends. The renderer
   * cannot see indentation drift or which function a fragment belongs to, and
   * guessing there is what produced "replace the whole file with 8 lines".
   */
  propose(
    request: {
      text: string;
      path?: string;
      regionStart?: number;
      regionEnd?: number;
      proposed: string;
      locate?: boolean;
    },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('propose', request, handlers);
  }

  /**
   * Asks the bridge to repair a proposal the compiler rejected.
   *
   * One explicit round, not a loop: the reply still arrives as a proposal, so
   * the user approves the repaired code exactly as they would approve any other
   * change. `candidate` is the whole file that failed to compile, which is what
   * the model needs to quote a SEARCH block from.
   */
  repair(
    request: {
      text: string;
      path?: string;
      code: string;
      candidate?: string;
      diagnostic?: Record<string, unknown> | null;
      instruction?: string;
      /**
       * The chat model selected in the AI pane. When set (or when
       * `requireModel` is true), the bridge routes the repair to that exact
       * model first and only falls back to mechanical compiler fixes if it
       * cannot answer.
       */
      modelId?: string;
      requireModel?: boolean;
    },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('repair', request, handlers);
  }

  /**
   * Multi-file edit. One instruction, several approval cards.
   * The bridge reads each baseline, patches it, and compiles the result.
   */
  agent(
    request: { instruction: string; text?: string; path?: string; maxTokens?: number },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('agent', request, handlers);
  }

  /** Feature E — refactor a region, returned as an approval proposal. */  refactor(
    request: {
      instruction?: string;
      text: string;
      path?: string;
      regionStart?: number;
      regionEnd?: number;
      project?: boolean;
      maxTokens?: number;
    },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('refactor', request, handlers);
  }

  /** Feature C — explain a selection. */
  explain(
    request: { question?: string; selection?: string; text?: string; path?: string; project?: boolean; maxTokens?: number },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('explain', request, handlers);
  }

  /** Feature D — explain compiler diagnostics, fed verbatim. */
  diagnose(
    request: {
      diagnostics: Array<Record<string, unknown>>;
      text?: string;
      path?: string;
      output?: string;
      project?: boolean;
      maxTokens?: number;
    },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('diagnose', request, handlers);
  }

  /** Starts a 9-state Never-Give-Up Dual-Master Mission (Bonsai 9B + Qwen2.5 7B). */
  missionStart(
    request: {
      goal: string;
      task?: string;
      profile?: 'balanced' | 'max';
      path?: string;
      text?: string;
      runEngines?: boolean;
      maxHealAttempts?: number;
    },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('mission_start', request, handlers);
  }

  missionResume(
    request: { runId: string; goal?: string; task?: string; profile?: 'balanced' | 'max'; path?: string; text?: string },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('mission_resume', request, handlers);
  }

  missionRollback(
    request: { runId: string; checkpointId?: string },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('mission_rollback', request, handlers);
  }

  missionList(handlers: CompleteHandlers): { cancel: () => void } {
    return this.request('mission_list', {}, handlers);
  }

  cancel(id: string): void {
    this.pending.delete(id);
    this.disarmWatchdog(id);
    this.forget(id);
    this.queue = this.queue.filter((item) => item.id !== id);
    if (this.dedicatedSockets.has(id)) {
      this.closeDedicatedSocket(id, true);
      return;
    }
    this.send({ type: 'cancel', id });
  }

  /**
   * Promise-based completion for the inline provider (Phase 5). Sends the
   * LIVE editor buffer so the server can build the §9 context and parse-
   * validate the suggestion; resolves with the text to insert (empty when
   * the suggestion failed validation or the model had nothing).
   */
  completeAsync(
    request: {
      text: string;
      cursorOffset: number;
      fileKey?: string;
      maxTokens?: number;
    },
    signal?: AbortSignal
  ): Promise<CompletionResult> {
    return new Promise((resolve, reject) => {
      const id = `inline-${this.nextId++}`;
      const empty = (): CompletionResult => ({ text: '', ttfbMs: null, totalMs: 0, valid: false });
      if (signal?.aborted) {
        resolve(empty());
        return;
      }
      const onAbort = () => {
        this.cancel(id);
        resolve(empty());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      this.pending.set(id, {
        onDone: (result) => {
          cleanup();
          resolve(result);
        },
        onError: (message) => {
          cleanup();
          reject(new Error(message));
        },
        onCancelled: () => {
          cleanup();
          resolve(empty());
        },
      });
      this.armWatchdog(id);
      const message = { type: 'complete', id, task: 'completion', ...request };
      this.sent.set(id, message);
      this.send(message);
    });
  }

  /**
   * Explicitly starts the inference server for a task (plan §8 warm-up), with
   * the outcome reported back on `handlers`.
   *
   * The handlers matter: a start can fail for four different reasons (missing
   * binary, unreadable weights, a held port, an engine that loads but cannot
   * generate) and the pane must show the reason and its hint, not just flip a
   * dot back to red. Without an id the bridge had nowhere to put that answer.
   */
  start(task: 'completion' | 'code' | 'chat', handlers: CompleteHandlers = {}): { cancel: () => void } {
    return this.request('start', { task }, handlers);
  }

  /**
   * Persists the chat-model choice and warms the new engine. Errors come back
   * as an `error` frame on the handlers — a refused switch (request in flight,
   * model not usable) must be visible, not silent.
   */
  selectModel(modelId: string, handlers: CompleteHandlers): { cancel: () => void } {
    return this.request('selectModel', { modelId }, handlers);
  }

  /**
   * Creates or updates a custom endpoint.
   *
   * Omitting `apiKey` means "keep the stored one": the form never echoes the
   * key back, so an untouched field must not erase it. Save is allowed to
   * succeed without a reachable endpoint — Test is the verb that checks.
   */
  saveProvider(
    request: {
      providerId?: string;
      label: string;
      baseUrl: string;
      apiKey?: string;
      model: string;
      contextTokens?: number;
      supportsCode?: boolean;
    },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('providerSave', request, handlers);
  }

  /** Fetches the advertised models from a draft or saved custom endpoint. */
  fetchProviderModels(
    request: { providerId?: string; baseUrl?: string; apiKey?: string },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('providerModels', request, handlers);
  }

  /** Removes an endpoint. Refused while it is the resident chat engine? No —
   * the bridge stops the runtime first, so the pane cannot be left pointed at
   * an endpoint that no longer exists. */
  deleteProvider(providerId: string, handlers: CompleteHandlers): { cancel: () => void } {
    return this.request('providerDelete', { providerId }, handlers);
  }

  /** One-token probe of a draft or a saved endpoint. */
  testProvider(
    request: { providerId?: string; label?: string; baseUrl?: string; apiKey?: string; model?: string },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('providerTest', request, handlers);
  }

  /** Stops the inference server (user toggled AI off — plan §8). */
  stop(): void {
    this.send({ type: 'stop' });
  }

  /** Reconnects the AI WebSocket so workspaceRoot refreshes on project switch. */
  reconnect(): void {
    if (this.intentionalClose) return;
    this.dropSocket();
    this.connect();
  }

  close(): void {
    this.intentionalClose = true;
    this.stopHeartbeat();
    if (this.onWake) {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.onWake);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', this.onWake);
      }
      this.onWake = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const id of [...this.dedicatedSockets.keys()]) {
      this.closeDedicatedSocket(id);
    }
    this.dedicatedSockets.clear();
    for (const t of this.watchdogs.values()) clearTimeout(t);
    this.watchdogs.clear();
    this.ws?.close();
    this.ws = null;
    this.connected = false;
    this.pending.clear();
    this.downloads.clear();
    this.acked.clear();
    this.sent.clear();
    this.retryCount.clear();
    this.dedicatedTried.clear();
    this.queue = [];
    this.statusListeners.clear();
  }
}
