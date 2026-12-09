/**
 * Unified diff for AI proposals — plan.md §5B/§5E.
 *
 * The rule the plan states twice: a generated or refactored change is shown
 * before it is applied, and nothing is written without explicit approval. The
 * diff is what the user approves, so it is computed here — from the exact
 * bytes the model returned — rather than asked of the model. A model asked for
 * "a unified diff" invents line numbers; a diff computed from two strings
 * cannot.
 *
 * Scope: line-level, three lines of context, one file. That is all the approval
 * UI needs. It is deliberately not a patch engine — the renderer applies the
 * proposed region directly (as an editor edit, so it lands on the undo stack).
 */

/** LCS cells above this are replaced by a whole-block diff (memory guard). */
const MAX_CELLS = 4_000_000;

/** CRLF is normalised so a Windows buffer and a model reply compare cleanly. */
function splitLines(text) {
  const s = String(text ?? '');
  if (s === '') return [];
  return s.replace(/\r\n/g, '\n').split('\n');
}

/**
 * Classic LCS table walk. Returns ops in document order:
 *   ['ctx'|'del'|'add', line]
 */
function diffOps(a, b) {
  const n = a.length;
  const m = b.length;

  // Guard: an enormous region degrades to "replace everything", which is still
  // a truthful diff — just less granular.
  if ((n + 1) * (m + 1) > MAX_CELLS) {
    const ops = a.map((line) => ['del', line]);
    for (const line of b) ops.push(['add', line]);
    return ops;
  }

  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + (j + 1)] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push(['ctx', a[i]]);
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) {
      ops.push(['del', a[i]]);
      i++;
    } else {
      ops.push(['add', b[j]]);
      j++;
    }
  }
  while (i < n) ops.push(['del', a[i++]]);
  while (j < m) ops.push(['add', b[j++]]);

  return ops;
}

/**
 * Builds a unified diff.
 *
 * @param {string} original  the region as it exists in the buffer
 * @param {string} proposed  the region the model returned
 * @param {{ label?: string, context?: number }} options
 * @returns {{ diff: string, added: number, removed: number, hunks: number }}
 */
export function unifiedDiff(original, proposed, { label = 'file', context = 3 } = {}) {
  const a = splitLines(original);
  const b = splitLines(proposed);

  if (original === proposed) return { diff: '', added: 0, removed: 0, hunks: 0 };

  const ops = diffOps(a, b);

  // Line numbers in the original (a) and proposed (b) file, tracked as we walk.
  let aLine = 1;
  let bLine = 1;
  const numbered = ops.map(([kind, text]) => {
    const entry = { kind, text, aLine, bLine };
    if (kind !== 'add') aLine++;
    if (kind !== 'del') bLine++;
    return entry;
  });

  // Indexes of every non-context op; hunks are groups of them within
  // 2*context of each other.
  const changeIdx = numbered.map((o, idx) => (o.kind === 'ctx' ? -1 : idx)).filter((i) => i >= 0);
  if (changeIdx.length === 0) return { diff: '', added: 0, removed: 0, hunks: 0 };

  const groups = [];
  let groupStart = changeIdx[0];
  let groupEnd = changeIdx[0];
  for (const idx of changeIdx.slice(1)) {
    if (idx - groupEnd <= context * 2) {
      groupEnd = idx;
    } else {
      groups.push([groupStart, groupEnd]);
      groupStart = idx;
      groupEnd = idx;
    }
  }
  groups.push([groupStart, groupEnd]);

  const out = [`--- a/${label}`, `+++ b/${label}`];
  let added = 0;
  let removed = 0;

  for (const [start, end] of groups) {
    const from = Math.max(0, start - context);
    const to = Math.min(numbered.length - 1, end + context);
    const slice = numbered.slice(from, to + 1);

    // Hunk header counts come from the slice itself, so they stay truthful even
    // when the region starts mid-file.
    const aStart = slice[0].aLine;
    const bStart = slice[0].bLine;
    const aLen = slice.filter((o) => o.kind !== 'add').length;
    const bLen = slice.filter((o) => o.kind !== 'del').length;
    out.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@`);

    for (const op of slice) {
      if (op.kind === 'add') {
        added++;
        out.push(`+${op.text}`);
      } else if (op.kind === 'del') {
        removed++;
        out.push(`-${op.text}`);
      } else {
        out.push(` ${op.text}`);
      }
    }
  }

  return { diff: out.join('\n'), added, removed, hunks: groups.length };
}

/**
 * Cheap size report for the UI badge, computed without building the diff body.
 * Used when a proposal is rejected for being enormous before it is rendered.
 */
export function diffSize(original, proposed) {
  const a = new Set(splitLines(original));
  const b = new Set(splitLines(proposed));
  let added = 0;
  let removed = 0;
  for (const line of b) if (!a.has(line)) added++;
  for (const line of a) if (!b.has(line)) removed++;
  return { added, removed };
}
