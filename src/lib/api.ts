/** Thin client for the local bridge's REST surface. */

export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number;
}

export interface InfoResponse {
  ok: boolean;
  spid3r: { bin: string | null; source: string; version: string | null; available: boolean };
  workspace: string;
  platform: string;
}

export interface ExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  argv: string[];
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || `request failed: ${url}`);
  return json as T;
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || `request failed: ${url}`);
  return json as T;
}

export const api = {
  info: () => get<InfoResponse>('/api/info'),

  listDir: (path: string) =>
    get<{ ok: boolean; path: string; items: FsEntry[] }>(`/api/fs/list?path=${encodeURIComponent(path)}`),

  readFile: (path: string) =>
    get<{ ok: boolean; path: string; content: string }>(`/api/fs/read?path=${encodeURIComponent(path)}`),

  writeFile: (path: string, content: string) => post<{ ok: boolean }>('/api/fs/write', { path, content }),

  mkdir: (path: string) => post<{ ok: boolean }>('/api/fs/mkdir', { path }),

  rename: (from: string, to: string) => post<{ ok: boolean }>('/api/fs/rename', { from, to }),

  remove: (path: string) => post<{ ok: boolean }>('/api/fs/delete', { path }),

  exec: (body: { action: string; file?: string; engine?: string; jit?: string; extra?: string[] }) =>
    post<ExecResult>('/api/exec', body),
};

/** WebSocket URL for a bridge endpoint, matching the page's host. */
export function wsUrl(path: string): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // In dev the Vite server proxies these paths to the bridge.
  return `${proto}//${location.host}${path}`;
}

export interface StreamHandlers {
  onStart?: (argv: string[]) => void;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onExit?: (code: number, durationMs?: number) => void;
}

/** Streaming execution with cancellation, for long-running programs. */
export function streamExec(
  request: { action: string; file: string; engine?: string; jit?: string; extra?: string[] },
  handlers: StreamHandlers
): { kill: () => void; close: () => void } {
  const ws = new WebSocket(wsUrl('/exec'));

  ws.onopen = () => ws.send(JSON.stringify({ type: 'start', ...request }));
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'start':
        handlers.onStart?.(msg.argv || []);
        break;
      case 'stdout':
        handlers.onStdout?.(msg.data);
        break;
      case 'stderr':
        handlers.onStderr?.(msg.data);
        break;
      case 'exit':
        handlers.onExit?.(msg.code, msg.durationMs);
        break;
    }
  };

  return {
    kill: () => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'kill' })),
    close: () => ws.close(),
  };
}

/** Parses `spid3r check --json` output (JSON Lines, one diagnostic per line). */
export interface Diagnostic {
  severity: 'error' | 'warning' | 'info' | 'hint';
  code: string;
  phase: string;
  lint: string | null;
  message: string;
  file: string;
  line: number;
  col: number;
  len: number;
  help: string | null;
  /**
   * Which producer reported this. The language server and the compiler's
   * `check` pass are independent and disagree on details (the LSP sees the
   * unsaved buffer, `check` sees what is on disk), so they are kept in
   * separate buckets instead of overwriting each other.
   */
  source?: 'lsp' | 'check';
}

export function parseCheckJsonl(stdout: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      /* partial line from a killed process */
    }
  }
  return out;
}

export interface ProfileRow {
  count: number;
  percent: number;
  opcode: string;
}

/** Parses the `--prof` table into rows. */
export function parseProfile(stdout: string): { instructions: number; rows: ProfileRow[] } {
  const rows: ProfileRow[] = [];
  let instructions = 0;
  // Only trust rows after the profiler header. Program output can contain lines
  // that look like table rows ("5 10.0% foo") and would otherwise be counted as
  // opcodes.
  let inTable = false;

  for (const line of stdout.split('\n')) {
    if (/^=+\s*.*profile\s*=+/i.test(line.trim())) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;

    const ins = /^instructions:\s*(\d+)/.exec(line);
    if (ins) {
      instructions = Number(ins[1]);
      continue;
    }
    const m = /^\s*(\d+)\s+([\d.]+)%\s+(\S+)\s*$/.exec(line);
    if (m) rows.push({ count: Number(m[1]), percent: Number(m[2]), opcode: m[3] });
  }

  return { instructions, rows };
}

/** Parses `--coverage` output: file-level totals only. */
export function parseCoverage(stdout: string): Array<{ file: string; percent: number; covered: number; total: number }> {
  const out: Array<{ file: string; percent: number; covered: number; total: number }> = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*([\d.]+)%\s+(\d+)\/(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) {
      out.push({ percent: Number(m[1]), covered: Number(m[2]), total: Number(m[3]), file: m[4] });
    }
  }
  return out;
}

export interface DisasmSection {
  title: string;
  bytes: number;
  instructions: Array<{ offset: string; text: string }>;
}

/** Parses `spid3r disasm` output into sections of instructions. */
export function parseDisasm(stdout: string): DisasmSection[] {
  const sections: DisasmSection[] = [];
  let current: DisasmSection | null = null;

  for (const line of stdout.split('\n')) {
    const header = /^==\s+(.+?)\s+\((\d+)\s+bytes\)\s+==$/.exec(line.trim());
    if (header) {
      // The compiler prints a full path; the pane only needs the file name.
      const raw = header[1];
      const name = raw.split(/[\\/]/).pop() || raw;
      current = { title: name, bytes: Number(header[2]), instructions: [] };
      sections.push(current);
      continue;
    }
    const inst = /^\s*([0-9a-fA-F]+):\s+(.*)$/.exec(line);
    if (inst && current) {
      current.instructions.push({ offset: inst[1], text: inst[2] });
    }
  }

  return sections;
}
