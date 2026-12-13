import { useCallback, useEffect, useState } from 'react';
import { api, type FsEntry } from '../lib/api';
import { useIde, type FileNode } from '../state/ide';
import { Codicon, IconFileCode, IconFolder } from './icons';

interface Props {
  onOpenFile: (path: string, name: string) => void;
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  onTabRenamed?: (from: string, to: string, content: string) => void;
}

function toNode(e: FsEntry): FileNode {
  return { name: e.name, path: e.path, isDir: e.isDir, children: e.isDir ? [] : undefined, expanded: false };
}

function fileIconColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.mt') || lower.endsWith('.matrix') || lower === 'magic') return '#519ABA';
  if (lower.endsWith('.html')) return '#E37933';
  if (lower.endsWith('.json')) return '#CBCB41';
  if (lower.endsWith('.md')) return '#519ABA';
  return 'var(--fg-secondary)';
}

export function Explorer({ onOpenFile, onToast, onTabRenamed }: Props) {
  const { state, dispatch } = useIde();
  const [menu, setMenu] = useState<{ x: number; y: number; node: FileNode | null } | null>(null);
  const [sectionOpen, setSectionOpen] = useState(true);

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

  const collapseAll = () => {
    for (const n of state.tree) {
      if (n.isDir && n.expanded) {
        dispatch({ type: 'setExpanded', path: n.path, expanded: false });
      }
    }
  };

  const createFile = useCallback(
    async (parent: string) => {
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
    },
    [refreshRoot, onOpenFile, onToast]
  );

  const createFolder = useCallback(
    async (parent: string) => {
      const name = prompt('New folder name');
      if (!name) return;
      try {
        await api.mkdir(parent ? `${parent}/${name}` : name);
        await refreshRoot();
      } catch (err) {
        onToast((err as Error).message, 'error');
      }
    },
    [refreshRoot, onToast]
  );

  useEffect(() => {
    const onNewFile = () => void createFile('');
    const onNewFolder = () => void createFolder('');
    window.addEventListener('spid3r:explorer-new-file', onNewFile);
    window.addEventListener('spid3r:explorer-new-folder', onNewFolder);
    return () => {
      window.removeEventListener('spid3r:explorer-new-file', onNewFile);
      window.removeEventListener('spid3r:explorer-new-folder', onNewFolder);
    };
  }, [createFile, createFolder]);

  const renameNode = async (node: FileNode) => {
    const name = prompt('Rename to', node.name);
    if (!name || name === node.name) return;
    const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
    const to = parent ? `${parent}/${name}` : name;
    try {
      await api.rename(node.path, to);

      const prefix = node.path + '/';
      const affected = state.tabs.filter((t) => t.path === node.path || t.path.startsWith(prefix));
      for (const tab of affected) {
        const newPath = to + tab.path.slice(node.path.length);
        dispatch({ type: 'renameTab', from: tab.path, to: newPath, name: newPath.split('/').pop() || name });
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
  const workspaceName = (state.rootPath || 'workspace').split(/[/\\]/).filter(Boolean).pop() || 'workspace';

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
              <Codicon name="chevron-right" size={14} />
            </span>
          ) : (
            <span className="tree__chevron" />
          )}
          <span className="tree__icon" style={{ color: node.isDir ? 'var(--fg-secondary)' : fileIconColor(node.name) }}>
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
      </div>

      <div className="sidebar__section" onClick={() => setSectionOpen((v) => !v)}>
        <span className="sidebar__section-chevron">
          <Codicon name={sectionOpen ? 'chevron-down' : 'chevron-right'} size={14} />
        </span>
        <span className="sidebar__section-title">{workspaceName}</span>
        <div className="sidebar__actions" onClick={(e) => e.stopPropagation()}>
          <button type="button" className="iconbtn" title="New File…" onClick={() => void createFile('')}>
            <Codicon name="new-file" size={14} />
          </button>
          <button type="button" className="iconbtn" title="New Folder…" onClick={() => void createFolder('')}>
            <Codicon name="new-folder" size={14} />
          </button>
          <button type="button" className="iconbtn" title="Refresh Explorer" onClick={() => void refreshRoot()}>
            <Codicon name="refresh" size={14} />
          </button>
          <button type="button" className="iconbtn" title="Collapse Folders in Explorer" onClick={collapseAll}>
            <Codicon name="collapse-all" size={14} />
          </button>
        </div>
      </div>

      {sectionOpen && (
        <div className="sidebar__scroll">
          {state.tree.length === 0 ? (
            <div className="empty">
              Workspace is empty.
              <br />
              Create a file to get started.
            </div>
          ) : (
            <div className="tree" tabIndex={0}>
              {state.tree.map((n) => renderNode(n, 0))}
            </div>
          )}
        </div>
      )}

      {menu && (
        <div
          className="ctxmenu menu"
          style={{
            position: 'fixed',
            left: Math.max(8, Math.min(menu.x, window.innerWidth - 200)),
            top: Math.max(8, Math.min(menu.y, window.innerHeight - 200)),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button className="ctxmenu__item menu__item" onClick={() => { void createFile(menuParent); setMenu(null); }}>
            <span className="menu__check" />
            <span className="menu__label">New File</span>
          </button>
          <button className="ctxmenu__item menu__item" onClick={() => { void createFolder(menuParent); setMenu(null); }}>
            <span className="menu__check" />
            <span className="menu__label">New Folder</span>
          </button>
          {menu.node && (
            <>
              <div className="ctxmenu__sep menu__sep" />
              <button className="ctxmenu__item menu__item" onClick={() => { void renameNode(menu.node!); setMenu(null); }}>
                <span className="menu__check" />
                <span className="menu__label">Rename</span>
              </button>
              <button
                className="ctxmenu__item menu__item ctxmenu__item--danger"
                onClick={() => { void deleteNode(menu.node!); setMenu(null); }}
              >
                <span className="menu__check" />
                <span className="menu__label">Delete</span>
              </button>
            </>
          )}
          <div className="ctxmenu__sep menu__sep" />
          <button className="ctxmenu__item menu__item" onClick={() => { void refreshRoot(); setMenu(null); }}>
            <span className="menu__check" />
            <span className="menu__label">Refresh</span>
          </button>
        </div>
      )}
    </>
  );
}
