import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api, type EcosystemProjectMeta, type FolderBrowseResponse, type RecentFolder } from '../lib/api';
import { useFocusTrap } from '../lib/useFocusTrap';
import { Codicon } from './icons';
import { FolderGlyph, ProjectFolderList } from './ProjectFolderList';

export type OpenProjectTab = 'workspace' | 'browse';

interface Props {
  projects: EcosystemProjectMeta[];
  recentFolders?: RecentFolder[];
  activeSlug: string;
  currentWorkspace?: string;
  initialTab?: OpenProjectTab;
  busy: boolean;
  onOpen: (slug: string) => Promise<void> | void;
  onOpenFolder: (folderPath: string) => Promise<void> | void;
  onDelete: (slug: string) => Promise<void> | void;
  onRename: (slug: string, newName: string) => Promise<void> | void;
  onRefresh: () => Promise<void> | void;
  onClose: () => void;
}

/** Compares two folder paths the way the current platform does. */
function dirKey(value: string, platform: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, '');
  if (platform === 'win32') return trimmed.replace(/\//g, '\\').toLowerCase();
  return trimmed.replace(/\\/g, '/');
}

function baseName(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).pop() || value;
}

/**
 * "Open Project Folder" dialog.
 *
 * Two sources, like VS Code's Open Folder flow:
 *   1. Workspace Projects — managed project folders inside the IDE workspace
 *      (`workspace/` + `projects/`), with rename/delete and per-project Open.
 *   2. Browse Computer — a real folder picker for any directory on this
 *      machine (drives, quick locations, recent folders, or a typed path).
 *      The chosen folder becomes the active workspace root and every
 *      workspace-scoped surface (tree, search, git, terminal, AI) follows it.
 */
