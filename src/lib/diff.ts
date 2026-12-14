/**
 * Unified-diff parsing for the approval UI — plan.md §5E.
 *
 * The bridge computes the diff from the exact bytes the model returned
 * (server/ai/diff.js); the renderer only colours it. Keeping the parse here,
 * rather than re-deriving changes from the two texts, means what the user
 * approves is literally what the server diffed.
 */

export type DiffLineKind = 'add' | 'del' | 'ctx' | 'hunk' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

/**
 * Parses a unified diff into renderable lines.
 * File headers (`---` / `+++`) are kept as `meta` so the panel can show the
 * path without a second source of truth.
 */
export function parseDiff(diff: string): DiffLine[] {
  if (!diff) return [];
  const out: DiffLine[] = [];
  let inHunk = false;
  for (const line of diff.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      out.push({ kind: 'meta', text: line });
    } else if (line.startsWith('@@')) {
      inHunk = true;
      out.push({ kind: 'hunk', text: line });
    } else if (!inHunk && (line.startsWith('+++') || line.startsWith('---') || line.startsWith('index '))) {
      out.push({ kind: 'meta', text: line });
    } else if (line.startsWith('+')) {
      out.push({ kind: 'add', text: line.slice(1) });
    } else if (line.startsWith('-')) {
      out.push({ kind: 'del', text: line.slice(1) });
    } else {
      out.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line });
    }
  }
  return out;
}

/** Counts from the diff body itself — used when the server's numbers are absent. */
export function diffSummary(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of parseDiff(diff)) {
    if (line.kind === 'add') added++;
    else if (line.kind === 'del') removed++;
  }
  return { added, removed };
}
