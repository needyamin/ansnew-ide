import { shortModelName } from '../lib/ai';
import { useIde } from '../state/ide';
import { Codicon } from './icons';

interface Props {
  cursor: { line: number; column: number; selected: number };
  gitBranch?: string | null;
  gitChanges?: number;
  tabSize: number;
  insertSpaces: boolean;
  languageOverride?: string | null;
  onOpenGit: () => void;
  onToggleEol: (nextEol: 'LF' | 'CRLF') => void;
  onRestartLsp: () => void;
  onShowOutput: () => void;
  onOpenPalette: (query?: string) => void;
  onOpenWizard: () => void;
  onOpenToolchain?: () => void;
  notificationCount?: number;
  onToggleNotifications?: () => void;
}

const LANGUAGE_LABELS: Record<string, string> = {
  spid3r: 'Spid3r',
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  html: 'HTML',
  json: 'JSON',
  markdown: 'Markdown',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  yaml: 'YAML',
  xml: 'XML',
  sql: 'SQL',
  python: 'Python',
  rust: 'Rust',
  go: 'Go',
  c: 'C',
  cpp: 'C++',
  shell: 'Shell',
  powershell: 'PowerShell',
  ini: 'Config',
  plaintext: 'Plain Text',
};

export function languageLabel(path: string | null, override?: string | null): string | null {
  if (!path) return null;
  if (override && LANGUAGE_LABELS[override]) return LANGUAGE_LABELS[override];
  if (override) return override;
  const lower = path.toLowerCase();
  const base = lower.split('/').pop() || lower;
  if (lower.endsWith('.mt') || lower.endsWith('.matrix') || base === 'magic') return 'Spid3r';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'TypeScript';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs') || lower.endsWith('.jsx')) return 'JavaScript';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'HTML';
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return 'JSON';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'Markdown';
  if (lower.endsWith('.css')) return 'CSS';
  if (lower.endsWith('.scss')) return 'SCSS';
  if (lower.endsWith('.less')) return 'Less';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'YAML';
  if (lower.endsWith('.xml')) return 'XML';
  if (/\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i.test(lower)) return 'Image';
  if (/\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|weba)$/i.test(lower)) return 'Audio';
  if (/\.(mp4|m4v|webm|ogv|mov|mkv)$/i.test(lower)) return 'Video';
  if (lower.endsWith('.pdf')) return 'PDF';
  if (lower.endsWith('.wasm')) return 'WebAssembly';
  if (lower.endsWith('.sql')) return 'SQL';
  if (lower.endsWith('.py')) return 'Python';
  if (lower.endsWith('.rs')) return 'Rust';
  if (lower.endsWith('.go')) return 'Go';
  if (lower.endsWith('.c') || lower.endsWith('.h')) return 'C';
  if (lower.endsWith('.cpp') || lower.endsWith('.cc') || lower.endsWith('.cxx') || lower.endsWith('.hpp')) return 'C++';
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'Shell';
  if (lower.endsWith('.ps1')) return 'PowerShell';
  if (lower.endsWith('.toml') || lower.endsWith('.ini') || base === '.env' || base.startsWith('.env.')) return 'Config';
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

