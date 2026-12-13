/**
 * File outline — what a model can be told about a file too large to send.
 *
 * The problem this solves is not truncation, it is blindness. A 7,201-line file
 * is cut to the first 6,000 characters before it reaches the model, so the model
 * describes 0.6% of the file and honestly reports that it cannot see the rest.
 * Raising the output token budget does nothing for that: the missing part is on
 * the *input* side, and it does not fit in the context window either.
 *
 * What does fit is the file's shape. This module reduces any file to its
 * top-level declarations and groups declarations that are identical in
 * signature *and* body, so 900 copies of the same function collapse to one line
 * carrying a count. That is cheap enough to send with every oversized explain,
 * and it lets the answer be about the whole file instead of its first page.
 */

/** Lines that open a top-level declaration, across the languages this IDE hosts. */
const DECL_RE = /^(?:pub\s+|export\s+|static\s+|async\s+)*(fn|func|function|def|struct|enum|impl|class|interface|type|trait|const|let|var|use|import)\b/;

/** Name extraction, tolerant of modifiers before the keyword. */
const NAME_RE = /^(?:pub\s+|export\s+|static\s+|async\s+)*(?:fn|func|function|def|struct|enum|impl|class|interface|type|trait|const|let|var|use|import)\s+([A-Za-z_][A-Za-z0-9_]*)/;

/** Cheap, stable body fingerprint — enough to detect exact copies. */
function fingerprint(s) {
  const normalized = s.replace(/\s+/g, ' ').trim();
  let h = 5381;
  for (let i = 0; i < normalized.length; i += 1) {
    h = ((h << 5) + h + normalized.charCodeAt(i)) | 0;
  }
  return `${h >>> 0}:${normalized.length}`;
}

/**
 * Splits a file into top-level declarations with their bodies.
 * Nested declarations are skipped: the outline is about the file's surface.
 */
function collectDeclarations(lines) {
  const decls = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!DECL_RE.test(line)) continue;
    const brace = line.indexOf('{');
    const sig = (brace === -1 ? line : line.slice(0, brace)).trim();
    const name = (NAME_RE.exec(sig) || [])[1] || null;

    // Walk to the matching close brace. A declaration with no braces (a type
    // alias, an import) ends on its own line.
    let depth = 0;
    let started = false;
    let j = i;
    for (; j < lines.length; j += 1) {
      for (const ch of lines[j]) {
        if (ch === '{') {
          depth += 1;
          started = true;
        } else if (ch === '}') {
          depth -= 1;
        }
      }
      if (started && depth <= 0) break;
      if (!started && j > i) break;
    }
    const body = lines.slice(i + 1, Math.min(j, i + 400)).join('\n');
    decls.push({ line: i + 1, sig, name, body });
    i = j;
  }
  return decls;
}

/**
 * Reduces a file to an outline: declaration count, kind breakdown, and one line
 * per group of declarations that share a signature and a body.
 *
 * @returns {{ text: string, decls: number, groups: number, collapsed: number }}
 */
export function buildOutline(source, { maxGroups = 24 } = {}) {
  const body = String(source ?? '');
  const lines = body.split('\n');
  const decls = collectDeclarations(lines);

  if (!decls.length) {
    return {
      text: `This file has ${lines.length} lines and no top-level declarations were detected.`,
      decls: 0,
      groups: 0,
      collapsed: 0,
    };
  }

  // Group by signature shape (name abstracted) plus body fingerprint. Two
  // functions that differ only in name are the same declaration repeated.
  const groups = new Map();
  for (const d of decls) {
    const shape = d.name ? d.sig.replace(d.name, '«name»') : d.sig;
    const key = `${shape}\u0000${fingerprint(d.body)}`;
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      existing.last = d.name ?? `line ${d.line}`;
    } else {
      groups.set(key, {
        shape,
        sig: d.sig,
        name: d.name,
        first: d.name ?? `line ${d.line}`,
        last: d.name ?? `line ${d.line}`,
        line: d.line,
        count: 1,
      });
    }
  }

  const ordered = [...groups.values()].sort((a, b) => b.count - a.count || a.line - b.line);
  const shown = ordered.slice(0, maxGroups);

  const kindCounts = new Map();
  for (const d of decls) {
    const kind = (DECL_RE.exec(d.sig) || [])[1] || 'decl';
    kindCounts.set(kind, (kindCounts.get(kind) || 0) + 1);
  }
  const kinds = [...kindCounts.entries()].map(([k, n]) => `${n} ${k}`).join(', ');

  const out = [
    `OUTLINE — ${lines.length} lines, ${decls.length} top-level declarations (${kinds}).`,
    'Declarations that are identical apart from their name are grouped and counted;',
    'a group with a count above 1 means the same code is repeated that many times.',
    '',
  ];
  for (const g of shown) {
    if (g.count === 1) {
      out.push(`- line ${g.line}: ${g.sig}`);
    } else {
      out.push(`- ${g.shape}  ×${g.count}  (${g.first} … ${g.last}) — identical bodies`);
    }
  }
  if (ordered.length > shown.length) {
    out.push(`- … and ${ordered.length - shown.length} further distinct declarations not listed.`);
  }

  return {
    text: out.join('\n'),
    decls: decls.length,
    groups: ordered.length,
    collapsed: decls.length - ordered.length,
  };
}

const SPAN_DECL_RE =
  /^[ \t]*((?:(?:public|private|protected|pub|export|static|async|abstract|override|final)[ \t]+)*)(fn|func|function|def|struct|enum|impl|class|interface|type|trait|test|module|namespace|const|let|var)[ \t]+(?:"([^"\n]*)"|'([^'\n]*)'|([A-Za-z_][A-Za-z0-9_]*))/;

