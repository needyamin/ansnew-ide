import { wsUrl } from './api';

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
  model: { id: string; task: string; file: string } | null;
  port: number | null;
  activeRequests: number;
  /** Phase 7 reporting — what the resident server is actually doing. */
  backend?: string;
  threads?: number | null;
  ctxTokens?: number | null;
  residentBytes?: number;
  startedAt?: number | null;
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

export interface AiModelInfo {
  id: string;
  task: string;
  /** Tasks this entry can serve (Phase 6+: one entry may serve several). */
  tasks?: string[];
  license: string;
  quant?: string | null;
  present: boolean;
  sizeBytes: number;
  /** Size declared by the manifest — known before anything is downloaded. */
  manifestBytes?: number;
  contextTokens: number;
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
  /** `spid3r check` verdict on the whole candidate file. */
  valid: boolean;
  invalidReason: string | null;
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
  note?: string | null;
  /** Present on a `verify` reply — the manifest hash verdict. */
  verify?: VerifyResult;
  /** Refreshed inventory, present on download/verify replies. */
  models?: AiModelInfo[];
}

export interface CompleteHandlers {
  onToken?: (delta: string) => void;
  onDone?: (result: CompletionResult) => void;
  onError?: (message: string) => void;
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
  onDone?: (result: { bytes: number; models: AiModelInfo[] }) => void;
  onError?: (message: string) => void;
  onCancelled?: () => void;
}

export interface VerifyResult {
  ok: boolean;
  expected?: string;
  actual?: string;
  reason?: string;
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
  private connected = false;
  private queue: Array<() => void> = [];

