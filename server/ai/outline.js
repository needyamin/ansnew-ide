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
