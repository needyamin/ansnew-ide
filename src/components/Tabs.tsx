import { useIde, type Engine, isDirty } from '../state/ide';
import { IconClose, IconFileCode, IconPanel, IconRun, IconStop, IconBug, IconHammer, IconPackage, IconSparkle } from './icons';

interface Props {
  onActivate: (path: string) => void;
  onClose: (path: string) => void;
  onRun: () => void;
  onStop: () => void;
  onDebug: () => void;
  onBuild: () => void;
  onBundle: () => void;
  onTogglePanel: () => void;
  onToggleChat: () => void;
}

const ENGINES: Array<{ id: Engine; label: string; title: string }> = [
  { id: 'tree', label: 'TREE', title: 'AST interpreter — the differential semantic reference oracle' },
  { id: 'vm', label: 'VM', title: 'Tiered bytecode VM — Tier-0 decoded, optional LLVM ORC v2 JIT' },
  { id: 'native', label: 'NATIVE', title: 'LLVM AOT compiled native executable (cached)' },
];

/**
 * The engine switcher is the identity of this IDE: spid3r ships three run
 * engines that must agree semantically, and flipping between them in one click
 * is something a generic editor cannot offer.
 *
 * JIT is a VM-only modifier, so it appears as a second control that is disabled
 * (with a stated reason) on the other engines.
 */
export function EngineSwitcher() {
  const { state, dispatch } = useIde();
  const vmSelected = state.engine === 'vm';

  return (
    <>
      <div className="engine-switch" role="radiogroup" aria-label="Execution engine">
        {ENGINES.map((e) => (
          <button
            key={e.id}
            role="radio"
            aria-checked={state.engine === e.id}
            className={`engine-switch__btn${state.engine === e.id ? ' engine-switch__btn--active' : ''}`}
            onClick={() => dispatch({ type: 'setEngine', engine: e.id })}
            title={e.title}
          >
            {e.label}
          </button>
        ))}
      </div>

      <div
        className={`jit-switch${vmSelected ? '' : ' jit-switch--disabled'}`}
        title={
          vmSelected
            ? 'Tier-1 LLVM JIT mode. Auto is silently disabled under --prof, --coverage, --sandbox and --no-opt.'
            : 'JIT only applies to the VM engine'
        }
      >
        <span className="jit-switch__label">JIT</span>
        {(['off', 'auto', 'eager'] as const).map((m) => (
          <button
            key={m}
            className={`jit-switch__btn${vmSelected && state.jit === m ? ' jit-switch__btn--active' : ''}`}
            disabled={!vmSelected}
            onClick={() => dispatch({ type: 'setJit', jit: m })}
          >
            {m}
          </button>
        ))}
      </div>
    </>
  );
}

export function Tabs({ onActivate, onClose, onRun, onStop, onDebug, onBuild, onBundle, onTogglePanel, onToggleChat }: Props) {
  const { state } = useIde();
  const chatVisible = state.aiChatVisible;

  return (
    <div className="tabbar">
      <div className="tabbar__tabs">
        {state.tabs.map((tab) => (
          <div
            key={tab.path}
            className={`tab${state.activePath === tab.path ? ' tab--active' : ''}`}
            onClick={() => onActivate(tab.path)}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                onClose(tab.path);
              }
            }}
            title={tab.path}
          >
            <span style={{ color: 'var(--fg-tertiary)', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
              <IconFileCode size={13} />
            </span>
            <span className="tab__name">{tab.name}</span>
            {isDirty(tab) ? (
              <button
                className="tab__close"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.path);
                }}
                title="Close (unsaved)"
              >
                <span className="tab__dot" />
              </button>
            ) : (
              <button
                className="tab__close"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.path);
                }}
                title="Close"
              >
                <IconClose size={11} />
              </button>
            )}
          </div>
        ))}
        <div className="tabbar__spacer" />
      </div>

      <div className="tabbar__tools">
        <div className="runtoolbar">
          <EngineSwitcher />
          {state.running ? (
            <button className="btn btn--danger" onClick={onStop} title="Stop (Shift+F5)">
              <IconStop size={11} /> Stop
            </button>
          ) : (
            <button className="btn btn--primary" onClick={onRun} disabled={!state.activePath} title="Run current file (F5)">
              <IconRun size={10} /> Run
            </button>
          )}
          <button className="btn btn--outline" onClick={onDebug} disabled={!state.activePath} title="Debug (DAP)">
            <IconBug size={12} /> <span className="btn__label">Debug</span>
          </button>
          <button className="btn" onClick={onBuild} disabled={!state.activePath} title="Build native executable (LLVM AOT)">
            <IconHammer size={12} /> <span className="btn__label">Build</span>
          </button>
          <button className="btn" onClick={onBundle} disabled={!state.activePath} title="Bundle to WebAssembly">
            <IconPackage size={12} /> <span className="btn__label">WASM</span>
          </button>
          <button className="iconbtn" onClick={onTogglePanel} title="Toggle panel (Ctrl+J)">
            <IconPanel size={14} />
          </button>
          <button
            className={`iconbtn iconbtn--ai${chatVisible ? ' iconbtn--active' : ''}`}
            onClick={onToggleChat}
            title="Toggle AI chat (Ctrl+Alt+I)"
            aria-pressed={chatVisible}
          >
            <IconSparkle size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
