/**
 * Patch engine — turns a model reply into a region the user can approve.
 *
 * Why this exists. Before this module the only way to apply a reply was:
 *
 *     text.slice(0, regionStart) + proposed + text.slice(regionEnd)
 *
 * with `regionStart/regionEnd` defaulting to the whole file. That produced two
 * failures, both reported as "same file edit not working":
 *
 *   1. The model returns one function ("change sample_551"), the region is the
 *      whole file, so approving replaces a 7,000-line file with eight lines.
 *      A length guard then refused the card, so the edit simply could not be
 *      applied at all.
 *   2. The model returns a fragment with different indentation or a blank line
 *      moved, the client's `findDeclarationSpan` cannot anchor it (its regex
 *      did not even include `interface`), and the same refusal follows.
 *
 * The fix is to stop asking the client to guess. Every reply is resolved to a
 * concrete region here, in priority order, and the result is a *span* that is
 * guaranteed to reconstruct the intended file byte-for-byte:
 *
 *   1. SEARCH/REPLACE blocks   — explicit, and what the prompts ask for
 *   2. exact substring         — unique match in the buffer
 *   3. declaration anchor      — one declaration in the reply, matched by name
 *   4. normalized lines        — same lines, different whitespace/indent
 *   5. first-line anchor       — body rewritten, signature intact
 *   6. cursor insert           — genuinely additive text
 *
 * Everything is pure: no filesystem, no compiler. That keeps it testable, and
 * keeps the trust boundary in socket.js where the compiler verdict is decided.
 */

/**
 * Declaration kinds the language actually has. `interface` and `test` were the
 * two the old regex missed, which is why editing an interface always failed.
 */
const DECL_KINDS = [
  'fn',
  'class',
  'interface',
  'enum',
  'impl',
  'struct',
  'trait',
  'test',
  'module',
  'namespace',
];

const MODIFIERS = 'public|private|protected|static|abstract|async|export|override|final';

/**
 * A declaration header at the start of a line:
 *   [modifiers] kind name|"string" name|'string' name
 * `test "adds two numbers"` is a real form, so a quoted name is allowed.
 */
const DECL_SOURCE =
  `^[ \\t]*((?:(?:${MODIFIERS})[ \\t]+)*)` +
  `(${DECL_KINDS.join('|')})[ \\t]+` +
  `(?:"([^"\\n]*)"|'([^'\\n]*)'|([A-Za-z_][A-Za-z0-9_]*))`;

/** SEARCH/REPLACE fences, tolerant of fence length and `-------` variants. */
const SEARCH_BLOCK_RE =
  /^[ \t]*(?:<{5,9}|-{5,9})[ \t]*(?:SEARCH)?[ \t]*\r?\n([\s\S]*?)^[ \t]*={5,9}[ \t]*\r?\n([\s\S]*?)^[ \t]*(?:>{5,9}|-{5,9})[ \t]*(?:REPLACE)?[ \t]*$/gm;

/** Strips a leading file-path comment header (`// file: ...`, `// TARGET FILE: ...`, or `// foo.matrix`). */
export function stripFileDirective(text) {
  const s = String(text ?? '');
  const m =
    /^\s*\/\/\s*(?:(?:target\s+)?file\s*:\s*)?([\w./-]+\.(?:matrix|mt|ts|tsx|js|jsx|json|css|html|toml))\s*\r?\n/i.exec(
      s
    );
  if (!m) return { path: null, code: s };
  return { path: m[1], code: s.slice(m[0].length) };
}

/** Advances one construct (comment/string) or returns `i` when there is none. */
function skipNonCode(src, i) {
  const ch = src[i];
  if (ch === '/' && src[i + 1] === '/') {
    const nl = src.indexOf('\n', i);
    return nl === -1 ? src.length : nl;
  }
  if (ch === '/' && src[i + 1] === '*') {
    const close = src.indexOf('*/', i + 2);
    return close === -1 ? src.length : close + 2;
  }
  if (ch === '"' || ch === "'" || ch === '`') {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === '\\') {
        j += 2;
        continue;
      }
      if (src[j] === ch) return j + 1;
      // An unterminated single-line string must not swallow the file.
      if (src[j] === '\n' && ch !== '`') return j;
      j += 1;
    }
    return src.length;
  }
  return i;
}