export function StatusBar({
  cursor,
  gitBranch,
  gitChanges = 0,
  tabSize,
  insertSpaces,
  languageOverride,
  onOpenGit,
  onToggleEol,
  onRestartLsp,
  onShowOutput,
  onOpenPalette,
  onOpenWizard,
  onOpenToolchain,
  notificationCount = 0,
  onToggleNotifications,
}: Props) {
  const { state, dispatch } = useIde();

  const allDiagnostics = Object.values(state.diagnostics).flat();
  const errors = allDiagnostics.filter((d) => d.severity === 'error').length;
  const warnings = allDiagnostics.filter((d) => d.severity === 'warning').length;

  const activeTab = state.tabs.find((t) => t.path === state.activePath);
  const eol: 'LF' | 'CRLF' | null = activeTab ? (activeTab.content.includes('\r\n') ? 'CRLF' : 'LF') : null;
  const langMode = languageLabel(state.activePath, languageOverride);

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
        type="button"
        className={`status-item status-item--clickable status-item--remote${!state.spid3rAvailable ? ' status-item--remote-err' : ''}`}
        onClick={() => (onOpenToolchain ? onOpenToolchain() : onOpenPalette(''))}
        title={state.spid3rAvailable ? 'Spid3r toolchain — click to manage or link compiler' : 'Spid3r toolchain not found — click to install or link'}
      >
        <Codicon name="tools" size={14} />
        <span>
          {!state.spid3rAvailable
            ? 'spid3r missing'
            : state.spid3rVersion
              ? `spid3r v${state.spid3rVersion}`
              : 'spid3r'}
        </span>
      </button>

      {gitBranch && (
        <button
          type="button"
          className="status-item status-item--clickable"
          data-testid="statusbar-git"
          onClick={onOpenGit}
          title={`Git branch ${gitBranch}${gitChanges > 0 ? ` (${gitChanges} changed)` : ''} — click to open Source Control (Ctrl+Shift+G)`}
        >
          <Codicon name="source-control" size={13} />
          <span>
            {gitBranch}
            {gitChanges > 0 ? ` (${gitChanges})` : ''}
          </span>
        </button>
      )}

      <button
        type="button"
        className="status-item status-item--clickable status-item--hide-sm"
        onClick={onOpenWizard}
        title="Active Spid3r Ecosystem mode — click to switch or create project"
      >
        <Codicon name="layers" size={13} />
        <span>{MODE_TAG[state.ecosystem.mode] || state.ecosystem.mode}</span>
      </button>

      <button
        type="button"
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

      {activeTab && (
        <>
          <button
            type="button"
            className="status-item status-item--clickable"
            data-testid="statusbar-cursor"
            onClick={() => onOpenPalette(':')}
            title="Go to Line/Column (Ctrl+G or :line)"
          >
            Ln {cursor.line}, Col {cursor.column}
            {cursor.selected > 0 && ` (${cursor.selected} selected)`}
          </button>

          <button
            type="button"
            className="status-item status-item--clickable status-item--hide-md"
            data-testid="statusbar-indent"
            onClick={() => onOpenPalette('Indent:')}
            title="Select Indentation"
          >
            {insertSpaces ? `Spaces: ${tabSize}` : `Tab Size: ${tabSize}`}
          </button>

          <button
            type="button"
            className="status-item status-item--clickable status-item--hide-md"
            data-testid="statusbar-encoding"
            onClick={() => onOpenPalette('Encoding:')}
            title="Select File Encoding"
          >
            UTF-8
          </button>
        </>
      )}

      {eol && (
        <button
          type="button"
          className="status-item status-item--clickable status-item--hide-md"
          data-testid="statusbar-eol"
          onClick={() => onToggleEol(eol === 'LF' ? 'CRLF' : 'LF')}
          title={`End of Line Sequence (${eol}) — click to convert to ${eol === 'LF' ? 'CRLF' : 'LF'}`}
        >
          {eol}
        </button>
      )}

      {langMode && (
        <button
          type="button"
          className="status-item status-item--clickable status-item--hide-sm"
          data-testid="statusbar-language"
          onClick={() => onOpenPalette('Language:')}
          title="Select Language Mode"
        >
          {langMode}
        </button>
      )}

      <button
        type="button"
        className="status-item status-item--clickable status-item--hide-sm"
        onClick={() => onOpenPalette('Engine:')}
        title="Execution engine — click to switch Engine or JIT mode"
      >
        <span>{engineLabel}</span>
      </button>

      <button
        type="button"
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
        type="button"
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
        type="button"
        className="status-item status-item--clickable"
        onClick={onToggleNotifications}
        title="Notifications"
        aria-label="Notifications"
        data-testid="statusbar-notifications"
      >
        <Codicon name={notificationCount > 0 ? 'bell-dot' : 'bell'} size={14} />
        {notificationCount > 0 && <span>{notificationCount}</span>}
      </button>
    </div>
  );
}
