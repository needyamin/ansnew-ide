import { useEffect, useRef, useState } from 'react';
import { useIde, isDirty } from '../state/ide';
import { Codicon } from './icons';

interface Props {
  onActivate: (path: string) => void;
  onClose: (path: string) => void;
  onRun: () => void;
  onStop: () => void;
  onDebug: () => void;
  onProfile: () => void;
  onCoverage: () => void;
  onCompare: () => void;
  onBuild: () => void;
  onBundle: () => void;
  onBytecode: () => void;
  onFormat: () => void;
  onCloseActive: () => void;
  onOpenPreview: () => void;
  onOpenWizard: () => void;
  onSplitEditor: () => void;
}

function fileIconColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.mt') || lower.endsWith('.matrix') || lower === 'magic') return '#519ABA';
  if (lower.endsWith('.html')) return '#E37933';
  if (lower.endsWith('.json')) return '#CBCB41';
  if (lower.endsWith('.md')) return '#519ABA';
  if (lower.endsWith('.css')) return '#42A5F5';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return '#F1E05A';
  return 'var(--fg-secondary)';
}

export function Tabs({
  onActivate,
  onClose,
  onRun,
  onStop,
  onDebug,
  onProfile,
  onCoverage,
  onCompare,
  onBuild,
  onBundle,
  onBytecode,
  onFormat,
  onCloseActive,
  onOpenPreview,
  onOpenWizard,
  onSplitEditor,
}: Props) {
  const { state } = useIde();
  const [openMenu, setOpenMenu] = useState<'run' | 'more' | null>(null);
  const actionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: MouseEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target as Node)) setOpenMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenu]);

  const showPreviewBtn =
    Boolean(state.ecosystem.previewUrl) ||
    state.ecosystem.mode === 'web' ||
    state.ecosystem.mode === 'mobile' ||
    state.ecosystem.mode === 'combined';

  return (
    <div className="tabbar">
      <div className="tabbar__tabs">
        {state.tabs.map((tab) => {
          const dirty = isDirty(tab);
          return (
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
              <span className="tab__icon" style={{ color: fileIconColor(tab.name) }}>
                <Codicon name="file-code" size={14} />
              </span>
              <span className="tab__name">{tab.name}</span>
              {dirty ? (
                <button
                  type="button"
                  className="tab__close tab__close--dirty"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose(tab.path);
                  }}
                  title="Close (unsaved)"
                >
                  <span className="tab__dot" />
                  <span className="tab__x">
                    <Codicon name="close" size={13} />
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  className="tab__close"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose(tab.path);
                  }}
                  title="Close"
                >
                  <Codicon name="close" size={13} />
                </button>
              )}
            </div>
          );
        })}
        <div className="tabbar__spacer" />
      </div>

      {state.tabs.length > 0 && (
        <div className="editor-actions" ref={actionsRef}>
          {showPreviewBtn && (
            <button
              type="button"
              className="editor-actions__btn"
              onClick={onOpenPreview}
              title="Open Live Preview Panel"
            >
              <Codicon name="open-preview" size={15} />
            </button>
          )}

          {state.running ? (
            <button
              type="button"
              className="editor-actions__btn editor-actions__btn--stop"
              onClick={onStop}
              title="Stop (Shift+F5)"
            >
              <Codicon name="debug-stop" size={15} />
            </button>
          ) : (
            <div className="editor-actions__split">
              <button
                type="button"
                className="editor-actions__btn editor-actions__btn--run"
                onClick={onRun}
                disabled={!state.activePath}
                title="Run File (F5)"
              >
                <Codicon name="play" size={15} />
              </button>
              <button
                type="button"
                className="editor-actions__btn editor-actions__btn--caret"
                onClick={() => setOpenMenu((m) => (m === 'run' ? null : 'run'))}
                title="Run Options…"
              >
                <Codicon name="chevron-down" size={12} />
              </button>
            </div>
          )}

          <button
            type="button"
            className={`editor-actions__btn${state.splitPath ? ' is-active' : ''}`}
            onClick={onSplitEditor}
            title={state.splitPath ? 'Close Split Editor' : 'Split Editor Right'}
          >
            <Codicon name="split-horizontal" size={15} />
          </button>

          <button
            type="button"
            className="editor-actions__btn"
            onClick={() => setOpenMenu((m) => (m === 'more' ? null : 'more'))}
            title="More Actions…"
          >
            <Codicon name="ellipsis" size={15} />
          </button>

          {openMenu === 'run' && (
            <div className="menu menu--right" role="menu">
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onRun();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Run File</span>
                <span className="menu__key">F5</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onDebug();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Debug (DAP)</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onProfile();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Profile</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onCoverage();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Measure Coverage</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onCompare();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Compare All Engines</span>
              </button>
            </div>
          )}

          {openMenu === 'more' && (
            <div className="menu menu--right" role="menu">
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onBuild();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Build Native Executable</span>
                <span className="menu__key">Ctrl+Shift+B</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onBundle();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Bundle to WebAssembly</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onBytecode();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Show Bytecode</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onFormat();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Format Document</span>
                <span className="menu__key">Shift+Alt+F</span>
              </button>
              <div className="menu__sep" />
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onOpenWizard();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">New Ecosystem Project…</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onCloseActive();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Close Editor</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
