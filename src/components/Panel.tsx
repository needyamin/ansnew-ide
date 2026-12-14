import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { loadIdeSession, useIde, type PanelTab } from '../state/ide';
import { api, wsUrl, type Diagnostic } from '../lib/api';
import { Codicon } from './icons';

interface Props {
  onOpenFile: (path: string, name: string) => unknown;
  onClose: () => void;
  onDiagnose: (diagnostic: Diagnostic & { path: string }) => void;
  onDisassemble?: () => void;
  onStepProblem?: (dir: -1 | 1) => void;
}

function clampPanelHeight(wanted: number): number {
  const max = Math.max(120, window.innerHeight - 220);
  return Math.max(100, Math.min(max, wanted));
}

export function Panel({ onOpenFile, onClose, onDiagnose, onDisassemble, onStepProblem }: Props) {
  const { state, dispatch } = useIde();
  const [height, setHeight] = useState(() => clampPanelHeight(loadIdeSession()?.panelHeight ?? 232));
  const [maximized, setMaximized] = useState(false);
  const preMaxHeightRef = useRef(height);
  const draggingRef = useRef(false);

  useEffect(() => {
    if (maximized) return;
    window.dispatchEvent(new CustomEvent('spid3r:panelheight-changed', { detail: { height } }));
  }, [height, maximized]);

  const allDiagnostics = Object.entries(state.diagnostics).flatMap(([path, list]) =>
    list.map((d) => ({ ...d, path }))
  );

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      const next = window.innerHeight - e.clientY - 22;
      setMaximized(false);
      setHeight(clampPanelHeight(next));
    };
    const onUp = () => {
      draggingRef.current = false;
      document.body.style.cursor = '';
    };
    const onWindowResize = () => {
      setHeight((h) => (maximized ? clampPanelHeight(window.innerHeight - 220) : clampPanelHeight(h)));
    };
    const onRequestHeight = (e: Event) => {
      const wanted = Number((e as CustomEvent).detail?.height) || 420;
      setMaximized(false);
      setHeight(clampPanelHeight(wanted));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('spid3r:panelheight', onRequestHeight as EventListener);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('spid3r:panelheight', onRequestHeight as EventListener);
    };
  }, [maximized]);

  const toggleMaximize = () => {
    if (maximized) {
      setMaximized(false);
      setHeight(clampPanelHeight(preMaxHeightRef.current));
    } else {
      preMaxHeightRef.current = height;
      setMaximized(true);
      setHeight(clampPanelHeight(window.innerHeight - 220));
    }
  };

  const [terminalOpened, setTerminalOpened] = useState(() => state.panelTab === 'terminal');

  useEffect(() => {
    if (state.panelTab === 'terminal') setTerminalOpened(true);
  }, [state.panelTab]);

  const hidden = !state.panelVisible;

  const tabs: Array<{ id: PanelTab; label: string; count?: number }> = [
    { id: 'problems', label: 'Problems', count: allDiagnostics.length },
    { id: 'output', label: 'Output' },
    { id: 'terminal', label: 'Terminal' },
    { id: 'bytecode', label: 'Bytecode' },
    { id: 'profile', label: 'Profile' },
  ];

  return (
    <div className="panel" style={{ height, display: hidden ? 'none' : undefined }}>
      <div
        className="panel__resizer"
        onPointerDown={(e) => {
          e.preventDefault();
          draggingRef.current = true;
          document.body.style.cursor = 'ns-resize';
        }}
      />
      <div className="panel__header">
        <div className="panel__tabs">
          {tabs.map((t) => (
            <button
              key={t.id}
              className={`panel__tab${state.panelTab === t.id ? ' panel__tab--active' : ''}`}
              onClick={() => dispatch({ type: 'setPanelTab', tab: t.id })}
            >
              {t.label}
              {t.count !== undefined && t.count > 0 && <span className="panel__count">{t.count}</span>}
            </button>
          ))}
        </div>
        <div className="panel__actions">
          <button
            className="iconbtn"
            onClick={toggleMaximize}
            title={maximized ? 'Restore Panel Size' : 'Maximize Panel Size'}
          >
            <Codicon name={maximized ? 'chevron-down' : 'chevron-up'} size={15} />
          </button>
          <button className="iconbtn" onClick={onClose} title="Close Panel">
            <Codicon name="close" size={15} />
          </button>
        </div>
      </div>

      <div className="panel__body">
        {state.panelTab === 'problems' && (
          <Problems
            diagnostics={allDiagnostics}
            activePath={state.activePath}
            onDiagnose={onDiagnose}
            onStepProblem={onStepProblem}
            onSelect={async (d) => {
              await onOpenFile(d.path, d.path.split('/').pop() || d.path);
              requestAnimationFrame(() =>
                window.dispatchEvent(
                  new CustomEvent('spid3r:reveal', { detail: { path: d.path, line: d.line, column: d.col } })
                )
              );
            }}
          />
        )}
        {state.panelTab === 'output' && <Output />}
        {terminalOpened && (
          <div style={{ display: state.panelTab === 'terminal' ? 'block' : 'none', height: '100%' }}>
            <TerminalManager visible={!hidden && state.panelTab === 'terminal'} />
          </div>
        )}
        {state.panelTab === 'bytecode' && (
          <Bytecode onDisassemble={onDisassemble} activePath={state.activePath} />
        )}
        {state.panelTab === 'profile' && <Profile />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ problems

function Problems({
  diagnostics,
  activePath,
  onSelect,
  onDiagnose,
  onStepProblem,
}: {
  diagnostics: Array<Diagnostic & { path: string }>;
  activePath: string | null;
  onSelect: (d: Diagnostic & { path: string }) => void;
  onDiagnose: (d: Diagnostic & { path: string }) => void;
  onStepProblem?: (dir: -1 | 1) => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState('');
  const [severity, setSeverity] = useState<'all' | 'error' | 'warning' | 'info'>('all');
  const [activeOnly, setActiveOnly] = useState(false);

  const q = filter.trim().toLowerCase();
  const visible = diagnostics.filter((d) => {
    if (activeOnly && activePath && d.path !== activePath) return false;
    if (severity !== 'all' && d.severity !== severity) return false;
    if (
      q &&
      !d.path.toLowerCase().includes(q) &&
      !d.message.toLowerCase().includes(q) &&
      !String(d.code || '').toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });

  const byFile = new Map<string, Array<Diagnostic & { path: string }>>();
  for (const d of visible) {
    const list = byFile.get(d.path) || [];
    list.push(d);
    byFile.set(d.path, list);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="panel__toolbar" data-testid="problems-toolbar">
        <input
          className="vsinput panel__filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter problems (file, message, code)…"
          aria-label="Filter problems"
        />
        <div className="panel__pills" role="group" aria-label="Problem severity filter">
          {(['all', 'error', 'warning', 'info'] as const).map((sev) => (
            <button
              key={sev}
              type="button"
              className={`mini${severity === sev ? ' mini--active' : ''}`}
              data-testid={`problems-sev-${sev}`}
              onClick={() => setSeverity(sev)}
            >
              {sev === 'all' ? 'All' : sev === 'error' ? 'Errors' : sev === 'warning' ? 'Warnings' : 'Info'}
            </button>
          ))}
        </div>
        <label className="panel__check" title="Show problems in active file only">
          <input type="checkbox" checked={activeOnly} onChange={(e) => setActiveOnly(e.target.checked)} />
          <span>Active File</span>
        </label>
        {onStepProblem && diagnostics.length > 0 && (
          <>
            <button type="button" className="mini" onClick={() => onStepProblem(-1)} title="Previous Problem (Shift+F8)">
              Prev
            </button>
            <button type="button" className="mini" onClick={() => onStepProblem(1)} title="Next Problem (F8)">
              Next
            </button>
          </>
        )}
        <span className="panel__toolbar-meta">
          {visible.length} / {diagnostics.length}
        </span>
      </div>
      {diagnostics.length === 0 ? (
        <div className="empty">No problems have been detected in the workspace.</div>
      ) : visible.length === 0 ? (
        <div className="empty">No problems match &ldquo;{filter}&rdquo;.</div>
      ) : (
        <div className="problems" style={{ flex: 1, overflow: 'auto' }}>
          {[...byFile.entries()].map(([path, list]) => {
            const isCollapsed = Boolean(collapsed[path]);
            const parts = path.split('/');
            const fileName = parts.pop() || path;
            const dirPath = parts.join('/');
            return (
              <div key={path}>
                <div
                  className="problems__group"
                  onClick={() => setCollapsed((cur) => ({ ...cur, [path]: !cur[path] }))}
                >
                  <Codicon name={isCollapsed ? 'chevron-right' : 'chevron-down'} size={14} />
                  <span style={{ color: '#519ABA', display: 'grid', placeItems: 'center' }}>
                    <Codicon name="file-code" size={14} />
                  </span>
                  <span className="problems__group-name">{fileName}</span>
                  {dirPath && <span className="problems__group-dir">{dirPath}</span>}
                  <span className="panel__count">{list.length}</span>
                </div>
                {!isCollapsed &&
                  list.map((d, i) => {
                    const iconName = d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info';
                    const iconColor =
                      d.severity === 'error' ? 'var(--error)' : d.severity === 'warning' ? 'var(--warning)' : 'var(--info)';
                    const srcLabel = d.source === 'check' ? 'spid3r' : 'lsp';
                    return (
                      <div key={`${path}-${i}`} className="problem" onClick={() => onSelect(d)}>
                        <span className="problem__icon" style={{ color: iconColor }}>
                          <Codicon name={iconName} size={14} />
                        </span>
                        <span className="problem__msg" title={d.help ? `${d.message} — ${d.help}` : d.message}>
                          {d.message}
                        </span>
                        <span
                          className="problem__src"
                          title={
                            d.source === 'check'
                              ? 'Reported by the compiler check pass'
                              : 'Reported by the language server'
                          }
                        >
                          {srcLabel}
                          {d.code ? `(${d.code})` : ''}
                        </span>
                        <span className="problem__loc">
                          [Ln {d.line}, Col {d.col}]
                        </span>
                        <button
                          className="problem__ai"
                          title="Explain this diagnostic with the local AI"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDiagnose(d);
                          }}
                        >
                          <Codicon name="sparkle" size={13} />
                        </button>
                      </div>
                    );
                  })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ output

function Output() {
  const { state, dispatch } = useIde();
  const ref = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState('');
  const [channelFilter, setChannelFilter] = useState<'all' | 'run' | 'lsp' | 'debug' | 'error'>('all');
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);

  const q = filter.trim().toLowerCase();
  const visible = state.output.filter((l) => {
    const ch = l.channel ?? 'run';
    if (channelFilter === 'error' && l.kind !== 'error' && l.kind !== 'stderr') return false;
    if (channelFilter !== 'all' && channelFilter !== 'error' && ch !== channelFilter) return false;
    if (q && !l.text.toLowerCase().includes(q)) return false;
    return true;
  });

  useEffect(() => {
    if (autoScroll && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [state.output, filter, channelFilter, autoScroll]);

  const handleCopyAll = async () => {
    const raw = visible.map((l) => (l.kind === 'command' ? `$ ${l.text}` : l.text)).join('\n');
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard permission denied */
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="panel__toolbar" data-testid="output-toolbar">
        <select
          className="vsselect output__channel"
          value={channelFilter}
          onChange={(e) => setChannelFilter(e.target.value as any)}
          aria-label="Output channel"
          data-testid="output-channel-select"
        >
          <option value="all">All Channels</option>
          <option value="run">Run &amp; Build</option>
          <option value="lsp">Language Server</option>
          <option value="debug">Debugger</option>
          <option value="error">Errors Only</option>
        </select>
        <input
          className="vsinput panel__filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter output lines…"
          aria-label="Filter output"
        />
        <button
          type="button"
          className={`mini${!autoScroll ? ' mini--active' : ''}`}
          data-testid="output-scroll-lock"
          onClick={() => setAutoScroll((v) => !v)}
          title={autoScroll ? 'Auto-scroll enabled (click to lock)' : 'Scroll locked (click to follow)'}
        >
          {autoScroll ? 'Follow' : 'Locked'}
        </button>
        <button className="mini" onClick={() => void handleCopyAll()} disabled={visible.length === 0}>
          {copied ? 'Copied' : 'Copy All'}
        </button>
        <button className="mini" onClick={() => dispatch({ type: 'clearOutput' })} disabled={state.output.length === 0}>
          Clear
        </button>
      </div>
      <div ref={ref} style={{ flex: 1, overflow: 'auto' }}>
        <div className="output">
          {state.output.length === 0 && <span className="output__meta">No output yet. Run a file to see results.</span>}
          {state.output.length > 0 && visible.length === 0 && (
            <span className="output__meta">No output lines match &ldquo;{filter}&rdquo;.</span>
          )}
          {visible.map((line, i) => (
            <div key={i} className={`output__line--${line.kind}`}>
              {line.kind === 'command' ? '$ ' : ''}
              {line.text}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ terminal

type ShellKind = 'default' | 'powershell' | 'cmd' | 'bash';

interface TermSession {
  id: number;
  title: string;
  shell: ShellKind;
  clearCount: number;
}

function TerminalManager({ visible }: { visible: boolean }) {
  const nextIdRef = useRef(2);
  const [selectedShell, setSelectedShell] = useState<ShellKind>('default');
  const [sessions, setSessions] = useState<TermSession[]>([{ id: 1, title: 'Terminal 1', shell: 'default', clearCount: 0 }]);
  const [activeId, setActiveId] = useState(1);
  const [splitId, setSplitId] = useState<number | null>(null);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const selectedShellRef = useRef(selectedShell);
  selectedShellRef.current = selectedShell;

  const addTerminal = () => {
    const id = nextIdRef.current++;
    const sh = selectedShellRef.current;
    const shellLabel =
      sh === 'powershell' ? 'PowerShell' : sh === 'cmd' ? 'CMD' : sh === 'bash' ? 'Git Bash' : 'Terminal';
    const next = [...sessionsRef.current, { id, title: `${shellLabel} ${id}`, shell: sh, clearCount: 0 }];
    setSessions(next);
    setActiveId(id);
    return id;
  };

  useEffect(() => {
    const onNew = () => addTerminal();
    const onWorkspaceSwitched = () => {
      const id = nextIdRef.current++;
      const sh = selectedShellRef.current;
      const shellLabel =
        sh === 'powershell' ? 'PowerShell' : sh === 'cmd' ? 'CMD' : sh === 'bash' ? 'Git Bash' : 'Terminal';
      setSessions([{ id, title: `${shellLabel} ${id}`, shell: sh, clearCount: 0 }]);
      setActiveId(id);
      setSplitId(null);
    };
    window.addEventListener('spid3r:terminal-new', onNew);
    window.addEventListener('spid3r:workspace-switched', onWorkspaceSwitched);
    return () => {
      window.removeEventListener('spid3r:terminal-new', onNew);
      window.removeEventListener('spid3r:workspace-switched', onWorkspaceSwitched);
    };
  }, []);

  const killTerminal = (id: number) => {
    const current = sessionsRef.current;
    if (current.length <= 1) {
      const nextId = nextIdRef.current++;
      const fresh: TermSession = { id: nextId, title: `Terminal ${nextId}`, shell: selectedShellRef.current, clearCount: 0 };
      setSessions([fresh]);
      setActiveId(nextId);
      setSplitId(null);
      return;
    }
    const next = current.filter((s) => s.id !== id);
    setSessions(next);
    if (activeIdRef.current === id) setActiveId(next[next.length - 1].id);
    if (splitId === id) setSplitId(null);
  };

  const toggleSplit = () => {
    if (splitId !== null) {
      setSplitId(null);
      return;
    }
    const other = sessionsRef.current.find((s) => s.id !== activeId);
    if (other) {
      setSplitId(other.id);
      return;
    }
    const createdId = nextIdRef.current++;
    const sh = selectedShellRef.current;
    const shellLabel =
      sh === 'powershell' ? 'PowerShell' : sh === 'cmd' ? 'CMD' : sh === 'bash' ? 'Git Bash' : 'Terminal';
    setSessions((prev) => [...prev, { id: createdId, title: `${shellLabel} ${createdId}`, shell: sh, clearCount: 0 }]);
    setSplitId(createdId);
  };

  const clearActive = () => {
    setSessions((prev) => prev.map((s) => (s.id === activeId ? { ...s, clearCount: s.clearCount + 1 } : s)));
  };

  const hasValidSplit = splitId !== null && splitId !== activeId && sessions.some((s) => s.id === splitId);

  return (
    <div className="term-mgr" data-testid="terminal-manager">
      <div className="term-mgr__bar">
        <div className="term-mgr__tabs">
          {sessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`term-mgr__tab${s.id === activeId || (hasValidSplit && s.id === splitId) ? ' is-active' : ''}`}
              onClick={() => setActiveId(s.id)}
              title={`${s.title} (${s.shell})`}
            >
              <Codicon name="terminal" size={12} />
              <span>{s.title}</span>
              {sessions.length > 1 && (
                <span
                  className="term-mgr__tab-x"
                  onClick={(e) => {
                    e.stopPropagation();
                    killTerminal(s.id);
                  }}
                  title="Close Terminal"
                >
                  ×
                </span>
              )}
            </button>
          ))}
        </div>
        <div className="term-mgr__controls">
          <select
            className="vsselect term-mgr__shell"
            value={selectedShell}
            onChange={(e) => setSelectedShell(e.target.value as ShellKind)}
            aria-label="Shell profile"
            title="Shell profile for new terminals"
          >
            <option value="default">Default Shell</option>
            <option value="powershell">PowerShell</option>
            <option value="cmd">Command Prompt</option>
            <option value="bash">Git Bash</option>
          </select>
          <button type="button" className="mini" onClick={addTerminal} title="New Terminal">
            + New Terminal
          </button>
          <button
            type="button"
            className={`mini${hasValidSplit ? ' mini--active' : ''}`}
            data-testid="terminal-split-btn"
            onClick={toggleSplit}
            title={hasValidSplit ? 'Unsplit Terminal' : 'Split Terminal Side-by-Side'}
          >
            {hasValidSplit ? 'Unsplit' : 'Split'}
          </button>
          <button type="button" className="mini" onClick={clearActive} title="Clear Active Terminal">
            Clear
          </button>
          <button type="button" className="mini" onClick={() => killTerminal(activeId)} title="Kill Active Terminal">
            Kill
          </button>
        </div>
      </div>
      <div className={`term-mgr__panes${hasValidSplit ? ' term-mgr__panes--split' : ''}`}>
        {sessions.map((s) => {
          const isShown = s.id === activeId || (hasValidSplit && s.id === splitId);
          return (
            <div
              key={s.id}
              className="term-mgr__pane"
              style={{ display: isShown ? 'flex' : 'none', flexDirection: 'column', height: '100%', minWidth: 0, flex: 1 }}
            >
              <TerminalPane shell={s.shell} visible={visible && isShown} clearSignal={s.clearCount} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

let activeTerminalInstance: XTerm | null = null;
const pendingTerminalWrites: string[] = [];

function normalizeTerminalText(data: string): string {
  return data.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
}

export function writeToTerminal(data: string): void {
  if (!data) return;
  const normalized = normalizeTerminalText(data);
  if (activeTerminalInstance) {
    activeTerminalInstance.write(normalized);
    return;
  }
  pendingTerminalWrites.push(normalized);
  if (pendingTerminalWrites.length > 500) pendingTerminalWrites.shift();
}

function TerminalPane({ shell, visible, clearSignal }: { shell: ShellKind; visible: boolean; clearSignal: number }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const modeRef = useRef<'pty' | 'line'>('pty');
  const readyRef = useRef(false);
  const [, setMode] = useState<'pty' | 'line'>('pty');
  const [connState, setConnState] = useState<'connecting' | 'connected' | 'closed'>('connecting');
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (clearSignal > 0) {
      termRef.current?.clear();
    }
  }, [clearSignal]);

  const jumpTerminalMatch = (dir: 1 | -1) => {
    const term = termRef.current;
    const needle = searchText.trim().toLowerCase();
    if (!term || !needle) return;
    const buf = term.buffer.active;
    const hits: Array<{ row: number; col: number }> = [];
    for (let r = 0; r < buf.length; r++) {
      const line = buf.getLine(r)?.translateToString(true);
      if (!line) continue;
      let idx = line.toLowerCase().indexOf(needle);
      while (idx !== -1) {
        hits.push({ row: r, col: idx });
        idx = line.toLowerCase().indexOf(needle, idx + needle.length);
      }
    }
    if (hits.length === 0) return;
    const target = dir > 0 ? hits[0] : hits[hits.length - 1];
    term.scrollToLine(target.row);
    term.select(target.col, target.row, needle.length);
  };

  useEffect(() => {
    if (!visible) return;
    if (termRef.current && readyRef.current) {
      activeTerminalInstance = termRef.current;
      while (pendingTerminalWrites.length > 0) {
        activeTerminalInstance.write(pendingTerminalWrites.shift()!);
      }
    }
    const id = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
        const t = termRef.current;
        const ws = wsRef.current;
        if (t && modeRef.current === 'pty' && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: t.cols, rows: t.rows }));
        }
      } catch {
        /* ignore */
      }
    });
    return () => cancelAnimationFrame(id);
  }, [visible]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    setConnState('connecting');

    const xtermTheme = (isLight: boolean) =>
      isLight
        ? {
            background: '#f8f8f8',
            foreground: '#3b3b3b',
            cursor: '#005fb8',
            selectionBackground: '#add6ff',
            black: '#3b3b3b',
            red: '#b91c1c',
            green: '#1b6e24',
            yellow: '#7a4e00',
            blue: '#005fb8',
            magenta: '#7a2e8a',
            cyan: '#0f766e',
            white: '#f8f8f8',
          }
        : {
            background: '#181818',
            foreground: '#CCCCCC',
            cursor: '#AEAFAD',
            selectionBackground: '#264F78',
            black: '#181818',
            red: '#FF6B6B',
            green: '#89D185',
            yellow: '#E5B800',
            blue: '#6CB6FF',
            magenta: '#C586C0',
            cyan: '#4EC9B0',
            white: '#CCCCCC',
          };

    const currentXtermTheme = () =>
      xtermTheme(document.documentElement.getAttribute('data-theme') === 'light');

    const term = new XTerm({
      fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
      fontSize: 13,
      lineHeight: 1.35,
      cursorBlink: true,
      allowProposedApi: true,
      theme: currentXtermTheme(),
    });
    const themeObserver = new MutationObserver(() => {
      try {
        term.options.theme = currentXtermTheme();
      } catch {
        /* ignore if disposed */
      }
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    (host as unknown as { __xterm?: XTerm }).__xterm = term;
    fitRef.current = fit;
    termRef.current = term;

    const linkProvider = term.registerLinkProvider({
      provideLinks(lineNum, callback) {
        const line = term.buffer.active.getLine(lineNum - 1)?.translateToString(true) || '';
        const re = /https?:\/\/[^\s"'<>()]+/g;
        const links: Array<{ range: { start: { x: number; y: number }; end: { x: number; y: number } }; text: string; activate: () => void }> = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(line)) !== null) {
          const url = m[0];
          links.push({
            range: {
              start: { x: m.index + 1, y: lineNum },
              end: { x: m.index + url.length + 1, y: lineNum },
            },
            text: url,
            activate: () => window.open(url, '_blank', 'noopener,noreferrer'),
          });
        }
        callback(links);
      },
    });

    const ws = new WebSocket(wsUrl(`/term?shell=${encodeURIComponent(shell)}`));
    wsRef.current = ws;

    let lineBuffer = '';
    const sendTextToShell = (text: string) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (modeRef.current === 'pty') {
        ws.send(JSON.stringify({ type: 'input', data: text }));
      } else {
        lineBuffer += text.replace(/\r?\n/g, ' ');
        term.write(text.replace(/\r?\n/g, ' '));
      }
    };

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const mod = ev.ctrlKey || ev.metaKey;
      const key = ev.key.toLowerCase();
      if (mod && key === 'c') {
        if (term.hasSelection()) {
          void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
          term.clearSelection();
          return false;
        }
        if (ev.shiftKey) return false;
        return true;
      }
      if (mod && key === 'v') {
        void navigator.clipboard?.readText().then((clip) => {
          if (clip) sendTextToShell(clip);
        }).catch(() => {});
        return false;
      }
      if (mod && !ev.shiftKey && key === 'f') {
        setSearchOpen((v) => !v);
        requestAnimationFrame(() => searchInputRef.current?.focus());
        return false;
      }
      return true;
    });

    let flushTimer: number | null = null;
    const activateAndFlush = () => {
      if (disposed) return;
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }
      readyRef.current = true;
      activeTerminalInstance = term;
      while (pendingTerminalWrites.length > 0) {
        term.write(pendingTerminalWrites.shift()!);
      }
    };
    const scheduleActivate = (delayMs: number) => {
      if (readyRef.current || disposed) return;
      if (flushTimer !== null) window.clearTimeout(flushTimer);
      flushTimer = window.setTimeout(activateAndFlush, delayMs);
    };
    scheduleActivate(700);

    const safeFit = () => {
      if (disposed || !host.isConnected || host.clientWidth === 0 || host.clientHeight === 0) return;
      try {
        fit.fit();
        if (modeRef.current === 'pty' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        /* host hidden or xterm renderer still initializing */
      }
    };

    const initFitRaf = requestAnimationFrame(safeFit);

    ws.onmessage = (ev) => {
      if (disposed) return;
      const msg = JSON.parse(ev.data);
      switch (msg.type) {
        case 'ready':
          modeRef.current = msg.pty ? 'pty' : 'line';
          setMode(msg.pty ? 'pty' : 'line');
          setConnState('connected');
          term.writeln(`\x1b[90mSpid3r Studio terminal — ${msg.cwd}\x1b[0m`);
          if (!msg.pty) {
            term.writeln('\x1b[33m(line mode: node-pty unavailable)\x1b[0m');
            term.writeln('');
            activateAndFlush();
          } else {
            term.writeln('');
            scheduleActivate(450);
          }
          break;
        case 'stdout':
          term.write(msg.data);
          if (!readyRef.current) scheduleActivate(100);
          break;
        case 'stderr':
          term.write(`\x1b[31m${msg.data}\x1b[0m`);
          break;
        case 'exit':
          if (modeRef.current === 'line') term.write(`\x1b[90m[exit ${msg.code}]\x1b[0m\r\n`);
          else setConnState('closed');
          break;
        case 'prompt':
          term.write(`\x1b[36m${msg.cwd}\x1b[0m> `);
          break;
      }
    };

    ws.onclose = () => {
      if (!disposed) setConnState('closed');
    };

    term.onData((data) => {
      if (ws.readyState !== WebSocket.OPEN) return;

      if (modeRef.current === 'pty') {
        ws.send(JSON.stringify({ type: 'input', data }));
        return;
      }

      if (data === '\r') {
        term.write('\r\n');
        ws.send(JSON.stringify({ type: 'line', data: lineBuffer }));
        lineBuffer = '';
      } else if (data === '\u007f') {
        if (lineBuffer.length > 0) {
          lineBuffer = lineBuffer.slice(0, -1);
          term.write('\b \b');
        }
      } else if (data >= ' ') {
        lineBuffer += data;
        term.write(data);
      }
    });

    const observer = new ResizeObserver(safeFit);
    observer.observe(host);
    window.addEventListener('resize', safeFit);

    return () => {
      disposed = true;
      cancelAnimationFrame(initFitRaf);
      if (flushTimer !== null) window.clearTimeout(flushTimer);
      linkProvider.dispose();
      observer.disconnect();
      themeObserver.disconnect();
      window.removeEventListener('resize', safeFit);
      if (activeTerminalInstance === term) activeTerminalInstance = null;
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
      ws.close();
      requestAnimationFrame(() => {
        try {
          term.dispose();
        } catch {
          /* already disposed */
        }
      });
    };
  }, [shell, reconnectNonce]);

  return (
    <div className="term-pane-wrap">
      {searchOpen && (
        <div className="term-search">
          <input
            ref={searchInputRef}
            className="vsinput term-search__input"
            data-testid="terminal-search-input"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                jumpTerminalMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Escape') {
                setSearchOpen(false);
              }
            }}
            placeholder="Find in terminal…"
            aria-label="Find in terminal"
          />
          <button type="button" className="mini" onClick={() => jumpTerminalMatch(1)}>
            Find
          </button>
          <button type="button" className="iconbtn" onClick={() => setSearchOpen(false)} title="Close Find">
            <Codicon name="close" size={13} />
          </button>
        </div>
      )}
      {connState === 'closed' && (
        <div className="term-banner">
          <span>Terminal process exited or disconnected.</span>
          <button
            type="button"
            className="mini mini--primary"
            data-testid="terminal-reconnect"
            onClick={() => setReconnectNonce((n) => n + 1)}
          >
            Reconnect
          </button>
        </div>
      )}
      <div ref={hostRef} className="terminal" />
    </div>
  );
}

// ------------------------------------------------------------------ bytecode

function Bytecode({ onDisassemble, activePath }: { onDisassemble?: () => void; activePath: string | null }) {
  const { state } = useIde();
  const canDisasm = Boolean(activePath && (/\.(mt|matrix)$/i.test(activePath) || /(^|\/)magic$/i.test(activePath)));

  if (state.disasm.length === 0) {
    return (
      <div className="empty">
        No bytecode yet.
        <br />
        Run or disassemble a Spid3r file to inspect its bytecode.
        {onDisassemble && (
          <div style={{ marginTop: 10 }}>
            <button type="button" className="mini mini--primary" disabled={!canDisasm} onClick={onDisassemble}>
              Disassemble Active File
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="bytecode">
      {state.disasm.map((section, i) => (
        <div key={i}>
          <div className="bytecode__section">
            {section.title} · {section.bytes} bytes
          </div>
          {section.instructions.map((inst, j) => (
            <div key={j} className="bytecode__row">
              <span className="bytecode__offset">{inst.offset}</span>
              <span className="bytecode__op">{inst.text}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ profile

function Profile() {
  const { state } = useIde();

  if (state.profile.rows.length === 0) {
    return (
      <div className="empty">
        No profile data.
        <br />
        Run with profiling enabled to see opcode frequencies.
      </div>
    );
  }

  const max = Math.max(...state.profile.rows.map((r) => r.count), 1);

  return (
    <div className="profile">
      <div className="profile__summary">
        {state.profile.instructions.toLocaleString()} instructions executed across {state.profile.rows.length} opcodes
      </div>
      {state.profile.rows.map((row) => (
        <div key={row.opcode} className="profile__row">
          <span className="profile__count">{row.count}</span>
          <span className="profile__pct">{row.percent.toFixed(1)}%</span>
          <span className="profile__bar-wrap">
            <span className="profile__bar" style={{ width: `${(row.count / max) * 120}px` }} />
            <span className="profile__op">{row.opcode}</span>
          </span>
        </div>
      ))}
    </div>
  );
}
