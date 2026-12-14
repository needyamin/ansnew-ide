/**
 * Pure exact-place patch relocation, destructive-overwrite guard, and surgical revert helpers.
 * No DOM or compiler dependencies so both Monaco UI handlers and Node verification tests share one source of truth.
 */

export interface LineSpan {
  start: number;
  end: number;
  original: string;
  replacement: string;
  changed: boolean;
}

export interface LocatedRange {
  start: number;
  end: number;
}

export type SurgicalRevertResult =
  | { ok: true; mode: 'exact' | 'surgical'; text: string; span: LineSpan }
  | { ok: false; reason: 'diverged' };

/** Computes the minimal line-aligned span turning `before` into `after`. */
export function minimalLineSpan(before: string, after: string): LineSpan {
  const a = String(before ?? '');
  const b = String(after ?? '');
  if (a === b) {
    return { start: a.length, end: a.length, original: '', replacement: '', changed: false };
  }

  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p += 1;
  while (p > 0 && a[p - 1] !== '\n') p -= 1;

  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s += 1;
  while (s > 0 && a[a.length - s - 1] !== '\n') s -= 1;

  return {
    start: p,
    end: a.length - s,
    original: a.slice(p, a.length - s),
    replacement: b.slice(p, b.length - s),
    changed: true,
  };
}

function allOccurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const hits: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    hits.push(at);
    from = at + Math.max(1, needle.length);
  }
  return hits;
}

function lfOffsetToOrigOffset(orig: string, lfOffset: number): number {
  let lfPos = 0;
  let i = 0;
  while (i < orig.length && lfPos < lfOffset) {
    if (orig[i] === '\r' && orig[i + 1] === '\n') {
      i += 2;
    } else {
      i += 1;
    }
    lfPos += 1;
  }
  return i;
}

function pickNearestUnique(hits: number[], hintStart: number): number | null {
  if (hits.length === 0) return null;
  if (hits.length === 1) return hits[0];
  if (hintStart < 0) return null;
  const sorted = [...hits].sort((x, y) => Math.abs(x - hintStart) - Math.abs(y - hintStart));
  if (Math.abs(sorted[0] - hintStart) < Math.abs(sorted[1] - hintStart)) {
    return sorted[0];
  }
  return null;
}

/**
 * Finds where `original` still lives inside `current` even if earlier edits shifted line numbers
 * or normalized CRLF/LF line endings. Returns null if missing or ambiguous.
 */
export function relocateSpan(
  current: string,
  original: string,
  hintStart = -1,
  hintEnd = -1
): LocatedRange | null {
  const cur = String(current ?? '');
  const orig = String(original ?? '');

  if (hintStart >= 0 && hintEnd >= hintStart && hintEnd <= cur.length && cur.slice(hintStart, hintEnd) === orig) {
    return { start: hintStart, end: hintEnd };
  }

  if (orig === '') {
    if (hintStart >= 0 && hintStart <= cur.length) {
      return { start: hintStart, end: hintStart };
    }
    return null;
  }

  const exactAt = pickNearestUnique(allOccurrences(cur, orig), hintStart);
  if (exactAt != null) {
    return { start: exactAt, end: exactAt + orig.length };
  }

  // Fallback across CRLF/LF differences
  const curLf = cur.replace(/\r\n/g, '\n');
  const origLf = orig.replace(/\r\n/g, '\n');
  const approxLfHint = hintStart >= 0 ? cur.slice(0, Math.min(hintStart, cur.length)).replace(/\r\n/g, '\n').length : -1;
  const lfAt = pickNearestUnique(allOccurrences(curLf, origLf), approxLfHint);
  if (lfAt != null) {
    return {
      start: lfOffsetToOrigOffset(cur, lfAt),
      end: lfOffsetToOrigOffset(cur, lfAt + origLf.length),
    };
  }

  return null;
}