/** Net brace depth contributed by src[from, to), ignoring strings/comments. */
function depthDelta(src, from, to, start = 0) {
  let depth = start;
  for (let i = from; i < to; ) {
    const next = skipNonCode(src, i);
    if (next !== i) {
      i = next;
      continue;
    }
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') depth -= 1;
    i += 1;
  }
  return depth;
}

/** Index just past the brace that closes the block opened at `open`. */
function blockEnd(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; ) {
    const next = skipNonCode(src, i);
    if (next !== i) {
      i = next;
      continue;
    }
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** First `{` after `from` that is not inside a string or comment. */
function firstBrace(src, from) {
  for (let i = from; i < src.length; ) {
    const next = skipNonCode(src, i);
    if (next !== i) {
      i = next;
      continue;
    }
    if (src[i] === '{') return i;
    if (src[i] === ';') return -1;
    i += 1;
  }
  return -1;
}

/**
 * Every declaration in a file, with its nesting depth, visibility and span.
 * Nested methods are included on purpose: `public fn rank(self)` inside a class
 * is exactly the unit a user asks the model to change.
 *
 * @returns {Array<{kind: string, name: string, start: number, end: number,
 *                  depth: number, public: boolean}>}
 */
export function declSpans(text) {
  const src = String(text ?? '');
  const out = [];
  const re = new RegExp(DECL_SOURCE, 'gm');
  let depth = 0;
  let scanned = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    depth = depthDelta(src, scanned, m.index, depth);
    scanned = m.index;
    const modifiers = m[1] ?? '';
    const kind = m[2];
    const name = m[3] ?? m[4] ?? m[5];
    if (!name) continue;
    const open = firstBrace(src, m.index + m[0].length);
    let end;
    if (open === -1) {
      const nl = src.indexOf('\n', m.index);
      end = nl === -1 ? src.length : nl;
    } else {
      const closed = blockEnd(src, open);
      end = closed === -1 ? src.length : closed;
    }
    out.push({ kind, name, start: m.index, end, depth, public: /\bpublic\b/.test(modifiers) });
  }
  return out;
}

/** Splits into lines while remembering each line's start offset. */
function lineIndex(text) {
  const src = String(text ?? '');
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\n') starts.push(i + 1);
  }
  const lines = starts.map((s, i) => src.slice(s, i + 1 < starts.length ? starts[i + 1] - 1 : src.length));
  return { src, starts, lines };
}

/** Comparison key for a line: indentation and runs of spaces are irrelevant. */
const lineKey = (line) => String(line).replace(/\s+/g, ' ').trim();

/** Drops leading/trailing blank keys, which carry no anchoring information. */
function trimBlank(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && !lines[a]) a += 1;
  while (b > a && !lines[b - 1]) b -= 1;
  return lines.slice(a, b);
}

/**
 * Line-set similarity in [0,1] — used only to break ties between several
 * same-named declarations (overloads, two `new` methods in two classes).
 */
function similarity(a, b) {
  const setA = new Set(trimBlank(a.split('\n').map(lineKey)));
  const setB = new Set(trimBlank(b.split('\n').map(lineKey)));
  if (!setA.size || !setB.size) return 0;
  let shared = 0;
  for (const k of setA) if (setB.has(k)) shared += 1;
  return shared / Math.max(setA.size, setB.size);
}

/** Minimal line-aligned span that turns `a` into `b`. */
export function minimalSpan(a, b) {
  if (a === b) return { start: a.length, end: a.length, original: '', replacement: '', changed: false };

  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p += 1;
  // Pull the start back to a line boundary so the diff reads as whole lines.
  while (p > 0 && a[p - 1] !== '\n') p -= 1;

  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s += 1;
  // Push the end forward to a line boundary for the same reason.
  while (s > 0 && a[a.length - s - 1] !== '\n') s -= 1;

  return {
    start: p,
    end: a.length - s,
    original: a.slice(p, a.length - s),
    replacement: b.slice(p, b.length - s),
    changed: true,
  };
}

