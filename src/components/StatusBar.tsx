import { shortModelName } from '../lib/ai';
import { useIde } from '../state/ide';
import { Codicon } from './icons';

interface Props {
  cursor: { line: number; column: number; selected: number };
  onRestartLsp: () => void;
  onShowOutput: () => void;
  onOpenPalette: (query?: string) => void;
  onOpenWizard: () => void;
  onOpenToolchain?: () => void;
  onNotify: (msg: string) => void;
}

function languageLabel(path: string | null): string | null {
  if (!path) return null;
  const lower = path.toLowerCase();
  if (lower.endsWith('.mt') || lower.endsWith('.matrix') || lower.endsWith('/magic') || lower === 'magic') return 'Spid3r';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'HTML';
  if (lower.endsWith('.json')) return 'JSON';
  if (lower.endsWith('.md')) return 'Markdown';
  if (lower.endsWith('.css')) return 'CSS';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'JavaScript';
  if (lower.endsWith('.toml') || lower.endsWith('.ini') || lower.endsWith('.env')) return 'Config';
  return 'Plain Text';
}

const MODE_TAG: Record<string, string> = {
  mobile: 'Mobile',
  native: 'Native',
  web: 'Spid3rWeb',
  combined: 'Ecosystem',
  blank: 'Blank',
  workspace: 'Workspace',
};

export function StatusBar({ cursor, onRestartLsp, onShowOutput, onOpenPalette, onOpenWizard, onOpenToolchain, onNotify }: Props) {
  const { state, dispatch } = useIde();

  const allDiagnostics = Object.values(state.diagnostics).flat();
  const errors = allDiagnostics.filter((d) => d.severity === 'error').length;
  const warnings = allDiagnostics.filter((d) => d.severity === 'warning').length;

  const activeTab = state.tabs.find((t) => t.path === state.activePath);
  const eol = activeTab ? (activeTab.content.includes('\r\n') ? 'CRLF' : 'LF') : null;
  const langMode = languageLabel(state.activePath);

  const aiLabel =
    !state.ai.enabled
      ? 'AI: off'
      : state.ai.phase === 'ready'
        ? `AI: ${shortModelName(state.ai.modelId) || 'ready'}`
        : state.ai.phase === 'error'
          ? 'AI: error'
          : state.ai.phase === 'starting'
            ? 'AI: loading…'
            : 'AI: local';

  const coverage = state.coverage.find((c) => c.file !== '(total)') || state.coverage[0];
  const engineLabel = state.engine === 'vm' ? `VM · JIT ${state.jit}` : state.engine.toUpperCase();

  return (
    <div className={`statusbar${state.running ? ' statusbar--running' : ''}`}>
      <button
        className={`status-item status-item--clickable status-item--remote${!state.spid3rAvailable ? ' status-item--remote-err' : ''}`}
        onClick={() => (!state.spid3rAvailable && onOpenToolchain ? onOpenToolchain() : onOpenPalette(''))}
        title={state.spid3rAvailable ? 'Spid3r toolchain — click to open Command Palette' : 'Spid3r toolchain not found — click to install or link'}
      >
        <Codicon name="remote" size={14} />
        <span>
          {!state.spid3rAvailable
            ? 'spid3r missing'
            : state.spid3rVersion
              ? `spid3r v${state.spid3rVersion}`
              : 'spid3r'}
        </span>
      </button>

      <button
        className="status-item status-item--clickable status-item--hide-sm"
        onClick={onOpenWizard}
        title="Active Spid3r Ecosystem mode — click to switch or create project"
      >
        <Codicon name="layers" size={13} />
        <span>{MODE_TAG[state.ecosystem.mode] || state.ecosystem.mode}</span>
      </button>

      <button
        className="status-item status-item--clickable"
        onClick={() => dispatch({ type: 'setPanelTab', tab: 'problems' })}
        title="Problems (Ctrl+Shift+M)"
      >
        <Codicon name="error" size={14} />
        <span>{errors}</span>
        <Codicon name="warning" size={14} />
        <span>{warnings}</span>
      </button>

      {state.running && (
        <span className="status-item" title="Executing active file">
          <Codicon name="sync" size={14} className="codicon-modifier-spin" />
          <span>Running ({state.engine})</span>
        </span>
      )}

      <div className="statusbar__spacer" />

      {coverage && (
        <span className="status-item status-item--hide-sm" title="File-level coverage from the last run">
          <span className="status-cov">
            <span
              className="status-cov__fill"
              style={{
                width: `${coverage.percent}%`,
                background: coverage.percent >= 80 ? 'var(--success)' : coverage.percent >= 50 ? 'var(--warning)' : 'var(--error)',
              }}
            />
          </span>
          {coverage.percent.toFixed(1)}%
        </span>
      )}

      <span className="status-item" title="Cursor position">
        Ln {cursor.line}, Col {cursor.column}
        {cursor.selected > 0 && ` (${cursor.selected} selected)`}
      </span>

      <span className="status-item status-item--hide-md" title="Indentation">
        Spaces: 4
      </span>

      <span className="status-item status-item--hide-md" title="Encoding">
        UTF-8
      </span>

      {eol && (
        <span className="status-item status-item--hide-md" title="End of Line Sequence">
          {eol}
        </span>
      )}

      {langMode && (
        <span className="status-item status-item--hide-sm" title="Language Mode">
          {langMode}
        </span>
      )}

      <button
        className="status-item status-item--clickable status-item--hide-sm"
        onClick={() => onOpenPalette('Engine:')}
        title="Execution engine — click to switch Engine or JIT mode"
      >
        <span>{engineLabel}</span>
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
        <Codicon
          name={state.lspStatus === 'ready' ? 'check' : state.lspStatus === 'connecting' ? 'sync' : 'error'}
          size={14}
          className={state.lspStatus === 'connecting' ? 'codicon-modifier-spin' : ''}
        />
        <span>Spid3r LS</span>
      </button>

      <button
        className="status-item status-item--clickable status-item--truncate"
        onClick={() => dispatch({ type: 'setAiChatVisible', visible: !state.aiChatVisible })}
        title="Local AI assistant — click to toggle the chat sidebar (Ctrl+Alt+I)"
      >
        <Codicon name="sparkle" size={14} />
        <span
          className="status-item__text"
          style={state.ai.phase === 'error' && state.ai.enabled ? { color: 'var(--warning)' } : undefined}
        >
          {aiLabel}
        </span>
      </button>

      <button
        className="status-item status-item--clickable"
        onClick={() => onNotify('No new notifications')}
        title="Notifications"
        aria-label="Notifications"
      >
        <Codicon name="bell" size={14} />
      </button>
    </div>
  );
}
