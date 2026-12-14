/**
 * Code context manager — plan.md §9 / Phase 3.
 *
 * Splits a file at the cursor into the three prompt regions that make the
 * KV-prefix cache pay off (Phase 1 measured 1563 ms cold vs 21 ms warm TTFB):
 *
 *   context — STABLE per file version: system preamble + the file header
 *             (leading comments and imports). Must stay byte-identical across
 *             requests while the user edits a function body, or the cache
 *             misses.
 *   prefix  — code from the end of the header to the cursor (tail-truncated:
 *             the code nearest the cursor survives).
 *   suffix  — code from the cursor onward (head-truncated).
 *
 * Deliberately excludes the header from `prefix` — duplicating it would both
 * waste the token budget and double-process those bytes.
 *
 * Budgets are in characters (~4 chars ≈ 1 token, erring under the plan's
 * 512–1024 token completion budget).
 */
const SYSTEM_PREAMBLE =
  '// Spid3r (.matrix/.mt): complete code at fill marker, code only (no prose/markdown).\n' +
  '// Types: int float bool string any null list<T> vec<T> map<K,V> T? (never i32/str/void).\n' +
  '// Syntax: "..." or r#"..."# strings, ==/!=, +=1 (no ++/--), let (no let mut), explicit return, private default (no protected), positional method args.\n';

export const CONTEXT_BUDGET = { preamble: 400, header: 1200, prefix: 800, suffix: 250 };

/** Lines that belong to the stable header: comments and imports. */
function isHeaderLine(line) {
  const t = line.trim();
  return t === '' || t.startsWith('//') || /^import\s/.test(t) || /^from\s/.test(t);
}

/** True when a line starts executable code (fn, class, let, const, …). */
function startsBody(line) {
  const t = line.trim();
  return /^(fn |class |test |let |const |pub )/.test(t);
}

/**
 * Extracts the stable header: leading comments/imports until the first line
 * that starts executable code. Capped at CONTEXT_BUDGET.header characters —
 * if the cap cuts it, the header is treated as ending exactly there, so the
 * region stays deterministic for a given file version.
 */
export function extractHeader(text) {
  const lines = text.split('\n');
  let consumed = 0;
  let headerLines = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (headerLines > 0 && startsBody(line)) break;
    if (headerLines === 0 && !isHeaderLine(line) && !startsBody(line)) break;
    if (headerLines === 0 && startsBody(line)) break; // no header at all
    consumed += line.length + 1;
    headerLines++;
    if (consumed >= CONTEXT_BUDGET.header) {
      consumed = CONTEXT_BUDGET.header;
      headerLines = i + 1;
      break;
    }
  }
  return { header: text.slice(0, consumed), headerEnd: consumed, lines: headerLines };
}

/** Tail-truncate: keep the text nearest the cursor. */
function tailTruncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(text.length - max);
}

/** Head-truncate: keep the text nearest the cursor. */
function headTruncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max);
}

/**
 * Builds the three-region context.
 * @param {string} text    full file content
 * @param {number} cursor  character offset of the cursor in `text`
 * @returns {{ context: string, prefix: string, suffix: string, headerEnd: number, cursorInHeader: boolean }}
 */
export function buildContext(text, cursor, { extraComment = '' } = {}) {
  const safeCursor = Math.max(0, Math.min(cursor ?? 0, text.length));
  const { header, headerEnd } = extractHeader(text);
  const cursorInHeader = safeCursor < headerEnd;
  const normalizedExtra = extraComment ? `${String(extraComment).trimEnd()}\n` : '';

  if (cursorInHeader) {
    // The header is being edited, so it is not stable this time. Fall back to
    // preamble-only context and plain cursor slicing — correctness beats cache.
    return {
      context: SYSTEM_PREAMBLE + normalizedExtra,
      prefix: tailTruncate(text.slice(0, safeCursor), CONTEXT_BUDGET.prefix),
      suffix: headTruncate(text.slice(safeCursor), CONTEXT_BUDGET.suffix),
      headerEnd: 0,
      cursorInHeader: true,
    };
  }

  return {
    context: SYSTEM_PREAMBLE + normalizedExtra + header,
    prefix: tailTruncate(text.slice(headerEnd, safeCursor), CONTEXT_BUDGET.prefix),
    suffix: headTruncate(text.slice(safeCursor), CONTEXT_BUDGET.suffix),
    headerEnd,
    cursorInHeader: false,
  };
}

/** Total character footprint — for budget assertions and telemetry. */
export function contextChars(parts) {
  return parts.context.length + parts.prefix.length + parts.suffix.length;
}
