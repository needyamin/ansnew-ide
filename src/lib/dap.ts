/**
 * Debug Adapter Protocol (DAP) WebSocket client talking to `spid3r debug --dap`
 * via the bridge's `/dap` Content-Length-to-JSON proxy.
 */

export interface DapStackFrame {
  id: number;
  name: string;
  source?: { path?: string; name?: string };
  line: number;
  column: number;
}

export interface DapScope {
  name: string;
  variablesReference: number;
  expensive?: boolean;
}

export interface DapVariable {
  name: string;
  value: string;
  type?: string;
  variablesReference: number;
}

export interface DapClientOptions {
  onStopped?: (body: { reason: string; threadId?: number; description?: string }) => void;
  onContinued?: (body: { threadId?: number }) => void;
  onOutput?: (body: { category?: string; output: string }) => void;
  onTerminated?: () => void;
  onClose?: () => void;
  onError?: (err: Error) => void;
}

export class DapClient {
  private ws: WebSocket | null = null;
  private seq = 1;
  private pending = new Map<
    number,
    { resolve: (body: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private opts: DapClientOptions;
  private disposed = false;

  constructor(opts: DapClientOptions) {
    this.opts = opts;
  }

  connect(url: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('DAP client disposed'));
    return new Promise((resolve, reject) => {
      let opened = false;
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        opened = true;
        resolve();
      };

      ws.onmessage = (ev) => {
        let msg: any;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        this.handleMessage(msg);
      };

      ws.onerror = () => {
        const err = new Error('DAP WebSocket connection failed');
        this.opts.onError?.(err);
        if (!opened) reject(err);
      };

      ws.onclose = () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('DAP session closed'));
        }
        this.pending.clear();
        this.opts.onClose?.();
        if (!opened) reject(new Error('DAP WebSocket closed before connecting'));
      };
    });
  }

  private handleMessage(msg: any): void {
    if (msg.type === 'response' && typeof msg.request_seq === 'number') {
      const p = this.pending.get(msg.request_seq);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.request_seq);
        if (msg.success === false) p.reject(new Error(msg.message || `DAP error: ${msg.command || 'request'}`));
        else p.resolve(msg.body || {});
      }
      return;
    }

    if (msg.type === 'event') {
      switch (msg.event) {
        case 'stopped':
          this.opts.onStopped?.(msg.body || { reason: 'pause' });
          break;
        case 'continued':
          this.opts.onContinued?.(msg.body || {});
          break;
        case 'output':
          if (msg.body?.output) this.opts.onOutput?.(msg.body);
          break;
        case 'terminated':
        case 'exited':
          this.opts.onTerminated?.();
          break;
        default:
          break;
      }
    }
  }

  private request<T = any>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    if (this.disposed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('DAP adapter is not connected'));
    }
    const seq = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(seq)) {
          this.pending.delete(seq);
          reject(new Error(`DAP request timed out: ${command}`));
        }
      }, 15000);
      this.pending.set(seq, { resolve, reject, timer });
      this.ws!.send(
        JSON.stringify({
          seq,
          type: 'request',
          command,
          arguments: args,
        })
      );
    });
  }

  async initialize(): Promise<any> {
    return this.request('initialize', {
      adapterID: 'spid3r',
      clientID: 'spid3r-studio',
      clientName: 'Spid3r Studio',
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
    });
  }

  async launch(opts: {
    program: string;
    stopOnEntry?: boolean;
    args?: string[];
    env?: Record<string, string>;
  }): Promise<any> {
    return this.request('launch', {
      program: opts.program,
      stopOnEntry: Boolean(opts.stopOnEntry),
      ...(opts.args?.length ? { args: opts.args } : {}),
      ...(opts.env && Object.keys(opts.env).length ? { env: opts.env } : {}),
    });
  }

  async setBreakpoints(sourcePath: string, lines: number[]): Promise<Array<{ verified: boolean; line?: number }>> {
    const res = await this.request<{ breakpoints?: Array<{ verified: boolean; line?: number }> }>('setBreakpoints', {
      source: { path: sourcePath },
      breakpoints: lines.map((line) => ({ line })),
    });
    return res.breakpoints || [];
  }

  async configurationDone(): Promise<void> {
    await this.request('configurationDone', {});
  }

  async continue(threadId = 1): Promise<void> {
    await this.request('continue', { threadId });
  }

  async next(threadId = 1): Promise<void> {
    await this.request('next', { threadId });
  }

  async stepIn(threadId = 1): Promise<void> {
    await this.request('stepIn', { threadId });
  }

  async stepOut(threadId = 1): Promise<void> {
    await this.request('stepOut', { threadId });
  }

  async pause(threadId = 1): Promise<void> {
    await this.request('pause', { threadId });
  }

  async stackTrace(threadId = 1): Promise<DapStackFrame[]> {
    const res = await this.request<{ stackFrames?: DapStackFrame[] }>('stackTrace', {
      threadId,
      startFrame: 0,
      levels: 25,
    });
    return res.stackFrames || [];
  }

  async scopes(frameId: number): Promise<DapScope[]> {
    const res = await this.request<{ scopes?: DapScope[] }>('scopes', { frameId });
    return res.scopes || [];
  }

  async variables(variablesReference: number): Promise<DapVariable[]> {
    if (!variablesReference) return [];
    const res = await this.request<{ variables?: DapVariable[] }>('variables', { variablesReference });
    return res.variables || [];
  }

  async evaluate(expression: string, frameId?: number): Promise<{ result: string; type?: string }> {
    const res = await this.request<{ result?: string; type?: string }>('evaluate', {
      expression,
      ...(frameId !== undefined ? { frameId } : {}),
      context: 'repl',
    });
    return { result: String(res.result ?? ''), type: res.type };
  }

  async disconnect(terminateDebuggee = true): Promise<void> {
    try {
      await this.request('disconnect', { terminateDebuggee });
    } catch {
      /* ignore */
    }
    this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('DAP client disposed'));
    }
    this.pending.clear();
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }
}