/** Parses SEARCH/REPLACE blocks; returns [] when the reply has none. */
export function parseSearchReplace(text) {
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  const blocks = [];
  const re = new RegExp(SEARCH_BLOCK_RE.source, 'gm');
  let m;
  while ((m = re.exec(src)) !== null) {
    blocks.push({ search: m[1].replace(/\s+$/, ''), replace: m[2].replace(/\s+$/, '') });
  }
  return blocks;
}

/** Locates `needle` in `haystack`; prefers the occurrence nearest `hint`. */
function locateExact(haystack, needle, hint) {
  if (!needle) return null;
  const hits = [];
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    hits.push(at);
    if (hits.length > 24) break;
    at = haystack.indexOf(needle, at + 1);
  }
  if (!hits.length) return null;
  if (hits.length === 1) return hits[0];
  if (typeof hint === 'number' && hint >= 0) {
    return hits.reduce((best, h) => (Math.abs(h - hint) < Math.abs(best - hint) ? h : best), hits[0]);
  }
  // Ambiguous with no hint: refuse rather than edit the wrong copy.
  return null;
}

/** Locates a normalized line sequence in the baseline. */
function locateNormalized(baseline, proposed, hint) {
  const base = lineIndex(baseline);
  const want = trimBlank(String(proposed ?? '').replace(/\r\n/g, '\n').split('\n').map(lineKey));
  if (want.length < 2) return null;

  const have = base.lines.map(lineKey);
  const hits = [];
  for (let i = 0; i + want.length <= have.length; i += 1) {
    let ok = true;
    for (let j = 0; j < want.length; j += 1) {
      if (have[i + j] !== want[j]) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
    if (hits.length > 24) break;
  }
  if (!hits.length) return null;

  let line = hits[0];
  if (hits.length > 1) {
    if (typeof hint !== 'number' || hint < 0) return null;
    line = hits.reduce((best, h) => {
      const off = base.starts[h];
      return Math.abs(off - hint) < Math.abs(base.starts[best] - hint) ? h : best;
    }, hits[0]);
  }
  const start = base.starts[line];
  const lastLine = line + want.length - 1;
  const end = lastLine + 1 < base.starts.length ? base.starts[lastLine + 1] - 1 : base.src.length;
  return { start, end };
}

/**
 * Last resort: the reply keeps the signature line but rewrites the body.
 * Anchors on the first meaningful line, then takes the balanced block.
 */
function locateByFirstLine(baseline, proposed, hint) {
  const firstLine = trimBlank(String(proposed ?? '').replace(/\r\n/g, '\n').split('\n').map(lineKey))[0];
  if (!firstLine || firstLine.length < 6) return null;
  const base = lineIndex(baseline);
  const candidates = [];
  for (let i = 0; i < base.lines.length; i += 1) {
    if (lineKey(base.lines[i]) === firstLine) candidates.push(i);
  }
  if (candidates.length !== 1) return null;
  const line = candidates[0];
  const start = base.starts[line];
  const open = firstBrace(baseline, start);
  if (open === -1) return null;
  const closed = blockEnd(baseline, open);
  if (closed === -1) return null;
  return { start, end: closed };
}

/** Picks the baseline declaration that best matches the reply's declaration. */
function locateDeclaration(baseline, proposed) {
  const decls = declSpans(proposed);
  if (!decls.length) return null;
  const top = Math.min(...decls.map((d) => d.depth));
  const outermost = decls.filter((d) => d.depth === top);
  // A whole-file reply with several declarations is not a fragment; the caller
  // decides what to do with it, but it must not be anchored to one of them.
  if (outermost.length !== 1) return null;
  const target = outermost[0];
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim();
  if (stripComments(proposed.slice(0, target.start)) || stripComments(proposed.slice(target.end))) {
    return null;
  }

  const candidates = declSpans(baseline).filter((d) => d.kind === target.kind && d.name === target.name);
  if (!candidates.length) return null;
  if (candidates.length === 1) return { start: candidates[0].start, end: candidates[0].end };

  const scored = candidates
    .map((d) => ({ d, score: similarity(baseline.slice(d.start, d.end), proposed) }))
    .sort((x, y) => y.score - x.score);
  if (scored[0].score === scored[1].score) return null;
  return { start: scored[0].d.start, end: scored[0].d.end };
}

/** Applies SEARCH/REPLACE blocks in order; returns the rewritten text. */
function applySearchBlocks(baseline, blocks) {
  let text = baseline;
  const applied = [];
  for (const block of blocks) {
    const search = block.search.replace(/\r\n/g, '\n');
    let at = locateExact(text, search, -1);
    let span = null;
    if (at != null) {
      span = { start: at, end: at + search.length };
    } else {
      span = locateNormalized(text, search, -1);
    }
    if (!span) {
      return { ok: false, error: `the SEARCH block was not found in the file:\n${search.slice(0, 240)}` };
    }
    text = text.slice(0, span.start) + block.replace + text.slice(span.end);
    applied.push(span);
  }
  return { ok: true, text, blocks: applied.length };
}

/**
 * Resolves a model reply into an applicable change.
 *
 * @param {string} baseline  the current buffer
 * @param {string} proposed  the code the model returned (fence already removed)
 * @param {{ hintStart?: number, hintEnd?: number, mode?: 'locate'|'region'|'insert' }} [opts]
 * @returns {{ ok: true, text: string, start: number, end: number, original: string,
 *             replacement: string, strategy: string, changed: boolean }
 *          | { ok: false, error: string }}
 */
export function applyPatch(baseline, proposed, opts = {}) {
  const base = String(baseline ?? '');
  const usesCrlf = /\r\n/.test(base);
  // All matching happens in LF space: a model reply is always LF, and comparing
  // it against a CRLF buffer character-by-character is how an exact match used
  // to degrade into a "could not find where this code belongs" refusal.
  const baseLf = base.replace(/\r\n/g, '\n');
  const { code } = stripFileDirective(String(proposed ?? ''));
  const clean = code.replace(/\r\n/g, '\n').replace(/\s+$/, '');
  const hintStart = Number.isFinite(opts.hintStart) ? opts.hintStart : -1;
  const hintEnd = Number.isFinite(opts.hintEnd) ? opts.hintEnd : -1;

  if (!clean.trim()) return { ok: false, error: 'the reply contained no code' };

  const finish = (resultLf, strategy) => {
    // Hand the buffer its own line endings back before computing the span, so
    // the offsets index the string the client actually holds.
    const resultText = usesCrlf ? resultLf.replace(/\n/g, '\r\n') : resultLf;
    const span = minimalSpan(base, resultText);
    if (!span.changed) return { ok: false, error: 'the reply was identical to the current file' };
    return {
      ok: true,
      text: resultText,
      start: span.start,
      end: span.end,
      original: span.original,
      replacement: span.replacement,
      strategy,
      changed: true,
    };
  };

  // Offsets the caller supplied refer to the original (possibly CRLF) buffer.
  // Remap them into LF space so every strategy shares one coordinate system.
  const toLfOffset = (offset) =>
    usesCrlf ? base.slice(0, Math.max(0, offset)).replace(/\r\n/g, '\n').length : offset;
  const lfStart = hintStart >= 0 ? toLfOffset(hintStart) : -1;
  const lfEnd = hintEnd >= 0 ? toLfOffset(hintEnd) : -1;

  const splice = (span, strategy) => finish(baseLf.slice(0, span.start) + clean + baseLf.slice(span.end), strategy);

  // An empty buffer has exactly one possible region: all of it. Without this,
  // "create this file" fell through every locator and was refused with "could
  // not find where this code belongs".
  if (!baseLf.trim()) return finish(clean, 'insert');

  // 1. Explicit SEARCH/REPLACE — the protocol the prompts request.
  const blocks = parseSearchReplace(clean);
  if (blocks.length) {
    const res = applySearchBlocks(baseLf, blocks);
    if (!res.ok) return res;
    return finish(res.text, 'search-replace');
  }

  // 2. An explicit region the caller already knows (selection, generate,
  //    refactor). Trusted over any heuristic — the user chose it.
  if (opts.mode === 'region' && lfStart >= 0 && lfEnd >= lfStart) {
    return splice({ start: lfStart, end: lfEnd }, 'region');
  }

  // 3. The reply is a verbatim slice of the buffer.
  const exact = locateExact(baseLf, clean, lfStart);
  if (exact != null) {
    return splice({ start: exact, end: exact + clean.length }, 'exact');
  }

  // 3b. Complete whole-file rewrite (first & last non-empty lines match baseline).
  if (coversRegion(baseLf, clean)) {
    return finish(clean, 'whole-file');
  }

  // 4. One declaration in the reply, matched by kind and name.
  const decl = locateDeclaration(baseLf, clean);
  if (decl) return splice(decl, 'declaration');

  // 5. Same lines, different indentation or trailing whitespace.
  const norm = locateNormalized(baseLf, clean, lfStart);
  if (norm) return splice(norm, 'normalized');

  // 6. Signature intact, body rewritten.
  const anchored = locateByFirstLine(baseLf, clean, lfStart);
  if (anchored) return splice(anchored, 'anchor');

  // 7. Genuinely additive text at a cursor.
  if (lfStart >= 0 && lfEnd === lfStart) {
    return splice({ start: lfStart, end: lfStart }, 'insert');
  }

  return {
    ok: false,
    error:
      'could not find where this code belongs in the file. ' +
      'Ask for the change to name the function or class it edits, or select the region first.',
  };
}

/** First / last non-empty line of a block, trimmed. */
function envelope(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return { first: lines[0] ?? '', last: lines[lines.length - 1] ?? '' };
}

/**
 * Whether a reply really is a rewrite of the whole region.
 *
 * Length alone was not enough: measured against the real code model, a reply
 * that covered only the bottom half of a 62-line file was long enough to pass a
 * 40 % size check, and applying it as a whole-file replacement deleted the
 * interface, the class and `fibonacci` — a change that still compiled, which is
 * the worst kind. A rewrite has to start and end where the region does.
 */
export function coversRegion(regionText, reply) {
  if (!String(regionText ?? '').trim()) return false;
  const a = envelope(regionText);
  const b = envelope(reply);
  return Boolean(a.first && b.first && a.first === b.first && a.last === b.last);
}

/**
 * Whether a caller-supplied region may be replaced wholesale.
 *
 * True only when the user actually selected the region, or when the reply is a
 * genuine rewrite of it. Everything else has to be located by the patch engine,
 * which anchors on a declaration or on the exact bytes — never on "the region
 * is the whole file, so the reply must be the whole file".
 *
 * @param {{ selection?: boolean, regionText?: string, reply?: string, regionChars?: number, replyChars?: number }} input
 */
export function trustRegion({
  selection = false,
  regionText = '',
  reply = '',
  regionChars = 0,
  replyChars = 0,
} = {}) {
  if (selection) return true;
  const region = regionChars || String(regionText ?? '').length;
  const answer = replyChars || String(reply ?? '').length;
  if (region <= 0) return false;
  if (answer < region * 0.4) return false;
  if (regionText || reply) return coversRegion(regionText, reply);
  return false;
}

/**
 * Top-level declarations that would become duplicated by a change.
 *
 * The compiler gate is lexer/parser only — semantic errors are allowed on
 * purpose, because a type mismatch can be the change the user wants. That means
 * a proposal which *inserts* a copy of the file instead of replacing part of it
 * passes the gate and still produces a file with two `fn main`s. Measured
 * against the real code model: +31/−0, "parses", and the program is nonsense.
 *
 * A duplicate top-level name is never a legitimate edit at this scale, so it is
 * refused here rather than shown as an applicable card.
 */
export function duplicatesIntroduced(before, after) {
  const keyOf = (d) => `${d.kind} ${d.name}`;
  const count = (text) => {
    const map = new Map();
    for (const d of declSpans(text).filter((x) => x.depth === 0)) {
      map.set(keyOf(d), (map.get(keyOf(d)) ?? 0) + 1);
    }
    return map;
  };
  const prior = count(before);
  const next = count(after);
  const dupes = [];
  for (const [key, n] of next) {
    const allowed = Math.max(1, prior.get(key) ?? 0);
    if (n > allowed) dupes.push(key);
  }
  return dupes;
}

/**
 * Builds the whole-file candidate for compiler validation.
 * `applyPatch` already returns it, but callers that only have a span need it.
 */
export function spliceText(baseline, start, end, replacement) {
  return String(baseline ?? '').slice(0, start) + String(replacement ?? '') + String(baseline ?? '').slice(end);
}