function nonEmptyTrimmedLines(text: string): string[] {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Guards against whole-file writes when an AI returns only a short snippet against a larger file.
 */
export function isDestructiveSnippetOverwrite(baseline: string, proposed: string): boolean {
  const baseLines = nonEmptyTrimmedLines(baseline);
  if (baseLines.length <= 8) return false;
  const propLines = nonEmptyTrimmedLines(proposed);
  if (!propLines.length) return true;
  if (proposed.length >= baseline.length * 0.45) return false;
  const matchesEnvelope =
    propLines[0] === baseLines[0] && propLines[propLines.length - 1] === baseLines[baseLines.length - 1];
  return !matchesEnvelope;
}

/**
 * Reverts an AI change without clobbering unrelated user edits made elsewhere in the file.
 */
export function surgicalRevert(current: string, before: string, after: string): SurgicalRevertResult {
  const cur = String(current ?? '');
  const prev = String(before ?? '');
  const next = String(after ?? '');

  if (cur === next) {
    return {
      ok: true,
      mode: 'exact',
      text: prev,
      span: minimalLineSpan(cur, prev),
    };
  }

  const aiSpan = minimalLineSpan(prev, next);
  if (!aiSpan.changed) {
    return { ok: false, reason: 'diverged' };
  }

  // Handle pure-deletion AI hunks (where replacement is empty) using surrounding context lines.
  if (!aiSpan.replacement.trim()) {
    if (!aiSpan.original.trim()) {
      return { ok: false, reason: 'diverged' };
    }
    const delEndInNext = aiSpan.start;
    const prefixLines = next.slice(0, delEndInNext).split('\n');
    const suffixLines = next.slice(delEndInNext).split('\n');
    const ctxBefore = prefixLines.slice(-3).join('\n');
    const ctxAfter = suffixLines.slice(0, 3).join('\n');
    const marker = ctxBefore + ctxAfter;
    if (!marker.trim()) {
      return { ok: false, reason: 'diverged' };
    }
    const hintPos = Math.max(0, aiSpan.start - ctxBefore.length);
    const locatedCtx = relocateSpan(cur, marker, hintPos, hintPos + marker.length);
    if (!locatedCtx) {
      return { ok: false, reason: 'diverged' };
    }
    const curLfSlice = cur.slice(locatedCtx.start, locatedCtx.end);
    const ctxBeforeOrigLen = cur.includes('\r\n') && !ctxBefore.includes('\r\n')
      ? ctxBefore.replace(/\n/g, '\r\n').length
      : ctxBefore.length;
    const insertAt = Math.min(locatedCtx.end, locatedCtx.start + Math.min(ctxBeforeOrigLen, curLfSlice.length));
    const restoredSlice = cur.includes('\r\n') && !aiSpan.original.includes('\r\n')
      ? aiSpan.original.replace(/\n/g, '\r\n')
      : aiSpan.original;
    const text = cur.slice(0, insertAt) + restoredSlice + cur.slice(insertAt);
    return {
      ok: true,
      mode: 'surgical',
      text,
      span: minimalLineSpan(cur, text),
    };
  }

  const located = relocateSpan(cur, aiSpan.replacement, aiSpan.start, aiSpan.start + aiSpan.replacement.length);
  if (!located) {
    return { ok: false, reason: 'diverged' };
  }

  const restoredSlice = cur.includes('\r\n') && !aiSpan.original.includes('\r\n')
    ? aiSpan.original.replace(/\n/g, '\r\n')
    : aiSpan.original;
  const text = cur.slice(0, located.start) + restoredSlice + cur.slice(located.end);
  return {
    ok: true,
    mode: 'surgical',
    text,
    span: minimalLineSpan(cur, text),
  };
}

const KNOWN_SHORT_MODELS: Record<string, string> = {
  'qwen2.5-coder-1.5b-q4km': 'Qwen2.5 1.5B',
  'qwen2.5-coder-7b-q4km': 'Qwen2.5 7B',
  'ternary-bonsai-2-9b-q2_0': 'Bonsai 9B',
  'ternary-bonsai-2-9b': 'Bonsai 9B',
};

/** Formats a raw model identifier into a compact, readable UI name. */
export function shortModelName(id: string | null | undefined, label?: string | null): string {
  const customLabel = String(label || '').trim();
  const raw = (customLabel || String(id || '')).replace(/^custom:/, '').trim();
  if (!raw) return '';
  const known = KNOWN_SHORT_MODELS[raw.toLowerCase()];
  if (known) return known;
  // Preserve already human-spaced labels (e.g. "DeepSeek V3")
  if (customLabel && /\s/.test(customLabel) && !/[-_]/.test(customLabel)) {
    return customLabel.length > 22 ? `${customLabel.slice(0, 21)}…` : customLabel;
  }

  let cleaned = raw
    .replace(/(?:^|[-_])(q\d[\w_]*|instruct|chat|gguf|coder|fp16|bf16)(?=$|[-_])/gi, ' ')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) cleaned = raw.replace(/[-_]+/g, ' ');
  cleaned = cleaned
    .split(' ')
    .map((w) => {
      if (/^\d+(?:\.\d+)?b$/i.test(w)) return w.toUpperCase();
      if (/^[A-Z0-9.]+$/.test(w)) return w;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
  return cleaned.length > 20 ? `${cleaned.slice(0, 19)}…` : cleaned;
}
