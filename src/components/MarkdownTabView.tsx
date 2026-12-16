import { useMemo, useRef, type MouseEvent as ReactMouseEvent } from 'react';
import { mediaUrl, resolveWorkspaceRelative } from '../lib/file-viewers';
import { renderMarkdown } from '../lib/markdown';
import type { OpenTab } from '../state/ide';
import { Codicon } from './icons';

interface Props {
  tab: OpenTab;
  mode: 'preview' | 'source';
  onModeChange: (mode: 'preview' | 'source') => void;
  onOpenFile?: (path: string, name: string) => void;
}

/**
 * Rendered view for `.md` files. The preview sits above the same Monaco model
 * the source mode edits, so switching to Source keeps syntax highlighting,
 * dirty tracking, save and AI edits working exactly like any other file.
 */
export function MarkdownTabView({ tab, mode, onModeChange, onOpenFile }: Props) {
  const bodyRef = useRef<HTMLDivElement>(null);

  const html = useMemo(
    () =>
      renderMarkdown(tab.content, {
        resolveImage: (src) => {
          if (/^(https?:|data:image\/)/i.test(src)) return src;
          const resolved = resolveWorkspaceRelative(tab.path, src);
          return resolved ? mediaUrl(resolved) : null;
        },
      }),
    [tab.content, tab.path]
  );

  const onClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (!href) return;
    if (href.startsWith('#')) {
      e.preventDefault();
      const id = decodeURIComponent(href.slice(1));
      const doc = bodyRef.current;
      const heading = doc?.querySelector(`[id="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id}"]`);
      heading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return; // external links open in a new window
    e.preventDefault();
    const resolved = resolveWorkspaceRelative(tab.path, href);
    if (!resolved) return;
    onOpenFile?.(resolved, resolved.split('/').pop() || resolved);
  };

  return (
    <>
      <div className="mdview__toolbar" data-testid="md-toolbar">
        <button
          type="button"
          className={`mini${mode === 'preview' ? ' mini--active' : ''}`}
          data-testid="md-preview-btn"
          onClick={() => onModeChange('preview')}
          title="Rendered Markdown preview"
        >
          <Codicon name="open-preview" size={13} />
          <span>Preview</span>
        </button>
        <button
          type="button"
          className={`mini${mode === 'source' ? ' mini--active' : ''}`}
          data-testid="md-source-btn"
          onClick={() => onModeChange('source')}
          title="Edit Markdown source"
        >
          <Codicon name="code" size={13} />
          <span>Source</span>
        </button>
      </div>
      {mode === 'preview' && (
        <div className="mdview" data-testid="markdown-view" ref={bodyRef} onClick={onClick}>
          <article className="mdview__doc" dangerouslySetInnerHTML={{ __html: html }} />
        </div>
      )}
    </>
  );
}
