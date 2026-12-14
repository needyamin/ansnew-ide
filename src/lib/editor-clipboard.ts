/**
 * Exact-line copy, paste, and line-range tracking helpers between Monaco Editor
 * and AI Chat code blocks.
 */

export interface EditorCopyMeta {
  path: string;
  startLine: number;
  endLine: number;
  language: string;
  text: string;
  at: number;
}

const MAX_COPY_AGE_MS = 120_000;
let lastEditorCopy: EditorCopyMeta | null = null;

/** Normalize CRLF/CR and non-breaking spaces while preserving exact indentation and newlines. */
export function normalizeCodeText(raw: string): string {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ');
}

/** Format a compact VS Code-style `file.ext:Lstart-Lend` line reference label. */
export function formatLineRef(filePath: string, startLine: number, endLine: number): string {
  const clean = String(filePath || '').replace(/\\/g, '/');
  const base = clean.split('/').pop() || clean || 'editor';
  const s = Math.max(1, Math.floor(startLine || 1));
  const e = Math.max(s, Math.floor(endLine || s));
  return s === e ? `${base}:L${s}` : `${base}:L${s}-L${e}`;
}

/** Record the latest copy originating from an editor buffer so Chat paste can attach line metadata. */
export function recordEditorCopy(meta: Omit<EditorCopyMeta, 'at'>): void {
  const normalized = normalizeCodeText(meta.text);
  if (!normalized) return;
  lastEditorCopy = {
    ...meta,
    startLine: Math.max(1, Math.floor(meta.startLine || 1)),
    endLine: Math.max(1, Math.floor(meta.endLine || meta.startLine || 1)),
    text: normalized,
    at: Date.now(),
  };
}

/** Match a pasted payload against the most recent editor copy (within `maxAgeMs`). */
export function matchRecentEditorCopy(pastedText: string, maxAgeMs = MAX_COPY_AGE_MS): EditorCopyMeta | null {
  if (!lastEditorCopy) return null;
  if (Date.now() - lastEditorCopy.at > maxAgeMs) return null;
  const norm = normalizeCodeText(pastedText);
  if (!norm) return null;
  if (norm === lastEditorCopy.text || norm.replace(/\n$/, '') === lastEditorCopy.text.replace(/\n$/, '')) {
    return lastEditorCopy;
  }
  return null;
}

/** Slice 1-indexed inclusive exact lines from code while preserving exact indentation. */
export function sliceExactLines(code: string, startLine: number, endLine: number): string {
  const lines = normalizeCodeText(code).split('\n');
  if (lines.length === 0) return '';
  const lo = Math.max(1, Math.min(lines.length, Math.min(startLine, endLine)));
  const hi = Math.max(lo, Math.min(lines.length, Math.max(startLine, endLine)));
  return lines.slice(lo - 1, hi).join('\n');
}
