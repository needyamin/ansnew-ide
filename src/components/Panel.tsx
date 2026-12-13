import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useIde, type PanelTab } from '../state/ide';
import { api, wsUrl, type Diagnostic } from '../lib/api';
import { Codicon } from './icons';

interface Props {
  onOpenFile: (path: string, name: string) => void;
  onClose: () => void;
  onDiagnose: (diagnostic: Diagnostic & { path: string }) => void;
}

function clampPanelHeight(wanted: number): number {
  const max = Math.max(120, window.innerHeight - 220);
  return Math.max(100, Math.min(max, wanted));
}

export function Panel({ onOpenFile, onClose, onDiagnose }: Props) {
  const { state, dispatch } = useIde();
  const [height, setHeight] = useState(() => clampPanelHeight(232));
  const [maximized, setMaximized] = useState(false);
  const preMaxHeightRef = useRef(232);
  const draggingRef = useRef(false);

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
    { id: 'preview', label: 'Preview' },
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
            onDiagnose={onDiagnose}
            onSelect={(d) => {
              onOpenFile(d.path, d.path.split('/').pop() || d.path);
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
        {state.panelTab === 'preview' && <PreviewPane />}
        {state.panelTab === 'bytecode' && <Bytecode />}
        {state.panelTab === 'profile' && <Profile />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ problems

function Problems({
  diagnostics,
  onSelect,
  onDiagnose,
}: {
  diagnostics: Array<Diagnostic & { path: string }>;
  onSelect: (d: Diagnostic & { path: string }) => void;
  onDiagnose: (d: Diagnostic & { path: string }) => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState('');

  const q = filter.trim().toLowerCase();
  const visible = q
    ? diagnostics.filter(
        (d) =>
          d.path.toLowerCase().includes(q) ||
          d.message.toLowerCase().includes(q) ||
          String(d.code || '').toLowerCase().includes(q)
      )
    : diagnostics;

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

// ------------------------------------------------------------------ preview

function PreviewPane() {
  const { state, dispatch } = useIde();
  const [nonce, setNonce] = useState(0);
  const [starting, setStarting] = useState(false);
  const eco = state.ecosystem;
  const activeUrl = eco.previewUrl;
  const externalUrl = eco.webServerUrl || eco.mobilePreviewUrl || eco.previewUrl;

  const startTarget = async (target: 'web' | 'mobile-preview') => {
    setStarting(true);
    try {
      const res = await api.ecosystemServer({ target, action: 'start' });
      const extUrl = res.url || null;
      const iframeUrl = extUrl ? `/eco-preview/${target}/` : null;
      dispatch({
        type: 'setEcosystem',
        patch:
          target === 'web'
            ? { webServerUrl: extUrl, previewUrl: iframeUrl, previewDevice: 'desktop' }
            : { mobilePreviewUrl: extUrl, previewUrl: iframeUrl, previewDevice: eco.mode === 'mobile' ? 'mobile' : 'desktop' },
      });
      setNonce((n) => n + 1);
    } catch (err) {
      dispatch({ type: 'appendOutput', lines: [{ kind: 'error', text: (err as Error).message }] });
      dispatch({ type: 'setPanelTab', tab: 'output' });
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="preview">
      <div className="preview__bar">
        <div className="preview__url">
          <Codicon name="globe" size={13} />
          <span>{externalUrl || 'No live server running'}</span>
        </div>
        <div className="preview__controls">
          <button
            type="button"
            className={`mini${eco.previewDevice === 'desktop' ? ' mini--active' : ''}`}
            onClick={() => dispatch({ type: 'setEcosystem', patch: { previewDevice: 'desktop' } })}
            title="Desktop viewport"
          >
            Desktop
          </button>
          <button
            type="button"
            className={`mini${eco.previewDevice === 'tablet' ? ' mini--active' : ''}`}
            onClick={() => dispatch({ type: 'setEcosystem', patch: { previewDevice: 'tablet' } })}
            title="Tablet viewport"
          >
            Tablet
          </button>
          <button
            type="button"
            className={`mini${eco.previewDevice === 'mobile' ? ' mini--active' : ''}`}
            onClick={() => dispatch({ type: 'setEcosystem', patch: { previewDevice: 'mobile' } })}
            title="Mobile phone viewport"
          >
            Mobile
          </button>
          {activeUrl && (
            <>
              <button type="button" className="iconbtn" onClick={() => setNonce((n) => n + 1)} title="Reload preview">
                <Codicon name="refresh" size={14} />
              </button>
              <a
                className="iconbtn"
                href={externalUrl || activeUrl}
                target="_blank"
                rel="noreferrer"
                title="Open in External Browser"
              >
                <Codicon name="link-external" size={14} />
              </a>
            </>
          )}
        </div>
      </div>

      {!activeUrl ? (
        <div className="empty preview__empty">
          <p>Start a Spid3rWeb server or AppStudio preview to see your live app inside the IDE.</p>
          <div className="preview__launchers">
            {(eco.mode === 'web' || eco.mode === 'combined') && (
              <button
                type="button"
                className="vsbutton"
                disabled={starting}
                onClick={() => void startTarget('web')}
              >
                <Codicon name="globe" size={14} />
                <span>{starting ? 'Starting Server…' : 'Start Website Server'}</span>
              </button>
            )}
            {(eco.mode === 'mobile' || eco.mode === 'native' || eco.mode === 'combined') && (
              <button
                type="button"
                className="vsbutton vsbutton--secondary"
                disabled={starting}
                onClick={() => void startTarget('mobile-preview')}
              >
                <Codicon name="device-mobile" size={14} />
                <span>{starting ? 'Building Preview…' : 'Start Mobile / PWA Preview'}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="preview__stage">
          <div className={`preview__frame-wrap preview__frame-wrap--${eco.previewDevice}`}>
            <iframe
              key={`${activeUrl}-${nonce}`}
              src={activeUrl}
              className="preview__iframe"
              title="Ecosystem Live Preview"
            />
          </div>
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
  const [copied, setCopied] = useState(false);

  const q = filter.trim().toLowerCase();
  const visible = q ? state.output.filter((l) => l.text.toLowerCase().includes(q)) : state.output;

  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [state.output, filter]);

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
        <input
          className="vsinput panel__filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter output lines…"
          aria-label="Filter output"
        />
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

  const addTerminal = () => {
    const id = nextIdRef.current++;
    const shellLabel =
      selectedShell === 'powershell' ? 'PowerShell' : selectedShell === 'cmd' ? 'CMD' : selectedShell === 'bash' ? 'Git Bash' : 'Terminal';
    setSessions((prev) => [...prev, { id, title: `${shellLabel} ${id}`, shell: selectedShell, clearCount: 0 }]);
    setActiveId(id);
  };

  const killTerminal = (id: number) => {
    setSessions((prev) => {
      if (prev.length <= 1) {
        const nextId = nextIdRef.current++;
        setActiveId(nextId);
        return [{ id: nextId, title: `Terminal ${nextId}`, shell: selectedShell, clearCount: 0 }];
      }
      const next = prev.filter((s) => s.id !== id);
      if (activeId === id) setActiveId(next[next.length - 1].id);
      return next;
    });
  };

  const clearActive = () => {
    setSessions((prev) => prev.map((s) => (s.id === activeId ? { ...s, clearCount: s.clearCount + 1 } : s)));
  };

  return (
    <div className="term-mgr" data-testid="terminal-manager">
      <div className="term-mgr__bar">
        <div className="term-mgr__tabs">
          {sessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`term-mgr__tab${s.id === activeId ? ' is-active' : ''}`}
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
          <button type="button" className="mini" onClick={clearActive} title="Clear Active Terminal">
            Clear
          </button>
          <button type="button" className="mini" onClick={() => killTerminal(activeId)} title="Kill Active Terminal">
            Kill
          </button>
        </div>
      </div>
      <div className="term-mgr__panes">
        {sessions.map((s) => (
          <div key={s.id} style={{ display: s.id === activeId ? 'block' : 'none', height: '100%' }}>
            <TerminalPane shell={s.shell} visible={visible && s.id === activeId} clearSignal={s.clearCount} />
          </div>
        ))}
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

  useEffect(() => {
    if (clearSignal > 0) {
      termRef.current?.clear();
    }
  }, [clearSignal]);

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

    const term = new XTerm({
      fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
      fontSize: 13,
      lineHeight: 1.35,
      cursorBlink: true,
      allowProposedApi: true,
      theme: {
        background: '#181818',
        foreground: '#CCCCCC',
        cursor: '#AEAFAD',
        selectionBackground: '#264F78',
        black: '#181818',
        red: '#F14C4C',
        green: '#89D185',
        yellow: '#CCA700',
        blue: '#3794FF',
        magenta: '#C586C0',
        cyan: '#4EC9B0',
        white: '#CCCCCC',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    (host as unknown as { __xterm?: XTerm }).__xterm = term;
    fitRef.current = fit;
    termRef.current = term;

    const ws = new WebSocket(wsUrl(`/term?shell=${encodeURIComponent(shell)}`));
    wsRef.current = ws;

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
    // Safety fallback in case line-mode or a silent shell emits no initial stdout burst.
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
          break;
        case 'prompt':
          term.write(`\x1b[36m${msg.cwd}\x1b[0m> `);
          break;
      }
    };

    let lineBuffer = '';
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
      observer.disconnect();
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
  }, [shell]);

  return <div ref={hostRef} className="terminal" />;
}

// ------------------------------------------------------------------ bytecode

function Bytecode() {
  const { state } = useIde();

  if (state.disasm.length === 0) {
    return (
      <div className="empty">
        No bytecode yet.
        <br />
        Run a file to compile and disassemble it.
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
