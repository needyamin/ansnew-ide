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
        <div style={{ display: state.panelTab === 'terminal' ? 'block' : 'none', height: '100%' }}>
          <TerminalPane />
        </div>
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

  if (diagnostics.length === 0) {
    return <div className="empty">No problems have been detected in the workspace.</div>;
  }

  const byFile = new Map<string, Array<Diagnostic & { path: string }>>();
  for (const d of diagnostics) {
    const list = byFile.get(d.path) || [];
    list.push(d);
    byFile.set(d.path, list);
  }

  return (
    <div className="problems">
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

  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [state.output]);

  return (
    <div ref={ref} style={{ height: '100%', overflow: 'auto' }}>
      <div className="output">
        {state.output.length === 0 && <span className="output__meta">No output yet. Run a file to see results.</span>}
        {state.output.map((line, i) => (
          <div key={i} className={`output__line--${line.kind}`}>
            {line.kind === 'command' ? '$ ' : ''}
            {line.text}
          </div>
        ))}
      </div>
      {state.output.length > 0 && (
        <div style={{ padding: '0 12px 10px' }}>
          <button className="btn" onClick={() => dispatch({ type: 'clearOutput' })}>
            Clear
          </button>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ terminal

function TerminalPane() {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const modeRef = useRef<'pty' | 'line'>('pty');
  const [, setMode] = useState<'pty' | 'line'>('pty');

  useEffect(() => {
    if (!hostRef.current) return;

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
    term.open(hostRef.current);
    fit.fit();
    termRef.current = term;

    const ws = new WebSocket(wsUrl('/term'));
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      switch (msg.type) {
        case 'ready':
          modeRef.current = msg.pty ? 'pty' : 'line';
          setMode(msg.pty ? 'pty' : 'line');
          term.writeln(`\x1b[90mSpid3r Studio terminal — ${msg.cwd}\x1b[0m`);
          if (!msg.pty) term.writeln('\x1b[33m(line mode: node-pty unavailable)\x1b[0m');
          term.writeln('');
          break;
        case 'stdout':
          term.write(msg.data);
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

    const onResize = () => {
      try {
        fit.fit();
        if (modeRef.current === 'pty' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        /* host hidden */
      }
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(hostRef.current);
    window.addEventListener('resize', onResize);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', onResize);
      ws.close();
      term.dispose();
    };
  }, []);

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
