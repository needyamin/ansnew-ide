import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type FsEntry } from '../lib/api';
import { useIde, type FileNode } from '../state/ide';
import { Codicon, IconFileCode, IconFolder } from './icons';

export interface ExplorerConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
}

interface Props {
  onOpenFile: (path: string, name: string) => void;
  onToast: (msg: string, kind?: 'info' | 'error' | 'success') => void;
  onTabRenamed?: (from: string, to: string, content: string) => void;
  onTabsDeleted?: (paths: string[]) => void;
  onRequestConfirm?: (req: ExplorerConfirmRequest) => void;
  gitStatusMap?: Record<string, string>;
}

type InlineEditState = {
  kind: 'new-file' | 'new-folder' | 'rename';
  parentPath: string;
  targetPath?: string;
  value: string;
};

function toNode(e: FsEntry): FileNode {
  return { name: e.name, path: e.path, isDir: e.isDir, children: e.isDir ? [] : undefined, expanded: false };
}

function collectExpandedPaths(nodes: FileNode[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.isDir && n.expanded) {
      out.add(n.path);
      if (n.children) collectExpandedPaths(n.children, out);
    }
  }
  return out;
}

function attachExpandedChildren(nodes: FileNode[], childMap: Map<string, FileNode[]>): FileNode[] {
  return nodes.map((n) => {
    if (!n.isDir) return n;
    const loaded = childMap.get(n.path);
    if (!loaded) return n;
    return {
      ...n,
      expanded: true,
      children: attachExpandedChildren(loaded, childMap),
    };
  });
}

function flattenVisibleTree(nodes: FileNode[]): FileNode[] {
  const out: FileNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.isDir && n.expanded && n.children) {
      out.push(...flattenVisibleTree(n.children));
    }
  }
  return out;
}

function fileIconColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.mt') || lower.endsWith('.matrix') || lower === 'magic') return '#519ABA';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return '#3178C6';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.jsx')) return '#F1E05A';
  if (lower.endsWith('.html')) return '#E37933';
  if (lower.endsWith('.json')) return '#CBCB41';
  if (lower.endsWith('.css') || lower.endsWith('.scss')) return '#42A5F5';
  if (lower.endsWith('.md')) return '#519ABA';
  return 'var(--fg-secondary)';
}

function clampMenuPos(x: number, y: number, w = 220, h = 280): { left: number; top: number } {
  return {
    left: Math.max(8, Math.min(x, window.innerWidth - w)),
    top: Math.max(8, Math.min(y, window.innerHeight - h)),
  };
}

