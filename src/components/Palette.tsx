import { useEffect, useMemo, useRef, useState } from 'react';

export interface Command {
  id: string;
  title: string;
  group?: string;
  detail?: string;
  run: () => void;
}

interface Props {
  mode: 'commands' | 'files';
  initialQuery?: string;
  commands: Command[];
  files: Array<{ path: string; name: string }>;
  onOpenFile: (path: string, name: string) => void;
  onClose: () => void;
}

function score(query: string, target: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = target.toLowerCase();

  if (t.startsWith(q)) return 1000 - t.length;
  const idx = t.indexOf(q);
  if (idx !== -1) return 600 - idx - t.length * 0.1;

  let ti = 0;
  let hits = 0;
  let lastIdx = -1;
  let boundaryBonus = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return 0;
    if (found === lastIdx + 1) hits += 2;
    if (found === 0 || '/\\ ._-'.includes(t[found - 1])) boundaryBonus += 4;
    lastIdx = found;
    ti = found + 1;
  }
  return 100 + hits + boundaryBonus - t.length * 0.05;
}

function isShortcutDetail(detail: string): boolean {
  return /\b(Ctrl|Shift|Alt)\b/.test(detail) || /^F\d+$/.test(detail.trim());
}

export function Palette({ mode, initialQuery = '', commands, files, onOpenFile, onClose }: Props) {
  const [query, setQuery] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery, mode]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const items = useMemo(() => {
    if (mode === 'commands') {
      return commands
        .map((c) => ({
          key: c.id,
          label: c.title,
          group: c.group,
          detail: c.detail,
          score: score(query, `${c.title} ${c.group || ''}`),
          run: c.run,
        }))
        .filter((i) => i.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 60);
    }
    return files
      .map((f) => ({
        key: f.path,
        label: f.name,
        group: 'files',
        detail: f.path,
        score: score(query, `${f.name} ${f.path}`),
        run: () => {},
      }))
      .filter((i) => i.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 60);
  }, [mode, query, commands, files]);

  useEffect(() => {
    setActive(0);
  }, [query, mode]);

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-idx="${active}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const choose = (idx: number) => {
    const item = items[idx];
    if (!item) return;
    if (mode === 'files') {
      onOpenFile(item.key, item.label);
      onClose();
      return;
    }
    item.run();
    onClose();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, items.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(active);
    }
  };

  let lastGroup = '';

  return (
    <div className="scrim scrim--palette" onMouseDown={onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="palette__input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={mode === 'commands' ? 'Type a command name…' : 'Search files by name…'}
          spellCheck={false}
        />
        <div className="palette__list" ref={listRef}>
          {items.length === 0 && <div className="palette__empty">No matching results</div>}
          {items.map((item, i) => {
            const showGroup = Boolean(item.group && item.group !== lastGroup && mode === 'commands' && i > 0);
            lastGroup = item.group || lastGroup;
            return (
              <div
                key={item.key}
                data-idx={i}
                className={`palette__row${i === active ? ' palette__row--active' : ''}${showGroup ? ' palette__row--group-start' : ''}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(i)}
              >
                <span className="palette__title">{item.label}</span>
                {showGroup && <span className="palette__group">{item.group}</span>}
                {item.detail &&
                  (isShortcutDetail(item.detail) ? (
                    <span className="palette__detail">
                      {item.detail.split('+').map((part, k) => (
                        <kbd key={k}>{part}</kbd>
                      ))}
                    </span>
                  ) : (
                    <span className="palette__detail">{item.detail}</span>
                  ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