function scanLineBraces(line, state) {
  let delta = 0;
  let sawOpen = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (state.inBlockComment) {
      if (ch === '*' && line[i + 1] === '/') {
        state.inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (state.inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === state.inString) state.inString = null;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      state.inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      state.inString = ch;
      continue;
    }
    if (ch === '{') {
      delta += 1;
      sawOpen = true;
    } else if (ch === '}') {
      delta -= 1;
    }
  }
  return { delta, sawOpen };
}

/**
 * Lexer-safe top-level declaration collector returning exact 1-based line spans.
 * Preserves existing `buildOutline` while powering Skeleton-First AST folding.
 */
export function collectDeclarationSpans(source) {
  const lines = String(source ?? '').split('\n');
  const spans = [];
  const lex = { inBlockComment: false, inString: null };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (lex.inBlockComment || lex.inString) {
      scanLineBraces(line, lex);
      continue;
    }
    const m = SPAN_DECL_RE.exec(line);
    if (!m) {
      scanLineBraces(line, lex);
      continue;
    }
    const modifiers = m[1] || '';
    const kind = m[2];
    const name = m[5] || m[3] || m[4] || '';
    const isPublic = /\b(?:public|pub|export)\b/.test(modifiers);
    const braceIdx = line.indexOf('{');
    const sig = (braceIdx === -1 ? line : line.slice(0, braceIdx)).trim();

    let depth = 0;
    let started = false;
    let j = i;
    for (; j < lines.length; j += 1) {
      const scan = scanLineBraces(lines[j], lex);
      if (scan.sawOpen) started = true;
      depth += scan.delta;
      if (started && depth <= 0) break;
      if (!started && (lines[j].includes(';') || j > i)) break;
    }
    const endIdx = Math.min(j, lines.length - 1);
    const body = lines.slice(i, endIdx + 1).join('\n');
    spans.push({
      kind,
      name,
      sig,
      startLine: i + 1,
      endLine: endIdx + 1,
      lineCount: endIdx - i + 1,
      isPublic,
      body,
    });
    i = endIdx;
  }
  return spans;
}

/**
 * Skeleton-First AST folding (`ai_plan.html` Phase 2).
 * Keeps full line-numbered source around `focusSymbols` / `focusLines` and
 * collapses unrelated declarations (> 4 lines) into 1-line signature stubs.
 */
export function foldSource(
  source,
  { focusSymbols = [], focusLines = [], contextRadius = 40, maxChars = 16000, lineNumbers = true } = {}
) {
  const raw = String(source ?? '');
  const lines = raw.split('\n');
  const spans = collectDeclarationSpans(raw);
  const symbolSet = new Set(
    (Array.isArray(focusSymbols) ? focusSymbols : [focusSymbols]).filter(Boolean).map(String)
  );
  const lineList = (Array.isArray(focusLines) ? focusLines : [focusLines])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 1);

  const expanded = new Set();
  const markRange = (from, to) => {
    const a = Math.max(1, from);
    const b = Math.min(lines.length, to);
    for (let k = a; k <= b; k += 1) expanded.add(k);
  };

  for (const s of spans) {
    if (s.name && symbolSet.has(s.name)) {
      markRange(s.startLine - 3, s.endLine + 3);
    }
  }
  for (const ln of lineList) {
    markRange(ln - contextRadius, ln + contextRadius);
  }
  if (expanded.size === 0) {
    markRange(1, Math.min(lines.length, 80));
  }

  const spanByStart = new Map();
  for (const s of spans) spanByStart.set(s.startLine, s);

  const isFocusedSpan = (s) => {
    if (s.name && symbolSet.has(s.name)) return true;
    for (const ln of lineList) {
      if (ln >= s.startLine - 2 && ln <= s.endLine + 2) return true;
    }
    return expanded.has(s.startLine) && expanded.has(s.endLine);
  };

  const out = [];
  let foldedDecls = 0;
  let keptDecls = 0;
  let omittedGap = 0;
  let nonBlankOmitted = 0;

  const flushGap = () => {
    if (omittedGap > 0 && (nonBlankOmitted > 0 || omittedGap > 2)) {
      out.push(`// ... (${omittedGap} lines omitted) ...`);
    }
    omittedGap = 0;
    nonBlankOmitted = 0;
  };

  for (let lineNum = 1; lineNum <= lines.length; lineNum += 1) {
    const span = spanByStart.get(lineNum);
    if (span) {
      const focused = isFocusedSpan(span);
      if (!focused && span.lineCount > 4) {
        flushGap();
        out.push(`// L${span.startLine}..L${span.endLine}: ${span.sig} { /* ... ${span.lineCount} lines folded ... */ }`);
        foldedDecls += 1;
        lineNum = span.endLine;
        continue;
      }
      if (focused) {
        markRange(span.startLine, span.endLine);
        keptDecls += 1;
      }
    }

    if (expanded.has(lineNum) || (span && span.lineCount <= 4)) {
      flushGap();
      out.push(lineNumbers ? `L${lineNum}: ${lines[lineNum - 1]}` : lines[lineNum - 1]);
    } else {
      omittedGap += 1;
      if (lines[lineNum - 1].trim() !== '') nonBlankOmitted += 1;
    }
  }
  flushGap();

  let text = out.join('\n');
  if (maxChars > 0 && text.length > maxChars) {
    const cut = text.slice(0, maxChars);
    const lastNl = cut.lastIndexOf('\n');
    text = `${(lastNl > 0 ? cut.slice(0, lastNl) : cut)}\n// ... truncated to ${maxChars} chars ...`;
  }

  return {
    text,
    totalLines: lines.length,
    expandedLines: expanded.size,
    foldedDecls,
    keptDecls,
    estimatedTokens: Math.ceil(text.length / 4),
  };
}