export function OpenProjectModal({
  projects,
  recentFolders = [],
  activeSlug,
  currentWorkspace = '',
  initialTab = 'workspace',
  busy,
  onOpen,
  onOpenFolder,
  onDelete,
  onRename,
  onRefresh,
  onClose,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);

  const [tab, setTab] = useState<OpenProjectTab>(initialTab);
  const [browse, setBrowse] = useState<FolderBrowseResponse | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [selectedDir, setSelectedDir] = useState<string | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const browseSeqRef = useRef(0);
  const browseStartedRef = useRef(false);

  const busyAny = busy || opening;

  const loadDir = useCallback(async (target?: string): Promise<FolderBrowseResponse | null> => {
    const seq = ++browseSeqRef.current;
    setBrowseLoading(true);
    setBrowseError(null);
    try {
      const res = await api.browseFolders(target);
      if (seq !== browseSeqRef.current) return null;
      setBrowse(res);
      setPathInput(res.path);
      setSelectedDir(null);
      return res;
    } catch (err) {
      if (seq === browseSeqRef.current) setBrowseError((err as Error).message);
      return null;
    } finally {
      if (seq === browseSeqRef.current) setBrowseLoading(false);
    }
  }, []);

  // Load the starting folder (home directory) the first time Browse is shown.
  useEffect(() => {
    if (tab !== 'browse' || browseStartedRef.current) return;
    browseStartedRef.current = true;
    void loadDir();
  }, [tab, loadDir]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyAny) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busyAny, onClose]);

  const typed = pathInput.trim();
  const platform = browse?.platform ?? 'win32';
  const typedDirty = Boolean(browse && typed && dirKey(typed, platform) !== dirKey(browse.path, platform));
  const selectedName = selectedDir ? baseName(selectedDir) : null;
  const currentName = browse ? baseName(browse.path) : '';
  const openLabel = typedDirty ? baseName(typed) : selectedName || currentName || 'Folder';

  const statusText = useMemo(() => {
    if (tab === 'workspace') {
      return `${projects.length} folder${projects.length === 1 ? '' : 's'} · double-click a folder or click Open`;
    }
    if (selectedDir) return `Selected: ${selectedDir}`;
    if (browse) return `Current folder: ${browse.path}`;
    return 'Loading folders…';
  }, [tab, projects.length, selectedDir, browse]);

  const goToTypedPath = () => {
    if (busyAny) return;
    void loadDir(typed || undefined);
  };

  const onPathKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      goToTypedPath();
    }
  };

  const openFromBrowser = async () => {
    if (busyAny) return;
    setBrowseError(null);
    let target: string | null = null;
    if (typed && (!browse || dirKey(typed, platform) !== dirKey(browse.path, platform))) {
      // A typed path is validated through the browse endpoint first, so a typo
      // shows an inline error and the dialog stays open.
      const res = await loadDir(typed);
      if (!res) return;
      target = res.path;
    } else {
      target = selectedDir || browse?.path || null;
    }
    if (!target) {
      setBrowseError('Choose a folder first.');
      return;
    }
    setOpening(true);
    try {
      await onOpenFolder(target);
    } finally {
      setOpening(false);
    }
  };

  const switchTab = (next: OpenProjectTab) => {
    if (busyAny) return;
    setBrowseError(null);
    setTab(next);
  };

  return (
    <div
      className="scrim scrim--center"
      data-testid="open-project-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Open Project Folder"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busyAny) onClose();
      }}
    >
      <div ref={dialogRef} className="winpicker" onMouseDown={(e) => e.stopPropagation()}>
        <div className="winpicker__titlebar">
          <div className="winpicker__title">
            <FolderGlyph size={18} />
            <span>Open Project Folder</span>
          </div>
          <button
            type="button"
            className="winpicker__close"
            onClick={onClose}
            disabled={busyAny}
            aria-label="Close"
            title="Close"
          >
            <Codicon name="close" size={14} />
          </button>
        </div>

        <div className="winpicker__tabs" role="tablist" aria-label="Folder source">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'workspace'}
            className={`winpicker__tab${tab === 'workspace' ? ' winpicker__tab--active' : ''}`}
            data-testid="picker-tab-workspace"
            onClick={() => switchTab('workspace')}
            disabled={busyAny}
          >
            <Codicon name="layers" size={13} />
            <span>Workspace Projects</span>
            <span className="winpicker__tabcount">{projects.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'browse'}
            className={`winpicker__tab${tab === 'browse' ? ' winpicker__tab--active' : ''}`}
            data-testid="picker-tab-browse"
            onClick={() => switchTab('browse')}
            disabled={busyAny}
          >
            <Codicon name="folder-opened" size={13} />
            <span>Browse Computer</span>
          </button>
          <span className="winpicker__tabs-spacer" />
          {tab === 'workspace' ? (
            <button
              type="button"
              className="iconbtn"
              title="Refresh project folders"
              data-testid="open-project-refresh"
              disabled={busyAny}
              onClick={() => void onRefresh()}
            >
              <Codicon name="refresh" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="iconbtn"
              title="Refresh folders"
              data-testid="picker-browse-refresh"
              disabled={browseLoading || busyAny}
              onClick={() => void loadDir(browse?.path)}
            >
              <Codicon name="refresh" size={14} />
            </button>
          )}
        </div>

        {tab === 'workspace' ? (
          <>
            <div className="winpicker__toolbar">
              <div
                className="winpicker__address"
                title="Managed project folders inside the ANSNEW IDE workspace"
              >
                <Codicon name="folder" size={13} />
                <span className="winpicker__crumb">ANSNEW IDE</span>
                <Codicon name="chevron-right" size={12} />
                <span className="winpicker__crumb winpicker__crumb--current">Workspace Projects</span>
              </div>
            </div>

            <div className="winpicker__body">
              <aside className="winpicker__nav" aria-label="Locations">
                <div className="winpicker__navtitle">Workspace</div>
                <div className="winpicker__navitem winpicker__navitem--active">
                  <Codicon name="folder" size={14} />
                  <span>Projects</span>
                  <span className="winpicker__navcount">{projects.length}</span>
                </div>
                <p className="winpicker__navhint">
                  Spid3r projects live inside the ANSNEW IDE workspace (<code>workspace\</code> and{' '}
                  <code>projects\</code>). To open any other folder on your computer, use{' '}
                  <strong>Browse Computer</strong>.
                </p>
              </aside>

              <div className="winpicker__main">
                <ProjectFolderList
                  projects={projects}
                  activeSlug={activeSlug}
                  busy={busyAny}
                  onOpen={onOpen}
                  onDelete={onDelete}
                  onRename={onRename}
                  testIdPrefix="picker-folder"
                />
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="winpicker__toolbar">
              <button
                type="button"
                className="iconbtn winpicker__up"
                title="Up one folder"
                data-testid="picker-browse-up"
                disabled={!browse?.parent || browseLoading || busyAny}
                onClick={() => browse?.parent && void loadDir(browse.parent)}
              >
                <Codicon name="arrow-up" size={14} />
              </button>
              <div className="winpicker__pathbox">
                <Codicon name="folder" size={13} />
                <input
                  className="winpicker__pathinput"
                  data-testid="picker-path-input"
                  value={pathInput}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="Type a folder path, e.g. C:\Users\you\projects\my-app"
                  aria-label="Folder path"
                  disabled={busyAny}
                  onChange={(e) => {
                    setPathInput(e.target.value);
                    if (browseError) setBrowseError(null);
                  }}
                  onKeyDown={onPathKeyDown}
                />
              </div>
              <button
                type="button"
                className="vsbutton vsbutton--secondary winpicker__go"
                data-testid="picker-path-go"
                title="Go to this folder"
                disabled={browseLoading || busyAny}
                onClick={goToTypedPath}
              >
                Go
              </button>
            </div>

            {browseError && (
              <div className="winpicker__error" role="alert" data-testid="picker-browse-error">
                <Codicon name="warning" size={13} />
                <span>{browseError}</span>
              </div>
            )}

            <div className="winpicker__body">
              <aside className="winpicker__nav" aria-label="Locations">
                {browse && browse.shortcuts.length > 0 && (
                  <>
                    <div className="winpicker__navtitle">Quick Access</div>
                    {browse.shortcuts.map((s) => {
                      const active = dirKey(s.path, platform) === dirKey(browse.path, platform);
                      return (
                        <button
                          key={`${s.name}:${s.path}`}
                          type="button"
                          className={`winpicker__navitem${active ? ' winpicker__navitem--active' : ''}`}
                          title={s.path}
                          data-testid={`picker-shortcut-${s.name.toLowerCase().replace(/\s+/g, '-')}`}
                          disabled={browseLoading || busyAny}
                          onClick={() => void loadDir(s.path)}
                        >
                          <Codicon name={s.icon || 'folder'} size={14} />
                          <span className="winpicker__navlabel">{s.name}</span>
                        </button>
                      );
                    })}
                  </>
                )}

                {recentFolders.length > 0 && (
                  <>
                    <div className="winpicker__navtitle">Recent Folders</div>
                    {recentFolders.map((f) => {
                      const active = browse ? dirKey(f.path, platform) === dirKey(browse.path, platform) : false;
                      return (
                        <button
                          key={f.path}
                          type="button"
                          className={`winpicker__navitem winpicker__navitem--recent${active ? ' winpicker__navitem--active' : ''}`}
                          title={f.path}
                          data-testid={`picker-recent-${f.name}`}
                          disabled={browseLoading || busyAny}
                          onClick={() => void loadDir(f.path)}
                        >
                          <Codicon name="history" size={14} />
                          <span className="winpicker__navlabel">{f.name}</span>
                        </button>
                      );
                    })}
                  </>
                )}

                {browse && browse.roots.length > 0 && (
                  <>
                    <div className="winpicker__navtitle">{browse.platform === 'win32' ? 'Drives' : 'Locations'}</div>
                    {browse.roots.map((r) => {
                      const active = dirKey(r.path, platform) === dirKey(browse.path, platform);
                      return (
                        <button
                          key={r.path}
                          type="button"
                          className={`winpicker__navitem${active ? ' winpicker__navitem--active' : ''}`}
                          title={r.path}
                          disabled={browseLoading || busyAny}
                          onClick={() => void loadDir(r.path)}
                        >
                          <Codicon name="remote-explorer" size={14} />
                          <span className="winpicker__navlabel">{r.name}</span>
                        </button>
                      );
                    })}
                  </>
                )}

                {currentWorkspace && (
                  <p className="winpicker__navhint">
                    Current workspace:{' '}
                    <code title={currentWorkspace}>{baseName(currentWorkspace)}</code>
                  </p>
                )}
              </aside>

              <div className="winpicker__main">
                <div className="dirlist" role="list" aria-label="Folders">
                  {browseLoading && !browse ? (
                    <div className="dirlist__state">
                      <Codicon name="sync" size={14} className="codicon-modifier-spin" />
                      <span>Loading folders…</span>
                    </div>
                  ) : browse ? (
                    <>
                      {browse.dirs.length === 0 ? (
                        <div className="dirlist__state" data-testid="picker-browse-empty">
                          <FolderGlyph size={28} />
                          <span>No subfolders here. Click Open to use this folder.</span>
                        </div>
                      ) : (
                        browse.dirs.map((d) => {
                          const selected = selectedDir === d.path;
                          return (
                            <div
                              key={d.path}
                              role="listitem"
                              tabIndex={0}
                              className={`dirlist__row${selected ? ' dirlist__row--selected' : ''}`}
                              data-testid={`picker-dir-${d.name}`}
                              title={d.path}
                              onClick={() => setSelectedDir(d.path)}
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                void loadDir(d.path);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void loadDir(d.path);
                                } else if (e.key === ' ') {
                                  e.preventDefault();
                                  setSelectedDir(d.path);
                                }
                              }}
                            >
                              <span className="dirlist__icon">
                                <FolderGlyph size={20} />
                              </span>
                              <span className="dirlist__name">{d.name}</span>
                            </div>
                          );
                        })
                      )}
                      {browse.truncated && (
                        <div className="dirlist__note">Showing the first {browse.dirs.length} folders.</div>
                      )}
                    </>
                  ) : null}
                </div>
              </div>
            </div>
          </>
        )}

        <div className="winpicker__footer">
          <span className="winpicker__status" title={statusText}>
            {statusText}
          </span>
          <div className="winpicker__footer-actions">
            <button
              type="button"
              className="vsbutton vsbutton--secondary"
              data-testid="open-project-close"
              onClick={onClose}
              disabled={busyAny}
            >
              Close
            </button>
            {tab === 'browse' && (
              <button
                type="button"
                className="vsbutton"
                data-testid="picker-open-folder"
                title={`Open ${typedDirty ? typed : selectedDir || browse?.path || ''}`}
                onClick={() => void openFromBrowser()}
                disabled={busyAny || browseLoading || (!browse && !typed)}
              >
                <Codicon
                  name={opening || busy ? 'sync' : 'folder-opened'}
                  size={14}
                  className={opening || busy ? 'codicon-modifier-spin' : ''}
                />
                <span>{opening || busy ? 'Opening…' : `Open “${openLabel}”`}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
