import { useState } from 'react';
import { api, type GitFileEntry, type GitStatusResponse } from '../lib/api';
import { Codicon, IconFileCode } from './icons';

interface Props {
  status: GitStatusResponse | null;
  busy: boolean;
  onRefresh: () => Promise<void> | void;
  onStatusUpdate: (next: GitStatusResponse) => void;
  onOpenFile: (path: string, name: string) => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

function baseName(p: string): string {
  return p.split('/').pop() || p;
}

function badgeClass(code: string): string {
  const c = code.trim().toUpperCase();
  if (c === 'M' || c === 'R') return 'gitview__badge gitview__badge--mod';
  if (c === 'A' || c === 'U' || c === '?') return 'gitview__badge gitview__badge--add';
  if (c === 'D') return 'gitview__badge gitview__badge--del';
  return 'gitview__badge';
}

export function SourceControlView({
  status,
  busy,
  onRefresh,
  onStatusUpdate,
  onOpenFile,
  onToast,
}: Props) {
  const [message, setMessage] = useState('');
  const [acting, setActing] = useState(false);

  const runAction = async (fn: () => Promise<GitStatusResponse>, okMsg?: string) => {
    setActing(true);
    try {
      const next = await fn();
      onStatusUpdate(next);
      if (okMsg) onToast(okMsg, 'success');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setActing(false);
    }
  };

  const openDiff = async (entry: GitFileEntry, staged: boolean) => {
    try {
      const res = await api.gitDiff(entry.path, staged);
      window.dispatchEvent(
        new CustomEvent('spid3r:open-diff', {
          detail: {
            title: `${entry.path} (${staged ? 'Staged vs HEAD' : 'Working Tree'})`,
            subtitle: staged ? `Index (${entry.code})` : `Working Copy (${entry.code})`,
            path: entry.path,
            original: res.original,
            modified: res.modified,
          },
        })
      );
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const handleCommit = async () => {
    const trimmed = message.trim();
    if (!trimmed) {
      onToast('Enter a commit message first', 'warning');
      return;
    }
    setActing(true);
    try {
      const next = await api.gitCommit(trimmed);
      setMessage('');
      onStatusUpdate(next);
      onToast('Committed staged changes', 'success');
    } catch (err) {
      onToast((err as Error).message, 'error');
    } finally {
      setActing(false);
    }
  };

  const renderGroup = (
    title: string,
    items: GitFileEntry[],
    group: 'staged' | 'unstaged' | 'untracked'
  ) => {
    if (items.length === 0) return null;
    return (
      <div className="gitview__section">
        <div className="gitview__section-head">
          <span>
            {title} <span className="panel__count">{items.length}</span>
          </span>
          <div className="gitview__section-actions">
            {group === 'staged' ? (
              <button
                type="button"
                className="iconbtn"
                title="Unstage All Changes"
                disabled={acting}
                onClick={() => void runAction(() => api.gitUnstage(undefined, true))}
              >
                <Codicon name="remove" size={14} />
              </button>
            ) : (
              <button
                type="button"
                className="iconbtn"
                title={`Stage All ${title}`}
                disabled={acting}
                onClick={() =>
                  void runAction(() =>
                    api.gitStage(
                      items.map((x) => x.path),
                      false
                    )
                  )
                }
              >
                <Codicon name="add" size={14} />
              </button>
            )}
          </div>
        </div>
        {items.map((entry) => (
          <div key={`${group}:${entry.path}`} className="gitview__row">
            <button
              type="button"
              className="gitview__file"
              onClick={() =>
                group === 'untracked'
                  ? onOpenFile(entry.path, baseName(entry.path))
                  : void openDiff(entry, group === 'staged')
              }
              title={entry.path}
            >
              <IconFileCode size={13} />
              <span className="gitview__name">{baseName(entry.path)}</span>
              {entry.path.includes('/') && <span className="gitview__dir">{entry.path}</span>}
            </button>
            <div className="gitview__row-actions">
              {group !== 'untracked' && (
                <button
                  type="button"
                  className="iconbtn"
                  title="View Diff"
                  onClick={() => void openDiff(entry, group === 'staged')}
                >
                  <Codicon name="diff" size={13} />
                </button>
              )}
              <button
                type="button"
                className="iconbtn"
                title="Open File"
                onClick={() => onOpenFile(entry.path, baseName(entry.path))}
              >
                <Codicon name="go-to-file" size={13} />
              </button>
              {group === 'unstaged' && (
                <button
                  type="button"
                  className="iconbtn"
                  title="Discard Changes"
                  disabled={acting}
                  onClick={() =>
                    void runAction(() => api.gitDiscard(entry.path), `Discarded ${baseName(entry.path)}`)
                  }
                >
                  <Codicon name="discard" size={13} />
                </button>
              )}
              {group === 'staged' ? (
                <button
                  type="button"
                  className="iconbtn"
                  title="Unstage Changes"
                  disabled={acting}
                  onClick={() => void runAction(() => api.gitUnstage(entry.path))}
                >
                  <Codicon name="remove" size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  className="iconbtn"
                  title="Stage Changes"
                  disabled={acting}
                  onClick={() => void runAction(() => api.gitStage(entry.path))}
                >
                  <Codicon name="add" size={13} />
                </button>
              )}
            </div>
            <span className={badgeClass(entry.code)}>{entry.code}</span>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="gitview" data-testid="source-control-view">
      <div className="sidebar__header">
        <span>Source Control</span>
        <div className="sidebar__actions">
          <button
            type="button"
            className="iconbtn"
            title="Refresh Git Status"
            disabled={busy || acting}
            onClick={() => void onRefresh()}
          >
            <Codicon name="refresh" size={14} className={busy ? 'codicon-modifier-spin' : ''} />
          </button>
        </div>
      </div>

      {!status ? (
        <div className="empty">Loading Git status…</div>
      ) : !status.gitAvailable ? (
        <div className="empty">
          Git CLI was not found on PATH. Install Git to enable repository status, diffs, and commits.
        </div>
      ) : !status.isRepo ? (
        <div className="gitview__init">
          <div className="gitview__hint">The active workspace is not a Git repository yet.</div>
          <button
            type="button"
            className="vsbutton"
            data-testid="git-init-btn"
            disabled={acting}
            onClick={() => void runAction(() => api.gitInit(), 'Initialized Git repository')}
          >
            Initialize Repository
          </button>
        </div>
      ) : (
        <div className="gitview__body">
          <div className="gitview__branchbar">
            <span className="gitview__branch">
              <Codicon name="source-control" size={13} />
              <span>{status.branch || 'HEAD'}</span>
            </span>
            {(status.ahead > 0 || status.behind > 0) && (
              <span className="gitview__sync">
                {status.ahead > 0 ? `↑${status.ahead}` : ''}
                {status.behind > 0 ? ` ↓${status.behind}` : ''}
              </span>
            )}
          </div>

          <div className="gitview__commit">
            <textarea
              className="vstextarea gitview__msg"
              data-testid="git-commit-message"
              placeholder="Commit message (Ctrl+Enter to commit staged)"
              rows={2}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleCommit();
                }
              }}
            />
            <button
              type="button"
              className="vsbutton gitview__commit-btn"
              data-testid="git-commit-btn"
              disabled={acting || status.staged.length === 0 || !message.trim()}
              onClick={() => void handleCommit()}
            >
              <Codicon name="check" size={14} />
              <span>Commit ({status.staged.length} staged)</span>
            </button>
          </div>

          <div className="gitview__lists">
            {renderGroup('Staged Changes', status.staged, 'staged')}
            {renderGroup('Changes', status.unstaged, 'unstaged')}
            {renderGroup('Untracked', status.untracked, 'untracked')}
            {status.totalChanges === 0 && (
              <div className="empty">Working tree clean in this workspace.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
