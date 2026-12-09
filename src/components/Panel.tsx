import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useIde, type PanelTab } from '../state/ide';
import { wsUrl, type Diagnostic } from '../lib/api';
import { AiClient, type Proposal } from '../lib/ai';
import { AIPane } from './AIPane';
import { IconError, IconInfo, IconWarning, IconClose, IconMaximize, IconRestore } from './icons';

interface Props {
  onOpenFile: (path: string, name: string) => void;
  onClose: () => void;
  /** Shared AI client owned by App (may be null before connect). */
  ai: AiClient | null;
  /** Reads the editor selection for the AI chat's explain action. */
  onGetSelection: () => string | null;
  /** Inserts AI-suggested code at the active cursor. */
  onInsertCode: (text: string) => void;
  /** Active buffer + selection range for generate/refactor. */
  onGetTarget: () => { path: string; text: string; start: number; end: number; cursor: number; selectionText: string } | null;
  /** Applies an approved AI proposal to the editor buffer. */
  onApplyProposal: (proposal: Proposal) => boolean;
  /** Writes an approved new file (chat "Create <name>") and opens it. */
  onCreateFile: (path: string, content: string) => Promise<boolean>;
  /** Updates an existing file after user permission. */
  onUpdateFile: (path: string, content: string, proposal?: Proposal) => Promise<boolean>;
  /** Executes a validated Spid3r CLI command after user permission. */
  onRunCommand: (req: {
    action: string;
    file?: string;
    engine?: string;
    jit?: string;
    displayCommand: string;
  }) => Promise<{ ok: boolean; code: number; stdout: string; stderr: string; durationMs?: number; error?: string }>;
  /** Queues a diagnosis request for the AI pane. */
  onDiagnose: (diagnostic: Diagnostic & { path: string }) => void;
  /** Opens the first-run model manager (Phase 8). */
  onOpenSetup: () => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

function clampPanelHeight(wanted: number): number {
  const max = Math.max(120, window.innerHeight - 220);
  return Math.max(100, Math.min(max, wanted));
}

export function Panel({
  onOpenFile,
  onClose,
  ai,
  onGetSelection,
  onInsertCode,
  onGetTarget,
  onApplyProposal,
  onCreateFile,
  onUpdateFile,
  onRunCommand,
  onDiagnose,
  onOpenSetup,
  onToast,
}: Props) {
  const { state, dispatch } = useIde();
  const [height, setHeight] = useState(() => clampPanelHeight(232));
  const [maximized, setMaximized] = useState(false);
  const preMaxHeightRef = useRef(232);
  const aiSizedRef = useRef(false);
  const draggingRef = useRef(false);

  const allDiagnostics = Object.entries(state.diagnostics).flatMap(([path, list]) =>
    list.map((d) => ({ ...d, path }))
  );
  const errorCount = allDiagnostics.filter((d) => d.severity === 'error').length;
  const warnCount = allDiagnostics.filter((d) => d.severity === 'warning').length;

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      const next = window.innerHeight - e.clientY - 24;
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
    // The AI pane asks for room when it has a diff to show. Without this the
    // approval card opens below the fold of a 232 px panel and reads as empty.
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

  // Give AI Chat enough vertical room on first open so messages aren't cramped.
  useEffect(() => {
    if (state.panelTab === 'ai' && state.panelVisible && !aiSizedRef.current) {
      aiSizedRef.current = true;
      if (window.innerHeight >= 680) {
        setHeight((h) => (h < 300 ? clampPanelHeight(320) : h));
      }
    }
  }, [state.panelTab, state.panelVisible]);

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

  // The panel is hidden with CSS rather than unmounted: unmounting the terminal
  // would close its socket, and the bridge would kill the shell along with any
  // `cd`, environment or running `spid3r repl`.
  const hidden = !state.panelVisible;

  const tabs: Array<{ id: PanelTab; label: string; count?: number; countClass?: string }> = [
    { id: 'problems', label: 'Problems', count: allDiagnostics.length, countClass: errorCount > 0 ? 'panel__count--error' : '' },
    { id: 'output', label: 'Output' },
    { id: 'terminal', label: 'Terminal' },
    { id: 'bytecode', label: 'Bytecode' },
    { id: 'profile', label: 'Profile' },
    { id: 'ai', label: 'AI Chat' },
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
              {t.count !== undefined && t.count > 0 && (
                <span className={`panel__count ${t.countClass || ''}`}>{t.count}</span>
              )}
            </button>
          ))}
        </div>
        <div className="panel__actions">
          <button
            className="iconbtn"
            onClick={toggleMaximize}
            title={maximized ? 'Restore panel size' : 'Maximize panel'}
          >
            {maximized ? <IconRestore size={12} /> : <IconMaximize size={12} />}
          </button>
          <button className="iconbtn" onClick={onClose} title="Close panel">
            <IconClose size={12} />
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
        {/* Kept mounted for its whole lifetime so switching tabs or running code preserves chat history & streams. */}
        <div style={{ display: state.panelTab === 'ai' ? 'block' : 'none', height: '100%' }}>
          <AIPane
            ai={ai}
            onGetSelection={onGetSelection}
            onInsertCode={onInsertCode}
            onGetTarget={onGetTarget}
            onApplyProposal={onApplyProposal}
            onCreateFile={onCreateFile}
            onUpdateFile={onUpdateFile}
            onRunCommand={onRunCommand}
            onOpenSetup={onOpenSetup}
            onToast={onToast}
          />
        </div>
        {/* Kept mounted for its whole lifetime; only its visibility changes. */}
        <div style={{ display: state.panelTab === 'terminal' ? 'block' : 'none', height: '100%' }}>
          <TerminalPane />
        </div>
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
  if (diagnostics.length === 0) {
    return <div className="empty">No problems detected in the workspace.</div>;
  }

  const byFile = new Map<string, Array<Diagnostic & { path: string }>>();
  for (const d of diagnostics) {
    const list = byFile.get(d.path) || [];
    list.push(d);
    byFile.set(d.path, list);
  }

  return (
    <div className="problems">
      {[...byFile.entries()].map(([path, list]) => (
        <div key={path}>
          <div className="problems__group">{path}</div>
          {list.map((d, i) => (
            <div key={`${path}-${i}`} className="problem" onClick={() => onSelect(d)}>
              <span
                className="problem__icon"
                style={{ color: d.severity === 'error' ? 'var(--error)' : 'var(--warning)' }}
              >
                {d.severity === 'error' ? <IconError size={13} /> : <IconWarning size={13} />}
              </span>
              <span className="problem__msg">
                {d.message}
                {d.help && <span style={{ color: 'var(--fg-tertiary)' }}> — {d.help}</span>}
              </span>
              <span
                className="problem__src"
                style={{ color: 'var(--fg-tertiary)', fontSize: 10, letterSpacing: '.04em' }}
                title={
                  d.source === 'check'
                    ? 'Reported by the compiler check pass (file on disk)'
                    : 'Reported by the language server (live buffer)'
                }
              >
                {d.source === 'check' ? 'CHECK' : 'LSP'}
              </span>
              <span className="problem__code">{d.code}</span>
              <span className="problem__loc">
                {d.line}:{d.col}
              </span>
              <button
                className="problem__ai"
                title="Explain this diagnostic with the local AI"
                onClick={(e) => {
                  // Revealing the location is the row's job; this button is a
                  // second action and must not also navigate.
                  e.stopPropagation();
                  onDiagnose(d);
                }}
              >
                AI
              </button>
            </div>
          ))}
        </div>
      ))}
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
  // The server tells us which mode it is in after the socket opens, which is
  // after the input handler is registered. A ref avoids the stale closure that
  // a `useState` value would create inside the long-lived onData callback.
  const modeRef = useRef<'pty' | 'line'>('pty');
  const [mode, setMode] = useState<'pty' | 'line'>('pty');

  useEffect(() => {
    if (!hostRef.current) return;

    const css = getComputedStyle(document.documentElement);
    const v = (n: string, f: string) => css.getPropertyValue(n).trim() || f;

    const term = new XTerm({
      fontFamily: "'Cascadia Code', 'Cascadia Mono', Consolas, monospace",
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      allowProposedApi: true,
      theme: {
        background: v('--bg-app', '#0b0e14'),
        foreground: v('--fg-primary', '#e4e9f2'),
        cursor: v('--accent', '#4c8dff'),
        selectionBackground: v('--editor-selection', '#1d3355'),
        black: '#0b0e14',
        red: v('--error', '#f05252'),
        green: v('--success', '#2ea043'),
        yellow: v('--warning', '#e3a008'),
        blue: v('--accent', '#4c8dff'),
        magenta: '#b392f0',
        cyan: v('--syn-operator', '#56d4dd'),
        white: '#e4e9f2',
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

    // One handler for both modes; it dispatches on the live mode ref.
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
        // Line-mode fallback has no PTY to size — each command is a separate
        // `cmd /c` on pipes, so a resize frame would be dropped by the bridge.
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
