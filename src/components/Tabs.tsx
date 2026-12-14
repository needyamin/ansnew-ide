import { useEffect, useRef, useState } from 'react';
import { isPreviewTab, useIde, isDirty } from '../state/ide';
import { isSpid3rSource } from './Editor';
import { Codicon } from './icons';

interface Props {
  onActivate: (path: string) => void;
  onClose: (path: string) => void;
  onCloseOthers: (path: string) => void;
  onCloseLeft: (path: string) => void;
  onCloseRight: (path: string) => void;
  onCloseSaved: () => void;
  onCloseAll: () => void;
  onReopenClosed: () => void;
  canReopenClosed: boolean;
  onTogglePin: (path: string) => void;
  onReorderTab: (fromPath: string, toPath: string) => void;
  onSplitTab: (path: string) => void;
  onRevealPath: (path: string) => void;
  onCopyPath: (path: string) => void;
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
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return '#3178C6';
  if (lower.endsWith('.html')) return '#E37933';
  if (lower.endsWith('.json')) return '#CBCB41';
  if (lower.endsWith('.md')) return '#519ABA';
  if (lower.endsWith('.css') || lower.endsWith('.scss')) return '#42A5F5';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.jsx')) return '#F1E05A';
  return 'var(--fg-secondary)';
}