  connect(): void {
    if (this.ws) return;
    const ws = new WebSocket(wsUrl('/ai'));
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      // Flush anything requested while the socket was opening.
      for (const fn of this.queue) fn();
      this.queue = [];
    };
    ws.onmessage = (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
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
        const dl = this.downloads.get(String(msg.id));
        if (dl) {
          this.downloads.delete(String(msg.id));
          dl.onCancelled?.();
          return;
        }
      }
      if (msg.type === 'token' || msg.type === 'done' || msg.type === 'error') {
        // Downloads share the id space but not the frame shape: their `done`
        // carries bytes + a refreshed inventory, not generated text.
        const dl = this.downloads.get(String(msg.id));
        if (dl && msg.type === 'done') {
          this.downloads.delete(String(msg.id));
          dl.onDone?.({ bytes: msg.bytes ?? 0, models: msg.models ?? [] });
          return;
        }
        if (dl && msg.type === 'error') {
          this.downloads.delete(String(msg.id));
          dl.onError?.(msg.message);
          return;
        }
        const handlers = this.pending.get(String(msg.id));
        if (msg.type === 'token') handlers?.onToken?.(msg.data);
        if (msg.type === 'done') {
          this.pending.delete(String(msg.id));
          this.disarmWatchdog(String(msg.id));
          handlers?.onDone?.({
            text: msg.text ?? '',
            ttfbMs: msg.ttfbMs ?? null,
            totalMs: msg.totalMs ?? null,
            // Parse-validation verdict from the bridge (§5A); undefined on
            // the chat path, where no candidate was validated.
            valid: typeof msg.valid === 'boolean' ? msg.valid : undefined,
            invalidReason: msg.invalidReason ?? null,
            proposal: msg.proposal ?? null,
            note: msg.note ?? null,
            // Phase 8: the verify and download replies share this frame but
            // carry different payloads — dropping them would make every
            // Verify button report "no verdict returned".
            verify: msg.verify,
            models: msg.models,
          });
        }
        if (msg.type === 'error') {
          if (msg.id) this.pending.delete(String(msg.id));
          handlers?.onError?.(msg.message);
        }
      }
    };
    ws.onclose = () => {
      this.connected = false;
      // Fail everything in flight so callers do not hang on a dead socket.
      for (const [, h] of this.pending) h.onError?.('AI connection closed');
      this.pending.clear();
      for (const [, h] of this.downloads) h.onError?.('AI connection closed');
      this.downloads.clear();
      for (const [, t] of this.watchdogs) clearTimeout(t);
      this.watchdogs.clear();
      this.ws = null;
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private send(msg: Record<string, unknown>): void {
    // Reconnect on demand: this socket can drop under the page (bridge
    // restart, laptop sleep, a stale tab). Without this, every request after
    // a drop queued forever and the pane showed "…" with no response — found
    // live when a user's chat hung while the bridge reported zero requests.
    if (!this.ws) this.connect();
    const doSend = () => this.ws?.send(JSON.stringify(msg));
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) doSend();
    else this.queue.push(doSend);
  }

  /**
   * Arms a watchdog for a generation-type request. Inference itself can take
   * a while, but tokens stream continuously and model load is ~2 s — silence
   * longer than this means the request never reached the bridge (dropped
   * socket, dead bridge) and the caller must hear about it instead of waiting
   * forever. Downloads are exempt: a multi-GB transfer legitimately silences.
   */
  private armWatchdog(id: string, ms = 150000) {
    this.watchdogs.set(
      id,
      setTimeout(() => {
        const handlers = this.pending.get(id);
        if (handlers) {
          this.pending.delete(id);
          handlers.onError?.('AI request timed out — no response from the bridge. Is it still running? (Check the console window, then try again.)');
        }
        this.watchdogs.delete(id);
      }, ms)
    );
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
    this.armWatchdog(id);
    this.send({ type, id, ...payload });
    return { cancel: () => this.cancel(id) };
  }

  /** Fetches status + model inventory. One-shot: opens, asks, closes. */
  static fetchStatus(): Promise<{ status: AiStatus; models: AiModelInfo[] }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl('/ai'));
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('AI status request timed out'));
      }, 10000);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'status') {
          clearTimeout(timeout);
          resolve({ status: msg.status, models: msg.models });
          ws.close();
        } else if (msg.type === 'error') {
          clearTimeout(timeout);
          reject(new Error(msg.message));
          ws.close();
        }
      };
      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('cannot reach the AI bridge'));
      };
      ws.onopen = () => ws.send(JSON.stringify({ type: 'status' }));
    });
  }

  /** One-shot workspace index — the real file list the model is grounded in. */
  static fetchProject(): Promise<{ files: ProjectFile[]; truncated: boolean }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl('/ai'));
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('project index request timed out'));
      }, 15000);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'project') {
          clearTimeout(timeout);
          resolve({ files: msg.files ?? [], truncated: Boolean(msg.truncated) });
          ws.close();
        } else if (msg.type === 'error') {
          clearTimeout(timeout);
          reject(new Error(msg.message));
          ws.close();
        }
      };
      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('cannot reach the AI bridge'));
      };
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
        this.send({ type: 'downloadCancel', id });
      },
    };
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
      this.send({ type: 'verify', id, modelId });
    });
  }

  /** Fetches the model inventory + weights directory. One-shot. */
  static fetchModels(): Promise<{ models: AiModelInfo[]; dir: string }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl('/ai'));
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('model inventory request timed out'));
      }, 10000);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'models') {
          clearTimeout(timeout);
          resolve({ models: msg.models ?? [], dir: msg.dir ?? '' });
          ws.close();
        } else if (msg.type === 'error') {
          clearTimeout(timeout);
          reject(new Error(msg.message));
          ws.close();
        }
      };
      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('cannot reach the AI bridge'));
      };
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
   */
  propose(
    request: { text: string; path?: string; regionStart: number; regionEnd: number; proposed: string },
    handlers: CompleteHandlers
  ): { cancel: () => void } {
    return this.request('propose', request, handlers);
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

  cancel(id: string): void {
    this.pending.delete(id);
    this.disarmWatchdog(id);
    this.send({ type: 'cancel', id });
  }

  /**
   * Promise-based completion for the inline provider (Phase 5). Sends the
   * LIVE editor buffer so the server can build the §9 context and parse-
   * validate the suggestion; resolves with the text to insert (empty when
   * the suggestion failed validation or the model had nothing).
   */
  completeAsync(request: {
    text: string;
    cursorOffset: number;
    fileKey?: string;
    maxTokens?: number;
  }): Promise<CompletionResult> {
    return new Promise((resolve, reject) => {
      const id = `inline-${this.nextId++}`;
      this.pending.set(id, {
        onDone: (result) => resolve(result),
        onError: (message) => reject(new Error(message)),
      });
      this.armWatchdog(id);
      this.send({ type: 'complete', id, task: 'completion', ...request });
    });
  }

  /** Explicitly starts the inference server for a task (plan §8 warm-up). */
  start(task: 'completion' | 'code' | 'chat'): void {
    this.send({ type: 'start', task });
  }

  /** Stops the inference server (user toggled AI off — plan §8). */
  stop(): void {
    this.send({ type: 'stop' });
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
    this.connected = false;
    this.pending.clear();
    this.downloads.clear();
  }
}