export function Explorer({ onOpenFile, onToast, onTabRenamed, onTabsDeleted, onRequestConfirm, gitStatusMap }: Props) {
  const { state, dispatch } = useIde();
  const [menu, setMenu] = useState<{ x: number; y: number; node: FileNode | null } | null>(null);
  const [sectionOpen, setSectionOpen] = useState(true);
  const [showHidden, setShowHidden] = useState(false);
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef(state.tree);
  treeRef.current = state.tree;
  const stateRef = useRef(state);
  stateRef.current = state;
  /**
   * A refresh started before a workspace switch can resolve after the new
   * workspace's tree has landed; without a sequence check it would overwrite
   * the new tree with the old workspace's files.
   */
  const refreshSeqRef = useRef(0);

  const refreshRoot = useCallback(
    async (hiddenOverride?: boolean, extraExpand?: string[]) => {
      const seq = ++refreshSeqRef.current;
      const hidden = hiddenOverride ?? showHidden;
      try {
        const expandedSet = collectExpandedPaths(treeRef.current);
        for (const p of extraExpand || []) {
          if (p) expandedSet.add(p);
        }
        const rootRes = await api.listDir('.', hidden);
        if (seq !== refreshSeqRef.current) return;
        const rootNodes = rootRes.items.map(toNode);
        const childMap = new Map<string, FileNode[]>();

        // Walk expanded directories level-by-level so folders deleted on disk are
        // skipped instead of triggering 400/404 requests.
        let levelDirs = rootNodes.filter((n) => n.isDir && expandedSet.has(n.path));
        while (levelDirs.length > 0) {
          const nextLevelDirs: FileNode[] = [];
          await Promise.all(
            levelDirs.map(async (dirNode) => {
              try {
                const childRes = await api.listDir(dirNode.path, hidden);
                const childNodes = childRes.items.map(toNode);
                childMap.set(dirNode.path, childNodes);
                for (const c of childNodes) {
                  if (c.isDir && expandedSet.has(c.path)) nextLevelDirs.push(c);
                }
              } catch {
                /* folder disappeared between root listDir and child listDir */
              }
            })
          );
          levelDirs = nextLevelDirs;
        }

        if (seq !== refreshSeqRef.current) return;
        const mergedTree = attachExpandedChildren(rootNodes, childMap);
        dispatch({ type: 'setTree', tree: mergedTree, rootPath: rootRes.path });
      } catch (err) {
        if (seq === refreshSeqRef.current) onToast(`Could not read workspace: ${(err as Error).message}`, 'error');
      }
    },
    [dispatch, onToast, showHidden]
  );

  useEffect(() => {
    void refreshRoot();
    return () => {
      // Unmounting (e.g. switching to another sidebar view or workspace) must
      // cancel this refresh: a late listing from the old workspace would
      // otherwise repopulate the shared tree after the new workspace loaded.
      refreshSeqRef.current += 1;
    };
  }, [refreshRoot]);

  useEffect(() => {
    const onChanged = () => void refreshRoot();
    window.addEventListener('spid3r:fs-changed', onChanged);
    window.addEventListener('spid3r:workspace-switched', onChanged);
    return () => {
      window.removeEventListener('spid3r:fs-changed', onChanged);
      window.removeEventListener('spid3r:workspace-switched', onChanged);
    };
  }, [refreshRoot]);

  useEffect(() => {
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  useEffect(() => {
    if (!inlineEdit) return;
    const raf = requestAnimationFrame(() => {
      const el = inlineInputRef.current;
      if (!el) return;
      el.focus();
      if (inlineEdit.kind === 'rename') {
        const dot = inlineEdit.value.lastIndexOf('.');
        el.setSelectionRange(0, dot > 0 ? dot : inlineEdit.value.length);
      } else {
        el.select();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [inlineEdit?.kind, inlineEdit?.targetPath, inlineEdit?.parentPath]);

  const toggleDir = useCallback(
    async (node: FileNode, forceExpand?: boolean) => {
      if (!node.isDir) return;
      const expand = forceExpand ?? !node.expanded;
      if (!expand) {
        dispatch({ type: 'setExpanded', path: node.path, expanded: false });
        return;
      }
      try {
        const res = await api.listDir(node.path, showHidden);
        dispatch({ type: 'setExpanded', path: node.path, expanded: true, children: res.items.map(toNode) });
      } catch (err) {
        onToast(`Could not open folder: ${(err as Error).message}`, 'error');
      }
    },
    [dispatch, onToast, showHidden]
  );

  const collapseAll = () => {
    for (const p of collectExpandedPaths(state.tree)) {
      dispatch({ type: 'setExpanded', path: p, expanded: false });
    }
  };

  const beginInlineCreate = useCallback(
    async (kind: 'new-file' | 'new-folder', parentPath: string) => {
      setSectionOpen(true);
      if (parentPath) {
        const parentNode = flattenVisibleTree(treeRef.current).find((n) => n.path === parentPath);
        if (parentNode && parentNode.isDir && !parentNode.expanded) {
          await toggleDir(parentNode, true);
        } else {
          await refreshRoot(undefined, [parentPath]);
        }
      }
      setInlineEdit({ kind, parentPath, value: '' });
    },
    [refreshRoot, toggleDir]
  );

  const beginInlineRename = useCallback((node: FileNode) => {
    const parentPath = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
    setInlineEdit({ kind: 'rename', parentPath, targetPath: node.path, value: node.name });
  }, []);

  useEffect(() => {
    const onNewFile = () => void beginInlineCreate('new-file', '');
    const onNewFolder = () => void beginInlineCreate('new-folder', '');
    window.addEventListener('spid3r:explorer-new-file', onNewFile);
    window.addEventListener('spid3r:explorer-new-folder', onNewFolder);
    return () => {
      window.removeEventListener('spid3r:explorer-new-file', onNewFile);
      window.removeEventListener('spid3r:explorer-new-folder', onNewFolder);
    };
  }, [beginInlineCreate]);

  const checkNameCollision = async (parentPath: string, candidateName: string, excludePath?: string): Promise<boolean> => {
    try {
      const listing = await api.listDir(parentPath || '.', true);
      return listing.items.some(
        (item) => item.name.toLowerCase() === candidateName.toLowerCase() && item.path !== excludePath
      );
    } catch {
      return false;
    }
  };

  const commitInlineEdit = async () => {
    const edit = inlineEdit;
    if (!edit) return;
    const rawName = edit.value.trim();
    if (!rawName) {
      setInlineEdit(null);
      return;
    }
    if (rawName === '.' || rawName === '..' || rawName.includes('/') || rawName.includes('\\')) {
      onToast('Invalid file or folder name.', 'error');
      return;
    }

    const nextPath = edit.parentPath ? `${edit.parentPath}/${rawName}` : rawName;

    if (edit.kind === 'rename') {
      if (!edit.targetPath || nextPath === edit.targetPath) {
        setInlineEdit(null);
        return;
      }
      if (await checkNameCollision(edit.parentPath, rawName, edit.targetPath)) {
        onToast(`"${rawName}" already exists in this folder.`, 'error');
        return;
      }
      setInlineEdit(null);
      try {
        await api.rename(edit.targetPath, nextPath);
        const prefix = edit.targetPath + '/';
        const affected = stateRef.current.tabs.filter((t) => t.path === edit.targetPath || t.path.startsWith(prefix));
        for (const tab of affected) {
          const newTabPath = nextPath + tab.path.slice(edit.targetPath.length);
          dispatch({
            type: 'renameTab',
            from: tab.path,
            to: newTabPath,
            name: newTabPath.split('/').pop() || rawName,
          });
          onTabRenamed?.(tab.path, newTabPath, tab.content);
        }
        window.dispatchEvent(new Event('spid3r:fs-changed'));
        await refreshRoot(undefined, edit.parentPath ? [edit.parentPath] : undefined);
      } catch (err) {
        onToast((err as Error).message, 'error');
      }
      return;
    }

    if (await checkNameCollision(edit.parentPath, rawName)) {
      onToast(`"${rawName}" already exists and was not overwritten.`, 'error');
      return;
    }

    setInlineEdit(null);
    try {
      if (edit.kind === 'new-file') {
        await api.writeFile(nextPath, '');
        window.dispatchEvent(new Event('spid3r:fs-changed'));
        await refreshRoot(undefined, edit.parentPath ? [edit.parentPath] : undefined);
        onOpenFile(nextPath, rawName);
      } else {
        await api.mkdir(nextPath);
        window.dispatchEvent(new Event('spid3r:fs-changed'));
        await refreshRoot(undefined, [edit.parentPath, nextPath].filter(Boolean));
      }
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const executeDeleteNode = async (node: FileNode) => {
    try {
      await api.remove(node.path);
      const prefix = node.path + '/';
      const affected = stateRef.current.tabs
        .filter((t) => t.path === node.path || t.path.startsWith(prefix))
        .map((t) => t.path);
      if (affected.length > 0) {
        onTabsDeleted?.(affected);
        dispatch({ type: 'closeTabs', paths: affected });
      }
      if (node.isDir) {
        dispatch({ type: 'setExpanded', path: node.path, expanded: false });
      }
      await refreshRoot();
      window.dispatchEvent(new Event('spid3r:fs-changed'));
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const deleteNode = (node: FileNode) => {
    const prefix = node.path + '/';
    const openCount = stateRef.current.tabs.filter((t) => t.path === node.path || t.path.startsWith(prefix)).length;
    const message = node.isDir
      ? `Delete folder "${node.name}" and its contents?${openCount > 0 ? ` ${openCount} open tab(s) inside will be closed.` : ''}`
      : `Delete "${node.name}"? This cannot be undone.`;
    if (onRequestConfirm) {
      onRequestConfirm({
        title: node.isDir ? 'Delete Folder' : 'Delete File',
        message,
        confirmLabel: 'Delete',
        danger: true,
        onConfirm: () => executeDeleteNode(node),
      });
    } else {
      void executeDeleteNode(node);
    }
  };

  const duplicateNode = async (node: FileNode) => {
    if (node.isDir) return;
    const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
    const dot = node.name.lastIndexOf('.');
    const stem = dot > 0 ? node.name.slice(0, dot) : node.name;
    const ext = dot > 0 ? node.name.slice(dot) : '';
    try {
      const listing = await api.listDir(parent || '.', true);
      const existing = new Set(listing.items.map((i) => i.name.toLowerCase()));
      let candidate = `${stem} copy${ext}`;
      let idx = 2;
      while (existing.has(candidate.toLowerCase())) {
        candidate = `${stem} copy ${idx}${ext}`;
        idx += 1;
      }
      const nextPath = parent ? `${parent}/${candidate}` : candidate;
      const res = await api.readFile(node.path);
      await api.writeFile(nextPath, res.content);
      window.dispatchEvent(new Event('spid3r:fs-changed'));
      await refreshRoot(undefined, parent ? [parent] : undefined);
      onOpenFile(nextPath, candidate);
    } catch (err) {
      onToast(`Duplicate failed: ${(err as Error).message}`, 'error');
    }
  };

  const copyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      onToast(`Copied ${label}: ${value}`, 'success');
    } catch {
      onToast(`Clipboard unavailable (${value})`, 'info');
    }
  };

  const revealInOs = async (path: string) => {
    try {
      await api.revealPath(path);
    } catch (err) {
      onToast(`Reveal failed: ${(err as Error).message}`, 'error');
    }
  };

  const handleExternalDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const fileList = Array.from(e.dataTransfer?.files || []);
    if (fileList.length === 0) return;
    let uploaded = 0;
    for (const file of fileList) {
      if (file.size > 2 * 1024 * 1024) {
        onToast(`Skipped "${file.name}" (> 2 MB limit).`, 'error');
        continue;
      }
      if (await checkNameCollision('', file.name)) {
        onToast(`Skipped "${file.name}" — file already exists.`, 'error');
        continue;
      }
      try {
        const text = await file.text();
        if (text.includes('\0')) {
          onToast(`Skipped binary file "${file.name}".`, 'error');
          continue;
        }
        await api.writeFile(file.name, text);
        uploaded += 1;
      } catch (err) {
        onToast(`Upload failed (${file.name}): ${(err as Error).message}`, 'error');
      }
    }
    if (uploaded > 0) {
      window.dispatchEvent(new Event('spid3r:fs-changed'));
      await refreshRoot();
      onToast(`Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'} to workspace`, 'success');
    }
  };

  const visibleNodes = useMemo(() => flattenVisibleTree(state.tree), [state.tree]);

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (inlineEdit || visibleNodes.length === 0) return;
    const currentIdx = focusedPath ? visibleNodes.findIndex((n) => n.path === focusedPath) : -1;
    const current = currentIdx >= 0 ? visibleNodes[currentIdx] : visibleNodes[0];

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = visibleNodes[Math.min(visibleNodes.length - 1, currentIdx + 1)];
      if (next) setFocusedPath(next.path);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = visibleNodes[Math.max(0, currentIdx <= 0 ? 0 : currentIdx - 1)];
      if (prev) setFocusedPath(prev.path);
    } else if (e.key === 'ArrowRight' && current?.isDir && !current.expanded) {
      e.preventDefault();
      void toggleDir(current, true);
    } else if (e.key === 'ArrowLeft' && current?.isDir && current.expanded) {
      e.preventDefault();
      void toggleDir(current, false);
    } else if (e.key === 'Enter' && current) {
      e.preventDefault();
      if (current.isDir) void toggleDir(current);
      else onOpenFile(current.path, current.name);
    } else if (e.key === 'F2' && current) {
      e.preventDefault();
      beginInlineRename(current);
    } else if (e.key === 'Delete' && current) {
      e.preventDefault();
      deleteNode(current);
    }
  };

  const dirty = new Set(state.tabs.filter((t) => t.content !== t.savedContent).map((t) => t.path));
  const workspaceName = (state.rootPath || 'workspace').split(/[/\\]/).filter(Boolean).pop() || 'workspace';

  const renderInlineInputRow = (depth: number) => {
    if (!inlineEdit) return null;
    return (
      <div className="tree__row tree__row--editing" style={{ paddingLeft: 8 + depth * 12 }}>
        <span className="tree__chevron" />
        <span className="tree__icon">
          {inlineEdit.kind === 'new-folder' ? (
            <IconFolder size={14} open={false} />
          ) : (
            <IconFileCode size={14} />
          )}
        </span>
        <input
          ref={inlineInputRef}
          className="tree__inline-input"
          data-testid="explorer-inline-input"
          value={inlineEdit.value}
          placeholder={inlineEdit.kind === 'new-folder' ? 'folder-name' : 'file.matrix'}
          onChange={(e) => setInlineEdit((prev) => (prev ? { ...prev, value: e.target.value } : null))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void commitInlineEdit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setInlineEdit(null);
            }
          }}
          onBlur={() => setInlineEdit(null)}
        />
      </div>
    );
  };

  const renderNode = (node: FileNode, depth: number) => {
    const isActive = state.activePath === node.path;
    const isFocused = focusedPath === node.path;
    const isRenaming = inlineEdit?.kind === 'rename' && inlineEdit.targetPath === node.path;
    const showNewChildInput =
      node.isDir &&
      node.expanded &&
      inlineEdit &&
      (inlineEdit.kind === 'new-file' || inlineEdit.kind === 'new-folder') &&
      inlineEdit.parentPath === node.path;

    return (
      <div key={node.path}>
        <div
          className={[
            'tree__row',
            node.isDir ? 'tree__row--dir' : '',
            isActive ? 'tree__row--selected' : '',
            isFocused ? 'tree__row--focused' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ paddingLeft: 8 + depth * 12 }}
          draggable={!node.isDir && !isRenaming}
          onDragStart={(e) => {
            if (node.isDir || isRenaming) {
              e.preventDefault();
              return;
            }
            e.dataTransfer.effectAllowed = 'copy';
            e.dataTransfer.setData('application/x-spid3r-file', node.path);
            e.dataTransfer.setData('text/plain', node.path);
          }}
          onClick={() => {
            setFocusedPath(node.path);
            if (node.isDir) void toggleDir(node);
            else onOpenFile(node.path, node.name);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setFocusedPath(node.path);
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
          {isRenaming ? (
            <input
              ref={inlineInputRef}
              className="tree__inline-input"
              data-testid="explorer-inline-input"
              value={inlineEdit.value}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setInlineEdit((prev) => (prev ? { ...prev, value: e.target.value } : null))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void commitInlineEdit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setInlineEdit(null);
                }
              }}
              onBlur={() => setInlineEdit(null)}
            />
          ) : (
            <>
              <span className="tree__name">{node.name}</span>
              {!node.isDir && dirty.has(node.path) && <span className="tree__dirty" />}
              {!node.isDir && gitStatusMap?.[node.path] && (
                <span
                  className={`explorer__git-badge explorer__git-badge--${gitStatusMap[node.path].toLowerCase()}`}
                  title={`Git status: ${gitStatusMap[node.path]}`}
                >
                  {gitStatusMap[node.path]}
                </span>
              )}
            </>
          )}
        </div>
        {showNewChildInput && renderInlineInputRow(depth + 1)}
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

  const showRootNewInput =
    inlineEdit && (inlineEdit.kind === 'new-file' || inlineEdit.kind === 'new-folder') && inlineEdit.parentPath === '';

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
          <button
            type="button"
            className="iconbtn"
            title="New File…"
            onClick={() => void beginInlineCreate('new-file', '')}
          >
            <Codicon name="new-file" size={14} />
          </button>
          <button
            type="button"
            className="iconbtn"
            title="New Folder…"
            onClick={() => void beginInlineCreate('new-folder', '')}
          >
            <Codicon name="new-folder" size={14} />
          </button>
          <button
            type="button"
            className={`iconbtn${showHidden ? ' is-active' : ''}`}
            data-testid="explorer-toggle-hidden"
            title={showHidden ? 'Hide Dotfiles (.env, .gitignore)' : 'Show Dotfiles (.env, .gitignore)'}
            onClick={() => {
              const next = !showHidden;
              setShowHidden(next);
              void refreshRoot(next);
            }}
          >
            <Codicon name={showHidden ? 'eye' : 'eye-closed'} size={14} />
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
        <div
          className={`sidebar__scroll${dragOver ? ' sidebar__scroll--drop' : ''}`}
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes('Files')) {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => void handleExternalDrop(e)}
        >
          {state.tree.length === 0 && !showRootNewInput ? (
            <div className="empty">
              Workspace is empty.
              <br />
              Create or drop a file to get started.
            </div>
          ) : (
            <div className="tree" tabIndex={0} onKeyDown={handleTreeKeyDown}>
              {showRootNewInput && renderInlineInputRow(0)}
              {state.tree.map((n) => renderNode(n, 0))}
            </div>
          )}
        </div>
      )}

      {menu && (
        <div
          className="ctxmenu menu"
          data-testid="explorer-context-menu"
          style={{
            position: 'fixed',
            ...clampMenuPos(menu.x, menu.y),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="ctxmenu__item menu__item"
            onClick={() => {
              void beginInlineCreate('new-file', menuParent);
              setMenu(null);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">New File</span>
          </button>
          <button
            className="ctxmenu__item menu__item"
            onClick={() => {
              void beginInlineCreate('new-folder', menuParent);
              setMenu(null);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">New Folder</span>
          </button>
          {menu.node && (
            <>
              <div className="ctxmenu__sep menu__sep" />
              <button
                className="ctxmenu__item menu__item"
                onClick={() => {
                  beginInlineRename(menu.node!);
                  setMenu(null);
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Rename</span>
              </button>
              {!menu.node.isDir && (
                <button
                  className="ctxmenu__item menu__item"
                  onClick={() => {
                    void duplicateNode(menu.node!);
                    setMenu(null);
                  }}
                >
                  <span className="menu__check" />
                  <span className="menu__label">Duplicate</span>
                </button>
              )}
              <button
                className="ctxmenu__item menu__item"
                onClick={() => {
                  void copyText(menu.node!.path, 'relative path');
                  setMenu(null);
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Copy Relative Path</span>
              </button>
              <button
                className="ctxmenu__item menu__item"
                onClick={() => {
                  const full = state.rootPath ? `${state.rootPath.replace(/[\\/]+$/, '')}/${menu.node!.path}` : menu.node!.path;
                  void copyText(full, 'full path');
                  setMenu(null);
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Copy Full Path</span>
              </button>
              <button
                className="ctxmenu__item menu__item"
                onClick={() => {
                  void revealInOs(menu.node!.path);
                  setMenu(null);
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Reveal in File Explorer</span>
              </button>
              <button
                className="ctxmenu__item menu__item ctxmenu__item--danger"
                onClick={() => {
                  const n = menu.node!;
                  setMenu(null);
                  deleteNode(n);
                }}
              >
                <span className="menu__check" />
                <span className="menu__label">Delete</span>
              </button>
            </>
          )}
          <div className="ctxmenu__sep menu__sep" />
          <button
            className="ctxmenu__item menu__item"
            onClick={() => {
              void refreshRoot();
              setMenu(null);
            }}
          >
            <span className="menu__check" />
            <span className="menu__label">Refresh</span>
          </button>
        </div>
      )}
    </>
  );
}
