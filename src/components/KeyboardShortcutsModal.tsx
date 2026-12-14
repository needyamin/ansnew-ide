import { useEffect, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '../lib/useFocusTrap';
import { Codicon } from './icons';

interface Props {
  onClose: () => void;
}

interface ShortcutItem {
  category: 'Navigation' | 'Editor' | 'View & Panels' | 'Run & Debug' | 'AI Assistant' | 'Ecosystem';
  command: string;
  keys: string;
}

const SHORTCUTS: ShortcutItem[] = [
  { category: 'Navigation', command: 'Quick Open (Go to File)', keys: 'Ctrl+P' },
  { category: 'Navigation', command: 'Open File (Quick Open)', keys: 'Ctrl+O' },
  { category: 'Navigation', command: 'Command Palette', keys: 'Ctrl+Shift+P' },
  { category: 'Navigation', command: 'Search Across Workspace', keys: 'Ctrl+Shift+F' },
  { category: 'Navigation', command: 'Focus Explorer', keys: 'Ctrl+Shift+E' },
  { category: 'Navigation', command: 'Focus Source Control (Git)', keys: 'Ctrl+Shift+G' },
  { category: 'Navigation', command: 'Go to Line / Column', keys: 'Ctrl+G' },
  { category: 'Navigation', command: 'Go to Symbol in Editor', keys: 'Ctrl+Shift+O' },
  { category: 'Navigation', command: 'Go to Definition', keys: 'F12' },

  { category: 'Editor', command: 'Save File', keys: 'Ctrl+S' },
  { category: 'Editor', command: 'Save File As', keys: 'Ctrl+Shift+S' },
  { category: 'Editor', command: 'Format Document', keys: 'Shift+Alt+F' },
  { category: 'Editor', command: 'Toggle Word Wrap', keys: 'Alt+Z' },
  { category: 'Editor', command: 'Open Settings', keys: 'Ctrl+,' },
  { category: 'Editor', command: 'Find in File', keys: 'Ctrl+F' },
  { category: 'Editor', command: 'Replace in File', keys: 'Ctrl+H' },
  { category: 'Editor', command: 'Toggle Line Comment', keys: 'Ctrl+/' },
  { category: 'Editor', command: 'Quick Fix / Code Actions', keys: 'Ctrl+.' },
  { category: 'Editor', command: 'Copy Line Up / Down', keys: 'Shift+Alt+Up / Down' },
  { category: 'Editor', command: 'Move Line Up / Down', keys: 'Alt+Up / Down' },
  { category: 'Editor', command: 'Add Cursor Above / Below', keys: 'Ctrl+Alt+Up / Down' },

  { category: 'View & Panels', command: 'Toggle Primary Sidebar', keys: 'Ctrl+B' },
  { category: 'View & Panels', command: 'Toggle Bottom Panel', keys: 'Ctrl+J' },
  { category: 'View & Panels', command: 'Focus Terminal', keys: 'Ctrl+`' },
  { category: 'View & Panels', command: 'Open Problems Panel', keys: 'Ctrl+Shift+M' },

  { category: 'Run & Debug', command: 'Run Active File', keys: 'F5' },
  { category: 'Run & Debug', command: 'Stop Running Program', keys: 'Shift+F5' },
  { category: 'Run & Debug', command: 'Build Native Binary', keys: 'Ctrl+Shift+B' },
  { category: 'Run & Debug', command: 'Show Run & Debug View', keys: 'Ctrl+Shift+D' },

  { category: 'AI Assistant', command: 'Toggle AI Chat Sidebar', keys: 'Ctrl+Alt+I' },
  { category: 'AI Assistant', command: 'Accept Ghost Inline Completion', keys: 'Tab' },
  { category: 'AI Assistant', command: 'Mention Workspace Files in Chat', keys: '@' },

  { category: 'Ecosystem', command: 'New Ecosystem Project Wizard', keys: 'Ctrl+Alt+N' },
];

export function KeyboardShortcutsModal({ onClose }: Props) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(dialogRef);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SHORTCUTS;
    return SHORTCUTS.filter(
      (s) =>
        s.command.toLowerCase().includes(q) ||
        s.keys.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q)
    );
  }, [query]);

  return (
    <div
      className="scrim"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard Shortcuts"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="modal modal--hub" onMouseDown={(e) => e.stopPropagation()} data-testid="shortcuts-modal">
        <div className="modal__head">
          <div>
            <div className="modal__title">Keyboard Shortcuts</div>
            <div className="modal__sub">Spid3r Studio keybindings across Editor, Navigation, AI, and Ecosystem.</div>
          </div>
          <button className="mini" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="modal__body">
          <div style={{ marginBottom: 12 }}>
            <input
              ref={inputRef}
              className="vsinput"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter shortcuts by command, keybinding, or category…"
              aria-label="Filter keyboard shortcuts"
            />
          </div>

          {filtered.length === 0 ? (
            <div className="empty">No keyboard shortcuts match &ldquo;{query}&rdquo;.</div>
          ) : (
            <table className="shortcuts-table">
              <thead>
                <tr>
                  <th>Command</th>
                  <th>Category</th>
                  <th style={{ textAlign: 'right' }}>Keybinding</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => (
                  <tr key={`${item.category}:${item.command}`}>
                    <td>
                      <span className="shortcuts-table__cmd">{item.command}</span>
                    </td>
                    <td>
                      <span className="shortcuts-table__cat">
                        <Codicon name="symbol-key" size={12} />
                        {item.category}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <kbd className="shortcuts-table__kbd">{item.keys}</kbd>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="modal__foot">
          <span className="modal__path">{filtered.length} shortcut{filtered.length === 1 ? '' : 's'} shown</span>
        </div>
      </div>
    </div>
  );
}
