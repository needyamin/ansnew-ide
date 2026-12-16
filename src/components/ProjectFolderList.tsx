import { useEffect, useRef, useState } from 'react';
import type { EcosystemProjectMeta } from '../lib/api';
import { Codicon } from './icons';

/** Classic Windows yellow folder glyph used by the project folder browser. */
export function FolderGlyph({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="folderglyph">
      <path
        d="M2.5 6.2c0-1 .8-1.8 1.8-1.8h4.4l2 2.2h9c1 0 1.8.8 1.8 1.8v9.4c0 1-.8 1.8-1.8 1.8H4.3c-1 0-1.8-.8-1.8-1.8V6.2Z"
        fill="#d99a2b"
      />
      <path d="M2.5 8.8h19v9c0 1-.8 1.8-1.8 1.8H4.3c-1 0-1.8-.8-1.8-1.8v-9Z" fill="#f7c948" />
      <path
        d="M3.6 9.9h16.8v7.6c0 .6-.5 1.1-1.1 1.1H4.7c-.6 0-1.1-.5-1.1-1.1V9.9Z"
        fill="#ffe08a"
        opacity="0.55"
      />
    </svg>
  );
}

interface Props {
  projects: EcosystemProjectMeta[];
  activeSlug: string;
  busy: boolean;
  onOpen: (slug: string) => Promise<void> | void;
  onDelete?: (slug: string) => Promise<void> | void;
  onRename?: (slug: string, newName: string) => Promise<void> | void;
  testIdPrefix?: string;
}

/**
 * Windows Explorer–style folder list for Spid3r projects inside the IDE
 * workspace. Folders are opened by double-click / Enter / the Open button and
 * removed with a two-step Delete confirmation; nothing outside the managed
 * workspace area is ever listed.
 */