export function Tabs({
  onActivate,
  onClose,
  onCloseOthers,
  onCloseLeft,
  onCloseRight,
  onCloseSaved,
  onCloseAll,
  onReopenClosed,
  canReopenClosed,
  onTogglePin,
  onReorderTab,
  onSplitTab,
  onRevealPath,
  onCopyPath,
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
  const [openMenu, setOpenMenu] = useState<'run' | 'more' | 'overflow' | null>(null);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string; idx: number } | null>(null);
  const [dragPath, setDragPath] = useState<string | null>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu && !tabMenu) return;
    const onDown = (e: MouseEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(e.target as Node)) setOpenMenu(null);
      if (tabMenuRef.current && !tabMenuRef.current.contains(e.target as Node)) setTabMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
        setTabMenu(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenu, tabMenu]);

  const showPreviewBtn =
    Boolean(state.ecosystem.previewUrl) ||
    state.ecosystem.mode === 'web' ||
    state.ecosystem.mode === 'mobile' ||
    state.ecosystem.mode === 'combined';

  const isSpid3r = isSpid3rSource(state.activePath);
  const spid3rDisabledTitle = 'Requires an active .matrix, .mt, or magic file';

  const tabMenuTab = tabMenu ? state.tabs.find((t) => t.path === tabMenu.path) : null;
  const hasSavedTabs = state.tabs.some((t) => !t.pinned && !isDirty(t));
  const hasLeftCloseable = tabMenu ? state.tabs.slice(0, tabMenu.idx).some((t) => !t.pinned) : false;
  const hasRightCloseable = tabMenu ? state.tabs.slice(tabMenu.idx + 1).some((t) => !t.pinned) : false;
  const hasOtherCloseable = tabMenu ? state.tabs.some((t) => t.path !== tabMenu.path && !t.pinned) : false;

  return (
    <div className="tabbar">
      <div
        className="tabbar__tabs"
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.currentTarget.scrollWidth > e.currentTarget.clientWidth) {
            e.currentTarget.scrollLeft += e.deltaY;
          }
        }}
      >
        {state.tabs.map((tab, idx) => {
          const dirty = isDirty(tab);
          return (
            <div
              key={tab.path}
              className={`tab${state.activePath === tab.path ? ' tab--active' : ''}${tab.pinned ? ' tab--pinned' : ''}`}
              data-tab-path={tab.path}
              draggable
              onDragStart={(e) => {
                setDragPath(tab.path);
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(e) => {
                if (dragPath && dragPath !== tab.path) e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragPath && dragPath !== tab.path) onReorderTab(dragPath, tab.path);
                setDragPath(null);
              }}
              onDragEnd={() => setDragPath(null)}
              onClick={() => onActivate(tab.path)}
              onContextMenu={(e) => {
                e.preventDefault();
                setOpenMenu(null);
                setTabMenu({ x: e.clientX, y: e.clientY, path: tab.path, idx });
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(tab.path);
                }
              }}
              title={tab.path}
            >
              <span className="tab__icon" style={{ color: isPreviewTab(tab) ? 'var(--accent)' : fileIconColor(tab.name) }}>
                <Codicon
                  name={
                    isPreviewTab(tab)
                      ? tab.previewTarget === 'mobile-preview'
                        ? 'device-mobile'
                        : 'globe'
                      : 'file-code'
                  }
                  size={14}
                />
              </span>
              <span className="tab__name">{tab.name}</span>
              {tab.pinned && (
                <button
                  type="button"
                  className="tab__pin"
                  onClick={(e) => {
                    e.stopPropagation();
                    onTogglePin(tab.path);
                  }}
                  title="Unpin Tab"
                >
                  <Codicon name="pin" size={12} />
                </button>
              )}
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
          <button
            type="button"
            className="editor-actions__btn tab-overflow__btn"
            data-testid="open-editors-btn"
            onClick={() => setOpenMenu((m) => (m === 'overflow' ? null : 'overflow'))}
            title={`Open Editors (${state.tabs.length})`}
          >
            <Codicon name="chevron-down" size={13} />
            <span className="tab-overflow__count">{state.tabs.length}</span>
          </button>

          {showPreviewBtn && (
            <button
              type="button"
              className="editor-actions__btn"
              data-testid="tabs-open-preview"
              onClick={onOpenPreview}
              title="Open Live Preview Tab"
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
                data-testid="tabbar-run-btn"
                onClick={onRun}
                disabled={!isSpid3r}
                title={isSpid3r ? 'Run File (F5)' : spid3rDisabledTitle}
              >
                <Codicon name="play" size={15} />
              </button>
              <button
                type="button"
                className="editor-actions__btn editor-actions__btn--caret"
                disabled={!isSpid3r}
                onClick={() => setOpenMenu((m) => (m === 'run' ? null : 'run'))}
                title={isSpid3r ? 'Run Options…' : spid3rDisabledTitle}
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

          {openMenu === 'overflow' && (
            <div className="menu menu--right tab-overflow__menu" data-testid="open-editors-menu" role="menu">
              {state.tabs.map((t) => (
                <div
                  key={t.path}
                  className={`menu__item tab-overflow__item${state.activePath === t.path ? ' is-active' : ''}`}
                  onClick={() => {
                    onActivate(t.path);
                    setOpenMenu(null);
                  }}
                >
                  <span className="menu__icon" style={{ color: isPreviewTab(t) ? 'var(--accent)' : fileIconColor(t.name) }}>
                    <Codicon
                      name={
                        t.pinned
                          ? 'pin'
                          : isPreviewTab(t)
                            ? t.previewTarget === 'mobile-preview'
                              ? 'device-mobile'
                              : 'globe'
                            : 'file-code'
                      }
                      size={13}
                    />
                  </span>
                  <span className="menu__label">{t.name}</span>
                  {isDirty(t) && <span className="tab-overflow__dirty">●</span>}
                  <button
                    type="button"
                    className="iconbtn tab-overflow__close"
                    title="Close"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClose(t.path);
                    }}
                  >
                    <Codicon name="close" size={12} />
                  </button>
                </div>
              ))}
              <div className="menu__sep" />
              <button
                type="button"
                className="menu__item"
                disabled={!hasSavedTabs}
                onClick={() => {
                  setOpenMenu(null);
                  onCloseSaved();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Close Saved</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onCloseAll();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Close All</span>
              </button>
            </div>
          )}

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
                disabled={!isSpid3r}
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
                disabled={!isSpid3r}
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
                disabled={!isSpid3r}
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
              <div className="menu__sep" />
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
              <button
                type="button"
                className="menu__item"
                disabled={!state.activePath || state.tabs.length <= 1}
                onClick={() => {
                  const p = state.activePath;
                  setOpenMenu(null);
                  if (p) onCloseOthers(p);
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Close Others</span>
              </button>
              <button
                type="button"
                className="menu__item"
                disabled={!state.activePath}
                onClick={() => {
                  const p = state.activePath;
                  setOpenMenu(null);
                  if (p) onCloseLeft(p);
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Close to the Left</span>
              </button>
              <button
                type="button"
                className="menu__item"
                disabled={!state.activePath}
                onClick={() => {
                  const p = state.activePath;
                  setOpenMenu(null);
                  if (p) onCloseRight(p);
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Close to the Right</span>
              </button>
              <button
                type="button"
                className="menu__item"
                disabled={!hasSavedTabs}
                onClick={() => {
                  setOpenMenu(null);
                  onCloseSaved();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Close Saved</span>
              </button>
              <button
                type="button"
                className="menu__item"
                onClick={() => {
                  setOpenMenu(null);
                  onCloseAll();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Close All</span>
              </button>
              <button
                type="button"
                className="menu__item"
                disabled={!canReopenClosed}
                onClick={() => {
                  setOpenMenu(null);
                  onReopenClosed();
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Reopen Closed Editor</span>
                <span className="menu__key">Ctrl+Shift+T</span>
              </button>
            </div>
          )}
        </div>
      )}

      {tabMenu && tabMenuTab && (
        <div
          ref={tabMenuRef}
          className="ctxmenu menu"
          data-testid="tab-context-menu"
          role="menu"
          style={{
            position: 'fixed',
            left: Math.max(8, Math.min(tabMenu.x, window.innerWidth - 230)),
            top: Math.max(8, Math.min(tabMenu.y, window.innerHeight - 360)),
          }}
        >
          <button
            type="button"
            className="ctxmenu__item menu__item"
            onClick={() => {
              const p = tabMenu.path;
              setTabMenu(null);
              onClose(p);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Close</span>
          </button>
          <button
            type="button"
            className="ctxmenu__item menu__item"
            disabled={!hasOtherCloseable}
            onClick={() => {
              const p = tabMenu.path;
              setTabMenu(null);
              onCloseOthers(p);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Close Others</span>
          </button>
          <button
            type="button"
            className="ctxmenu__item menu__item"
            disabled={!hasLeftCloseable}
            onClick={() => {
              const p = tabMenu.path;
              setTabMenu(null);
              onCloseLeft(p);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Close to the Left</span>
          </button>
          <button
            type="button"
            className="ctxmenu__item menu__item"
            disabled={!hasRightCloseable}
            onClick={() => {
              const p = tabMenu.path;
              setTabMenu(null);
              onCloseRight(p);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Close to the Right</span>
          </button>
          <button
            type="button"
            className="ctxmenu__item menu__item"
            disabled={!hasSavedTabs}
            onClick={() => {
              setTabMenu(null);
              onCloseSaved();
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Close Saved</span>
          </button>
          <button
            type="button"
            className="ctxmenu__item menu__item"
            onClick={() => {
              setTabMenu(null);
              onCloseAll();
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Close All</span>
          </button>
          <div className="ctxmenu__sep menu__sep" />
          <button
            type="button"
            className="ctxmenu__item menu__item"
            onClick={() => {
              const p = tabMenu.path;
              setTabMenu(null);
              onTogglePin(p);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">{tabMenuTab.pinned ? 'Unpin Tab' : 'Pin Tab'}</span>
          </button>
          <button
            type="button"
            className="ctxmenu__item menu__item"
            onClick={() => {
              const p = tabMenu.path;
              setTabMenu(null);
              onSplitTab(p);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Split Right</span>
          </button>
          <button
            type="button"
            className="ctxmenu__item menu__item"
            disabled={isPreviewTab(tabMenuTab)}
            onClick={() => {
              const p = tabMenu.path;
              setTabMenu(null);
              onCopyPath(p);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Copy Relative Path</span>
          </button>
          <button
            type="button"
            className="ctxmenu__item menu__item"
            disabled={isPreviewTab(tabMenuTab)}
            onClick={() => {
              const p = tabMenu.path;
              setTabMenu(null);
              onRevealPath(p);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Reveal in File Explorer</span>
          </button>
          <div className="ctxmenu__sep menu__sep" />
          <button
            type="button"
            className="ctxmenu__item menu__item"
            disabled={!canReopenClosed}
            onClick={() => {
              setTabMenu(null);
              onReopenClosed();
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Reopen Closed Editor</span>
            <span className="menu__key">Ctrl+Shift+T</span>
          </button>
        </div>
      )}
    </div>
  );
}
