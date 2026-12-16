import { useEffect, useRef } from 'react';
import type { EcosystemProjectMeta } from '../lib/api';
import { useFocusTrap } from '../lib/useFocusTrap';
import { Codicon } from './icons';
import { FolderGlyph, ProjectFolderList } from './ProjectFolderList';

interface Props {
  projects: EcosystemProjectMeta[];
  activeSlug: string;
  busy: boolean;
  onOpen: (slug: string) => Promise<void> | void;
  onDelete: (slug: string) => Promise<void> | void;
  onRename: (slug: string, newName: string) => Promise<void> | void;
  onRefresh: () => Promise<void> | void;
  onClose: () => void;
}

/**
 * Windows Explorer–style "Open Project Folder" dialog. Shows only the managed
 * project folders inside the ANSNEW IDE workspace so users can open or delete
 * them without ever navigating to an arbitrary location on disk.
 */
export function OpenProjectModal({
  projects,
  activeSlug,
  busy,
  onOpen,
  onDelete,
  onRename,
  onRefresh,
  onClose,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  return (
    <div
      className="scrim scrim--center"
      data-testid="open-project-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Open Project Folder"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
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
            disabled={busy}
            aria-label="Close"
            title="Close"
          >
            <Codicon name="close" size={14} />
          </button>
        </div>

        <div className="winpicker__toolbar">
          <div className="winpicker__address" title="Only project folders inside the ANSNEW IDE workspace are shown">
            <Codicon name="folder" size={13} />
            <span className="winpicker__crumb">ANSNEW IDE</span>
            <Codicon name="chevron-right" size={12} />
            <span className="winpicker__crumb winpicker__crumb--current">Workspace Projects</span>
          </div>
          <button
            type="button"
            className="iconbtn"
            title="Refresh project folders"
            data-testid="open-project-refresh"
            disabled={busy}
            onClick={() => void onRefresh()}
          >
            <Codicon name="refresh" size={14} />
          </button>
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
              <code>projects\</code>). External folders are not listed.
            </p>
          </aside>

          <div className="winpicker__main">
            <ProjectFolderList
              projects={projects}
              activeSlug={activeSlug}
              busy={busy}
              onOpen={onOpen}
              onDelete={onDelete}
              onRename={onRename}
              testIdPrefix="picker-folder"
            />
          </div>
        </div>

        <div className="winpicker__footer">
          <span className="winpicker__status">
            {projects.length} folder{projects.length === 1 ? '' : 's'} · double-click a folder or click Open
          </span>
          <button
            type="button"
            className="vsbutton vsbutton--secondary"
            data-testid="open-project-close"
            onClick={onClose}
            disabled={busy}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
