import { useIde } from '../state/ide';

interface Props {
  cursor: { line: number; column: number; selected: number };
  onRestartLsp: () => void;
  onShowOutput: () => void;
  onOpenPalette: () => void;
}

export function StatusBar({ cursor, onRestartLsp, onShowOutput, onOpenPalette }: Props) {
  const { state, dispatch } = useIde();

  const allDiagnostics = Object.values(state.diagnostics).flat();
  const errors = allDiagnostics.filter((d) => d.severity === 'error').length;
  const warnings = allDiagnostics.filter((d) => d.severity === 'warning').length;

  const lspLabel =
    state.lspStatus === 'ready'
      ? 'Language Server'
      : state.lspStatus === 'connecting'
        ? 'Starting…'
        : state.lspStatus === 'error'
          ? 'Language Server: error'
          : 'Language Server: stopped';

  // plan §11: AI status states — Not Installed / Downloading / Loading / Ready /
  // Generating / Error. The chip mirrors the runtime phase; click opens chat.
  const aiLabel =
    !state.ai.enabled
      ? 'AI: off'
      : state.ai.phase === 'ready'
        ? // `custom:<slug>` is an internal id; the chip shows the name a user
          // recognises, the same way the picker does.
          `AI: ${(state.ai.modelId ?? 'ready').replace(/^custom:/, '')}`
        : state.ai.phase === 'error'
          ? 'AI: error'
          : state.ai.phase === 'starting'
            ? 'AI: loading…'
            : 'AI: local';

  const coverage = state.coverage.find((c) => c.file !== '(total)') || state.coverage[0];

  return (
    <div className="statusbar">
      <button className="status-item status-item--clickable" onClick={onOpenPalette} title="Command palette">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
          <path d="M3 4h10M3 8h10M3 12h6" strokeLinecap="round" />
        </svg>
      </button>

      <span className="status-item" title="Cursor position">
        Ln {cursor.line}, Col {cursor.column}
        {cursor.selected > 0 && ` (${cursor.selected} selected)`}
      </span>

      <span className="status-item status-item--hide-md" title="Indentation">
        Spaces: 4
      </span>
      <span className="status-item status-item--hide-md" title="Encoding and line endings">
        UTF-8 · CRLF
      </span>

      <div className="statusbar__spacer" />

      {coverage && (
        <span className="status-item status-item--hide-sm" title="File-level coverage from the last run">
          <span
            style={{
              width: 34,
              height: 6,
              borderRadius: 3,
              background: 'var(--bg-active)',
              overflow: 'hidden',
              display: 'inline-block',
            }}
          >
            <span
              style={{
                display: 'block',
                height: '100%',
                width: `${coverage.percent}%`,
                background: coverage.percent >= 80 ? 'var(--success)' : coverage.percent >= 50 ? 'var(--warning)' : 'var(--error)',
              }}
            />
          </span>
          {coverage.percent.toFixed(1)}%
        </span>
      )}

      <button
        className="status-item status-item--clickable"
        onClick={() => dispatch({ type: 'setPanelTab', tab: 'problems' })}
        title="Show problems"
      >
        {errors > 0 && (
          <span style={{ color: 'var(--error)' }}>
            ✕ {errors}
          </span>
        )}
        {warnings > 0 && <span style={{ color: 'var(--warning)' }}>△ {warnings}</span>}
        {errors === 0 && warnings === 0 && <span style={{ color: 'var(--fg-tertiary)' }}>✓ 0</span>}
      </button>

      <button
        className="status-item status-item--clickable status-item--hide-sm"
        onClick={state.lspStatus === 'ready' ? onShowOutput : onRestartLsp}
        title={
          state.lspStatus === 'ready'
            ? 'Language server is running — click to view its log'
            : 'Language server is not running — click to restart'
        }
      >
        <span className={`status-dot status-dot--${state.lspStatus}`} />
        {lspLabel}
      </button>

      <button
        className="status-item status-item--clickable status-item--truncate"
        onClick={() => dispatch({ type: 'setAiChatVisible', visible: !state.aiChatVisible })}
        title="Local AI assistant — click to toggle the chat sidebar (Ctrl+Alt+I)"
      >
        <span
          className="status-dot"
          style={{
            background: !state.ai.enabled
              ? 'var(--fg-tertiary)'
              : state.ai.phase === 'ready'
                ? 'var(--success)'
                : state.ai.phase === 'error'
                  ? 'var(--error)'
                  : 'var(--warning)',
          }}
        />
        <span className="status-item__text">{aiLabel}</span>
      </button>

      <button
        className="status-item status-item--clickable status-item--hide-sm"
        onClick={() => dispatch({ type: 'setPanelTab', tab: 'bytecode' })}
        title="Execution engine — click to view bytecode"
      >
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <path d="M2 8h3l2-5 2 10 2-5h3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {state.engine}
      </button>

      <span className="status-item status-item--hide-sm" title={state.spid3rAvailable ? 'Spid3r toolchain' : 'Toolchain not found'}>
        <span
          className="status-dot"
          style={{ background: state.spid3rAvailable ? 'var(--success)' : 'var(--error)' }}
        />
        {/* available but versionless is a real state (slow --version); saying
            "missing" next to a green dot is contradictory. */}
        {!state.spid3rAvailable
          ? 'spid3r missing'
          : state.spid3rVersion
            ? `spid3r v${state.spid3rVersion}`
            : 'spid3r (version unknown)'}
      </span>
    </div>
  );
}