export function ProjectFolderList({
  projects,
  activeSlug,
  busy,
  onOpen,
  onDelete,
  onRename,
  testIdPrefix = 'project-folder',
}: Props) {
  const [selectedSlug, setSelectedSlug] = useState(activeSlug);
  const [confirmDelSlug, setConfirmDelSlug] = useState<string | null>(null);
  const [renamingSlug, setRenamingSlug] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const confirmTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (projects.some((p) => p.slug === selectedSlug)) return;
    setSelectedSlug(projects.some((p) => p.slug === activeSlug) ? activeSlug : projects[0]?.slug ?? '');
  }, [projects, activeSlug, selectedSlug]);

  useEffect(
    () => () => {
      if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    },
    []
  );

  const armDelete = (slug: string) => {
    if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    setConfirmDelSlug(slug);
    confirmTimerRef.current = window.setTimeout(() => setConfirmDelSlug((cur) => (cur === slug ? null : cur)), 5000);
  };

  const sorted = [...projects].sort((a, b) => {
    const ad = a.isDefault || a.slug === 'default';
    const bd = b.isDefault || b.slug === 'default';
    if (ad !== bd) return ad ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  if (sorted.length === 0) {
    return (
      <div className="folderlist__empty" data-testid={`${testIdPrefix}-empty`}>
        <FolderGlyph size={34} />
        <span>No project folders inside the ANSNEW IDE workspace yet.</span>
      </div>
    );
  }

  return (
    <div className="folderlist" role="list" aria-label="Project folders inside the ANSNEW IDE workspace">
      <div className="folderlist__header" aria-hidden="true">
        <span>Name</span>
        <span>Type</span>
        <span>Location</span>
        <span>Actions</span>
      </div>
      {sorted.map((p) => {
        const isDefault = p.isDefault || p.slug === 'default';
        const isActive = p.slug === activeSlug;
        const selected = p.slug === selectedSlug;
        const confirmingDel = confirmDelSlug === p.slug;
        const isRenaming = renamingSlug === p.slug;
        const location = isDefault ? 'workspace\\' : `projects\\${p.slug}\\`;
        const displayName = isDefault ? 'workspace' : p.name;
        const openFolder = () => {
          if (busy || isActive || isRenaming) return;
          void onOpen(p.slug);
        };
        return (
          <div
            key={p.slug}
            role="listitem"
            className={`folderlist__row${selected ? ' folderlist__row--selected' : ''}${
              isActive ? ' folderlist__row--active' : ''
            }`}
            data-testid={`${testIdPrefix}-row-${p.slug}`}
            tabIndex={0}
            aria-current={isActive ? 'true' : undefined}
            onClick={() => setSelectedSlug(p.slug)}
            onDoubleClick={(e) => {
              e.stopPropagation();
              openFolder();
            }}
            onKeyDown={(e) => {
              if (isRenaming) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                openFolder();
              } else if (e.key === 'Delete' && !isDefault && onDelete && !busy) {
                e.preventDefault();
                if (confirmingDel) {
                  if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
                  setConfirmDelSlug(null);
                  void onDelete(p.slug);
                } else {
                  armDelete(p.slug);
                }
              }
            }}
          >
            <div className="folderlist__cell folderlist__cell--name">
              <span className="folderlist__icon">
                <FolderGlyph size={22} />
              </span>
              <div className="folderlist__name">
                {isRenaming ? (
                  <div className="folderlist__rename">
                    <input
                      className="vsinput"
                      autoFocus
                      data-testid={`${testIdPrefix}-rename-input-${p.slug}`}
                      value={renameDraft}
                      disabled={busy}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter' && renameDraft.trim() && !busy) {
                          e.preventDefault();
                          void Promise.resolve(onRename?.(p.slug, renameDraft.trim())).then(() => setRenamingSlug(null));
                        } else if (e.key === 'Escape') {
                          setRenamingSlug(null);
                        }
                      }}
                      aria-label={`Rename ${p.name}`}
                    />
                    <button
                      type="button"
                      className="mini mini--primary"
                      data-testid={`${testIdPrefix}-rename-save-${p.slug}`}
                      disabled={busy || !renameDraft.trim()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void Promise.resolve(onRename?.(p.slug, renameDraft.trim())).then(() => setRenamingSlug(null));
                      }}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      className="mini"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingSlug(null);
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="folderlist__titleline">
                      <span className="folderlist__label" title={p.name}>
                        {displayName}
                      </span>
                      {isDefault && (
                        <span className="folderlist__tag" title="Default Workspace">
                          Default
                        </span>
                      )}
                      {isActive && <span className="folderlist__tag folderlist__tag--active">Active</span>}
                    </div>
                    <span className="folderlist__path" title={p.path}>
                      {location}
                    </span>
                  </>
                )}
              </div>
            </div>
            <span className="folderlist__cell folderlist__type">{isDefault ? 'workspace' : p.mode}</span>
            <span className="folderlist__cell folderlist__location" title={p.path}>
              {p.path}
            </span>
            <div
              className="folderlist__cell folderlist__actions"
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="mini mini--primary folderlist__open"
                data-testid={`${testIdPrefix}-open-btn-${p.slug}`}
                disabled={busy || isActive}
                title={isActive ? 'Already open' : `Open ${displayName}`}
                onClick={() => {
                  setSelectedSlug(p.slug);
                  openFolder();
                }}
              >
                <Codicon name="folder-opened" size={12} />
                <span>{isActive ? 'Opened' : 'Open'}</span>
              </button>
              {onRename && !isDefault && (
                <button
                  type="button"
                  className="mini folderlist__act"
                  data-testid={`${testIdPrefix}-rename-btn-${p.slug}`}
                  disabled={busy}
                  title={`Rename ${p.name}`}
                  onClick={() => {
                    setConfirmDelSlug(null);
                    setRenamingSlug(p.slug);
                    setRenameDraft(p.name);
                  }}
                >
                  <Codicon name="edit" size={12} />
                </button>
              )}
              {onDelete && !isDefault && (
                <button
                  type="button"
                  className={`mini folderlist__act${confirmingDel ? ' is-danger' : ''}`}
                  data-testid={`${testIdPrefix}-delete-btn-${p.slug}`}
                  disabled={busy}
                  title={confirmingDel ? `Click again to permanently delete ${p.name}` : `Delete ${p.name}`}
                  onClick={() => {
                    setSelectedSlug(p.slug);
                    if (!confirmingDel) {
                      armDelete(p.slug);
                      return;
                    }
                    if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
                    setConfirmDelSlug(null);
                    void onDelete(p.slug);
                  }}
                >
                  <Codicon name="trash" size={12} />
                  <span>{confirmingDel ? 'Confirm?' : 'Delete'}</span>
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
