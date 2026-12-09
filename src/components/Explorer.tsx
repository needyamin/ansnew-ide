import { useCallback, useEffect, useState } from 'react';
import { api, type FsEntry } from '../lib/api';
import { useIde, type FileNode } from '../state/ide';
import {
  IconChevron,
  IconFileCode,
  IconFolder,
  IconNewFile,
  IconNewFolder,
  IconRefresh,
} from './icons';

interface Props {
  onOpenFile: (path: string, name: string) => void;
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  /**
   * Called after a file's path changes so the LSP document can be closed under
   * the old URI and announced under the new one. Without this the server keeps
   * a phantom document at the dead path and the renamed buffer gets no
   * diagnostics at all.
   */
  onTabRenamed?: (from: string, to: string, content: string) => void;
}

function toNode(e: FsEntry): FileNode {
  return { name: e.name, path: e.path, isDir: e.isDir, children: e.isDir ? [] : undefined, expanded: false };
}

export function Explorer({ onOpenFile, onToast, onTabRenamed }: Props) {
  const { state, dispatch } = useIde();
  const [menu, setMenu] = useState<{ x: number; y: number; node: FileNode | null } | null>(null);

  const refreshRoot = useCallback(async () => {
    try {
      const res = await api.listDir('.');
      dispatch({ type: 'setTree', tree: res.items.map(toNode), rootPath: res.path });
    } catch (err) {
      onToast(`Could not read workspace: ${(err as Error).message}`, 'error');
    }
  }, [dispatch, onToast]);

  useEffect(() => {
    void refreshRoot();
  }, [refreshRoot]);

  // Files can appear without the explorer asking: an approved AI "Create"
  // writes through the bridge, so the tree must hear about it.
  useEffect(() => {
    const onChanged = () => void refreshRoot();
    window.addEventListener('spid3r:fs-changed', onChanged);
    return () => window.removeEventListener('spid3r:fs-changed', onChanged);
  }, [refreshRoot]);

  useEffect(() => {
    const close = () => setMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
    };
  }, []);

  const toggleDir = async (node: FileNode) => {
    if (!node.isDir) return;
    if (node.expanded) {
      dispatch({ type: 'setExpanded', path: node.path, expanded: false });
      return;
    }
    try {
      const res = await api.listDir(node.path);
      dispatch({ type: 'setExpanded', path: node.path, expanded: true, children: res.items.map(toNode) });
    } catch (err) {
      onToast(`Could not open folder: ${(err as Error).message}`, 'error');
    }
  };

  const createFile = async (parent: string) => {
    const name = prompt('New file name (e.g. hello.matrix)');
    if (!name) return;
    const path = parent ? `${parent}/${name}` : name;
    try {
      await api.writeFile(path, '');
      await refreshRoot();
      onOpenFile(path, name);
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const createFolder = async (parent: string) => {
    const name = prompt('New folder name');
    if (!name) return;
    try {
      await api.mkdir(parent ? `${parent}/${name}` : name);
      await refreshRoot();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const renameNode = async (node: FileNode) => {
    const name = prompt('Rename to', node.name);
    if (!name || name === node.name) return;
    const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
    const to = parent ? `${parent}/${name}` : name;
    try {
      await api.rename(node.path, to);

      // A renamed *directory* moves every open file beneath it. Leaving their
      // tabs on the old paths means a later save recreates the old folder and
      // writes the edit into a directory that no longer exists.
      const prefix = node.path + '/';
      const affected = state.tabs.filter((t) => t.path === node.path || t.path.startsWith(prefix));
      for (const tab of affected) {
        const newPath = to + tab.path.slice(node.path.length);
        dispatch({ type: 'renameTab', from: tab.path, to: newPath, name: newPath.split('/').pop() || name });
        // Move the language-server document with the tab, or the renamed file
        // keeps publishing diagnostics under a path that no longer exists.
        onTabRenamed?.(tab.path, newPath, tab.content);
      }

      await refreshRoot();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const deleteNode = async (node: FileNode) => {
    if (!confirm(`Delete "${node.name}"? This cannot be undone.`)) return;
    try {
      await api.remove(node.path);
      dispatch({ type: 'closeTab', path: node.path });
      await refreshRoot();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const dirty = new Set(state.tabs.filter((t) => t.content !== t.savedContent).map((t) => t.path));

  const renderNode = (node: FileNode, depth: number) => {
    const isActive = state.activePath === node.path;
    return (
      <div key={node.path}>
        <div
          className={[
            'tree__row',
            node.isDir ? 'tree__row--dir' : '',
            isActive ? 'tree__row--selected' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ paddingLeft: 8 + depth * 12 }}
          onClick={() => (node.isDir ? toggleDir(node) : onOpenFile(node.path, node.name))}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, node });
          }}
          title={node.path}
        >
          {node.isDir ? (
            <span className={`tree__chevron${node.expanded ? ' tree__chevron--open' : ''}`}>
              <IconChevron size={10} />
            </span>
          ) : (
            <span className="tree__chevron" />
          )}
          <span className="tree__icon" style={{ color: node.isDir ? 'var(--accent)' : 'var(--fg-tertiary)' }}>
            {node.isDir ? <IconFolder size={14} open={node.expanded} /> : <IconFileCode size={14} />}
          </span>
          <span className="tree__name">{node.name}</span>
          {!node.isDir && dirty.has(node.path) && <span className="tree__dirty" />}
        </div>
        {node.isDir && node.expanded && node.children?.map((c) => renderNode(c, depth + 1))}
      </div>
    );
  };

  const menuParent = menu?.node
    ? menu.node.isDir
      ? menu.node.path
      : menu.node.path.includes('/')
        ? menu.node.path.slice(0, menu.node.path.lastIndexOf('/'))
        : ''
    : '';

  return (
    <>
      <div className="sidebar__header">
        <span>Explorer</span>
        <div className="sidebar__actions">
          <button className="iconbtn" title="New file" onClick={() => createFile('')}>
            <IconNewFile size={14} />
          </button>
          <button className="iconbtn" title="New folder" onClick={() => createFolder('')}>
            <IconNewFolder size={14} />
          </button>
          <button className="iconbtn" title="Refresh" onClick={refreshRoot}>
            <IconRefresh size={14} />
          </button>
        </div>
      </div>

      <div className="sidebar__scroll">
        {state.tree.length === 0 ? (
          <div className="empty">
            Workspace is empty.
            <br />
            Create a file to get started.
          </div>
        ) : (
          <div className="tree">{state.tree.map((n) => renderNode(n, 0))}</div>
        )}
      </div>

      {menu && (
        <div
          className="ctxmenu"
          style={{
            left: Math.max(8, Math.min(menu.x, window.innerWidth - 190)),
            top: Math.max(8, Math.min(menu.y, window.innerHeight - 180)),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button className="ctxmenu__item" onClick={() => { createFile(menuParent); setMenu(null); }}>
            New File
          </button>
          <button className="ctxmenu__item" onClick={() => { createFolder(menuParent); setMenu(null); }}>
            New Folder
          </button>
          {menu.node && (
            <>
              <div className="ctxmenu__sep" />
              <button className="ctxmenu__item" onClick={() => { renameNode(menu.node!); setMenu(null); }}>
                Rename
              </button>
              <button
                className="ctxmenu__item ctxmenu__item--danger"
                onClick={() => { deleteNode(menu.node!); setMenu(null); }}
              >
                Delete
              </button>
            </>
          )}
          <div className="ctxmenu__sep" />
          <button className="ctxmenu__item" onClick={() => { refreshRoot(); setMenu(null); }}>
            Refresh
          </button>
        </div>
      )}
    </>
  );
}
