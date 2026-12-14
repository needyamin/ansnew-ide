import { useEffect, useMemo, useRef, useState } from 'react';

export interface Command {
  id: string;
  title: string;
  group?: string;
  detail?: string;
  run: () => void;
}

export interface OutlineSymbol {
  name: string;
  kind: number;
  line: number;
  depth: number;
}

interface Props {
  mode: 'commands' | 'files';
  initialQuery?: string;
  commands: Command[];
  files: Array<{ path: string; name: string }>;
  outline?: OutlineSymbol[];
  hasActiveEditor?: boolean;
  onOpenFile: (path: string, name: string) => void;
  onGoToLine?: (line: number, column?: number) => void;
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

function resolveInitialQuery(mode: 'commands' | 'files', initialQuery: string): string {
  if (initialQuery.startsWith('>') || initialQuery.startsWith(':') || initialQuery.startsWith('@')) {
    return initialQuery;
  }
  if (mode === 'commands') {
    return `>${initialQuery}`;
  }
  return initialQuery;
}

export function Palette({
  mode,
  initialQuery = '',
  commands,
  files,
  outline = [],
  hasActiveEditor = false,
  onOpenFile,
  onGoToLine,
  onClose,
}: Props) {
  const [query, setQuery] = useState(() => resolveInitialQuery(mode, initialQuery));
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setQuery(resolveInitialQuery(mode, initialQuery));
  }, [initialQuery, mode]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    if (el.value.startsWith('>') || el.value.startsWith(':') || el.value.startsWith('@')) {
      el.setSelectionRange(len, len);
    } else {
      el.select();
    }
  }, []);

  const parsed = useMemo(() => {
    if (query.startsWith('>')) {
      return { kind: 'commands' as const, term: query.slice(1).trimStart() };
    }
    if (query.startsWith(':')) {
      return { kind: 'line' as const, term: query.slice(1).trim() };
    }
    if (query.startsWith('@')) {
      return { kind: 'symbols' as const, term: query.slice(1).trimStart() };
    }
    return { kind: mode, term: query };
  }, [query, mode]);

  const items = useMemo(() => {
    if (parsed.kind === 'commands') {
      return commands
        .map((c) => ({
          key: c.id,
          kind: 'command' as const,
          label: c.title,
          group: c.group,
          detail: c.detail,
          score: score(parsed.term, `${c.title} ${c.group || ''}`),
          run: c.run,
        }))
        .filter((i) => i.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 60);
    }

    if (parsed.kind === 'line') {
      if (!hasActiveEditor) return [];
      const m = /^(\d+)(?::(\d+))?$/.exec(parsed.term);
      if (!m) {
        return [
          {
            key: '__line_hint__',
            kind: 'line-hint' as const,
            label: 'Type a line number (e.g. :42 or :42:8) to jump in the active editor',
            group: 'Go to Line',
            detail: undefined,
            score: 1,
            run: () => {},
          },
        ];
      }
      const lineNum = Math.max(1, Number(m[1]));
      const colNum = Math.max(1, Number(m[2] || 1));
      return [
        {
          key: `__line_${lineNum}_${colNum}__`,
          kind: 'line' as const,
          label: `Go to Line ${lineNum}, Column ${colNum}`,
          group: 'Go to Line',
          detail: 'Enter',
          score: 1000,
          run: () => onGoToLine?.(lineNum, colNum),
        },
      ];
    }

    if (parsed.kind === 'symbols') {
      return outline
        .map((sym, idx) => ({
          key: `${sym.name}:${sym.line}:${idx}`,
          kind: 'symbol' as const,
          label: sym.name,
          group: 'Symbols',
          detail: `Ln ${sym.line}`,
          score: score(parsed.term, sym.name),
          run: () => onGoToLine?.(sym.line, 1),
        }))
        .filter((i) => i.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 60);
    }

    return files
      .map((f) => ({
        key: f.path,
        kind: 'file' as const,
        label: f.name,
        group: 'files',
        detail: f.path,
        score: score(parsed.term, `${f.name} ${f.path}`),
        run: () => {},
      }))
      .filter((i) => i.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 60);
  }, [parsed, commands, files, outline, hasActiveEditor, onGoToLine]);

  useEffect(() => {
    setActive(0);
  }, [query, mode]);

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-idx="${active}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const choose = (idx: number) => {
    const item = items[idx];
    if (!item || item.kind === 'line-hint') return;
    if (item.kind === 'file') {
      onClose();
      onOpenFile(item.key, item.label);
      return;
    }
    // Close first so commands that open another palette mode don't get wiped out.
    onClose();
    item.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (items.length === 0) return;
      setActive((a) => Math.min(a + 1, items.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length === 0) return;
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(active);
    }
  };

  let lastGroup = '';

  const placeholder =
    parsed.kind === 'commands'
      ? 'Type a command (>commands, :line, @symbol, or file name)…'
      : parsed.kind === 'line'
        ? 'Type line[:column] (e.g. :25)…'
        : parsed.kind === 'symbols'
          ? 'Filter symbols in active editor…'
          : 'Search files by name (> commands, : line, @ symbol)…';

  return (
    <div className="scrim scrim--palette" onMouseDown={onClose}>
      <div className="palette" data-testid="command-palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="palette__input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          spellCheck={false}
        />
        <div className="palette__list" ref={listRef}>
          {items.length === 0 && (
            <div className="palette__empty">
              {parsed.kind === 'symbols'
                ? 'No symbols in the active file'
                : parsed.kind === 'line' && !hasActiveEditor
                  ? 'Open a file to jump to a line'
                  : 'No matching results'}
            </div>
          )}
          {items.map((item, i) => {
            const showGroup = Boolean(item.group && item.group !== lastGroup && item.kind === 'command' && i > 0);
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
