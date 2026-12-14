/**
 * Deterministic issue detection, local Magic Fix transforms, and function span
 * scanning for both AI Chat code blocks and Monaco Editor functions.
 */

export interface MagicFixIssue {
  line: number;
  message: string;
  code: string;
}

export interface MagicFixResult {
  fixedCode: string;
  changed: boolean;
  issues: MagicFixIssue[];
  appliedFixes: string[];
}

export interface EditorFunctionBlock {
  name: string;
  startLine: number;
  endLine: number;
}

function normalizeLang(lang?: string): 'spid3r' | 'json' | 'jsts' | 'other' {
  const lower = (lang || '').trim().toLowerCase();
  if (!lower || lower === 'spid3r' || lower === 'matrix' || lower === 'mt' || lower === 'code') {
    return 'spid3r';
  }
  if (lower === 'json' || lower === 'jsonc') return 'json';
  if (
    lower === 'js' ||
    lower === 'jsx' ||
    lower === 'ts' ||
    lower === 'tsx' ||
    lower === 'javascript' ||
    lower === 'typescript'
  ) {
    return 'jsts';
  }
  return 'other';
}

function countDelimiters(code: string): { openBraces: number; closeBraces: number; openParens: number; closeParens: number } {
  let openBraces = 0;
  let closeBraces = 0;
  let openParens = 0;
  let closeParens = 0;
  let inStr: string | null = null;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    const next = code[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === '{') openBraces += 1;
    else if (ch === '}') closeBraces += 1;
    else if (ch === '(') openParens += 1;
    else if (ch === ')') closeParens += 1;
  }

  return { openBraces, closeBraces, openParens, closeParens };
}

function needsSpid3rSemicolon(trimmed: string): boolean {
  if (!trimmed) return false;
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return false;
  const last = trimmed[trimmed.length - 1];
  if (';{},:'.includes(last)) return false;
  if (/^(let|const|return|break|continue|throw|import)\b/.test(trimmed)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_.\[\]]*\s*(?:\+=|-=|\*=|\/=|=)\s*.+$/.test(trimmed)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_.]*\([^;]*\)$/.test(trimmed) && !/^(if|elif|else|while|for|match|fn|public|private|async|class|interface|enum)\b/.test(trimmed)) {
    return true;
  }
  return false;
}

/** Splits a single line into code portion + trailing inline `// comment` outside strings. */
function splitTrailingLineComment(line: string): { codePart: string; commentPart: string } {
  let inStr: string | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      return { codePart: line.slice(0, i), commentPart: line.slice(i) };
    }
  }
  return { codePart: line, commentPart: '' };
}

/** Converts invalid single-quoted `'...'` literals to `"..."` outside double-quoted strings. */
function convertSingleQuotesToDouble(codePart: string): { text: string; changed: boolean } {
  let out = '';
  let inDouble = false;
  let escaped = false;
  let changed = false;

  for (let i = 0; i < codePart.length; i += 1) {
    const ch = codePart[i];
    if (inDouble) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      let inner = '';
      let closed = false;
      while (j < codePart.length) {
        const c = codePart[j];
        if (c === '\\' && j + 1 < codePart.length) {
          const nextChar = codePart[j + 1];
          inner += nextChar === "'" ? "'" : `\\${nextChar}`;
          j += 2;
          continue;
        }
        if (c === "'") {
          closed = true;
          break;
        }
        inner += c === '"' ? '\\"' : c;
        j += 1;
      }
      if (closed) {
        out += `"${inner}"`;
        i = j;
        changed = true;
        continue;
      }
    }
    out += ch;
  }
  return { text: out, changed };
}

/** Replaces regex matches only outside double-quoted/single-quoted string literals. */
function replaceOutsideStrings(codePart: string, applyToCodeChunk: (chunk: string) => string): string {
  let out = '';
  let chunkStart = 0;
  let inStr: string | null = null;
  let escaped = false;

  for (let i = 0; i < codePart.length; i += 1) {
    const ch = codePart[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inStr) {
        inStr = null;
        out += codePart.slice(chunkStart, i + 1);
        chunkStart = i + 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      out += applyToCodeChunk(codePart.slice(chunkStart, i));
      inStr = ch;
      chunkStart = i;
    }
  }
  out += inStr ? codePart.slice(chunkStart) : applyToCodeChunk(codePart.slice(chunkStart));
  return out;
}

const RUST_OR_BAD_TYPE_PAT =
  /(\b[A-Za-z_][A-Za-z0-9_]*\s*:\s*|->\s*)(i32|i64|i16|i8|u32|u64|u16|u8|usize|isize|f32|f64|String|str|boolean)\b/;
const RUST_OR_BAD_TYPE_GLOBAL_PAT =
  /(\b[A-Za-z_][A-Za-z0-9_]*\s*:\s*|->\s*)(i32|i64|i16|i8|u32|u64|u16|u8|usize|isize|f32|f64|String|str|boolean)\b/g;

function mapTypeToSpid3r(_m: string, prefix: string, ty: string): string {
  if (ty === 'f32' || ty === 'f64') return `${prefix}float`;
  if (ty === 'str' || ty === 'String') return `${prefix}string`;
  if (ty === 'boolean') return `${prefix}bool`;
  return `${prefix}int`;
}

function fixSingleSpid3rLine(
  line: string,
  targetCode?: string
): { line: string; fixes: string[] } {
  const { codePart, commentPart } = splitTrailingLineComment(line);
  let code = codePart;
  const fixes: string[] = [];
  const want = (ruleCode: string) => !targetCode || targetCode === ruleCode;

  if (want('SPID3R_SINGLE_QUOTE')) {
    const sq = convertSingleQuotesToDouble(code);
    if (sq.changed) {
      code = sq.text;
      fixes.push('Single quotes -> double quotes');
    }
  }

  code = replaceOutsideStrings(code, (chunk) => {
    let next = chunk;

    if (want('SPID3R_PRINTLN')) {
      const updated = next
        .replace(/\bprintln!\s*\(/g, 'println(')
        .replace(/\bprint!\s*\(/g, 'print(')
        .replace(/\bconsole\.log\s*\(/g, 'println(');
      if (updated !== next) {
        next = updated;
        fixes.push('println!/console.log -> println');
      }
    }

    if (want('SPID3R_VOID')) {
      const updated = next.replace(/\s*->\s*void\b/g, '');
      if (updated !== next) {
        next = updated;
        fixes.push('Removed invalid -> void');
      }
    }

    if (want('SPID3R_TYPE')) {
      const updated = next.replace(RUST_OR_BAD_TYPE_GLOBAL_PAT, mapTypeToSpid3r);
      if (updated !== next) {
        next = updated;
        fixes.push('Mapped foreign types -> Spid3r types');
      }
    }

    if (want('SPID3R_MUT')) {
      const updated = next.replace(/\blet\s+mut\s+/g, 'let ');
      if (updated !== next) {
        next = updated;
        fixes.push('let mut -> let');
      }
    }

    if (want('SPID3R_LET_COLON')) {
      const updated = next.replace(
        /^(\s*let\s+)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*:\s*([A-Za-z_][A-Za-z0-9_<>\[\]]*)\s*(;?)\s*$/,
        (_m, kw: string, name: string, val: string, ty: string, semi: string) =>
          `${kw}${name}: ${ty} = ${val}${semi}`
      );
      if (updated !== next) {
        next = updated;
        fixes.push('Moved : Type before =');
      }
    }

    if (want('SPID3R_FN_SYNTAX')) {
      const updated = next.replace(
        /^(\s*(?:export\s+)?(?:public\s+|private\s+)?(?:async\s+)?)function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
        '$1fn $2('
      );
      if (updated !== next) {
        next = updated;
        fixes.push('function -> fn');
      }
    }

    if (want('SPID3R_STRICT_EQ')) {
      const updated = next.replace(/===/g, '==').replace(/!==/g, '!=');
      if (updated !== next) {
        next = updated;
        fixes.push('=== / !== -> == / !=');
      }
    }

    if (want('SPID3R_INC_DEC')) {
      const updated = next
        .replace(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\+\+/g, '$1 += 1')
        .replace(/\b([A-Za-z_][A-Za-z0-9_]*)\s*--/g, '$1 -= 1');
      if (updated !== next) {
        next = updated;
        fixes.push('++ / -- -> += 1 / -= 1');
      }
    }

    if (want('SPID3R_FOR_PARENS')) {
      const updated = next.replace(
        /^(\s*)for\s*\(\s*(?:let\s+|[A-Za-z_]).+?\)\s*\{(.*)$/,
        (full) => {
          const fm = /^(\s*)for\s*\(\s*(.+?)\s*\)\s*\{(.*)$/.exec(full);
          return fm ? `${fm[1]}for ${fm[2]} {${fm[3]}` : full;
        }
      );
      if (updated !== next) {
        next = updated;
        fixes.push('Removed parens around for loop');
      }
    }

    if (want('SPID3R_SWITCH')) {
      const sm = /^(\s*)switch\s*\((.+)\)\s*\{(.*)$/.exec(next);
      if (sm) {
        next = `${sm[1]}match (${sm[2].trim()}) {${sm[3]}`;
        fixes.push('switch -> match');
      }
    }

    if (want('SPID3R_MATCH_PARENS')) {
      const mm = /^(\s*)match\s+([^(={\n]+?)\s*\{(.*)$/.exec(next);
      if (mm) {
        next = `${mm[1]}match (${mm[2].trim()}) {${mm[3]}`;
        fixes.push('Wrapped match subject in ()');
      }
    }

    if (want('SPID3R_LITERAL')) {
      const updated = next
        .replace(/\bTrue\b/g, 'true')
        .replace(/\bFalse\b/g, 'false')
        .replace(/\b(?:None|nil|undefined)\b/g, 'null');
      if (updated !== next) {
        next = updated;
        fixes.push('Normalized bool/null literal');
      }
    }

    return next;
  });

  if (want('SPID3R_SEMI')) {
    const trimmed = code.trim();
    if (needsSpid3rSemicolon(trimmed)) {
      const trailingWs = /\s*$/.exec(code)?.[0] ?? '';
      code = `${code.slice(0, code.length - trailingWs.length)};${trailingWs}`;
      fixes.push('Added missing semicolon');
    }
  }

  return { line: `${code}${commentPart}`, fixes };
}

export function detectCodeIssues(
  code: string,
  lang?: string,
  opts: { singleLine?: boolean } = {}
): MagicFixIssue[] {
  const family = normalizeLang(lang);
  const normalized = String(code ?? '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const issues: MagicFixIssue[] = [];

  if (family === 'json') {
    if (/,\s*[}\]]/.test(normalized)) {
      issues.push({ line: 1, code: 'JSON_TRAILING_COMMA', message: 'Remove trailing comma in JSON' });
    }
    try {
      JSON.parse(normalized);
    } catch (err) {
      issues.push({ line: 1, code: 'JSON_SYNTAX', message: (err as Error).message || 'Invalid JSON syntax' });
    }
    return issues;
  }

  lines.forEach((line, idx) => {
    const ln = idx + 1;
    const { codePart } = splitTrailingLineComment(line);
    const trimmed = codePart.trim();
    if (!trimmed) return;

    if (family === 'spid3r') {
      if (convertSingleQuotesToDouble(codePart).changed) {
        issues.push({ line: ln, code: 'SPID3R_SINGLE_QUOTE', message: 'Use double quotes "..." for Spid3r strings (E1100)' });
      }
      if (/\bprintln!\s*\(|\bprint!\s*\(|\bconsole\.log\s*\(/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_PRINTLN', message: "Use Spid3r's println(...) / print(...)" });
      }
      if (/\s*->\s*void\b/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_VOID', message: "Remove '-> void' (omit return type for void in Spid3r, E1304)" });
      }
      if (RUST_OR_BAD_TYPE_PAT.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_TYPE', message: 'Use valid Spid3r type (int / float / string / bool)' });
      }
      if (/\blet\s+mut\s+/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_MUT', message: "Spid3r variables use 'let', not 'let mut'" });
      }
      if (/^\s*let\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*.+?\s*:\s*[A-Za-z_][A-Za-z0-9_<>\[\]]*\s*;?\s*$/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_LET_COLON', message: 'Put : Type before = in typed let (E1027)' });
      }
      if (/^\s*(?:export\s+)?(?:public\s+|private\s+)?(?:async\s+)?function\s+[A-Za-z_]/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_FN_SYNTAX', message: "Use 'fn' instead of 'function' in Spid3r" });
      }
      if (/===|!==/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_STRICT_EQ', message: "Use '==' / '!=' instead of '===' / '!==' (E1027)" });
      }
      if (/\b[A-Za-z_][A-Za-z0-9_]*\s*(?:\+\+|--)/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_INC_DEC', message: "Use '+= 1' / '-= 1' instead of '++' / '--' (E1027)" });
      }
      if (/^\s*for\s*\(/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_FOR_PARENS', message: "Remove parentheses around 'for' header in Spid3r (E1023)" });
      }
      if (/^\s*switch\s*\(/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_SWITCH', message: "Use 'match (expr) { ... }' in Spid3r" });
      }
      if (/^\s*match\s+[^(={\n]+\{/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_MATCH_PARENS', message: 'Wrap match expression in parentheses: match (expr) {' });
      }
      if (/\b(?:True|False|None|nil|undefined)\b/.test(codePart)) {
        issues.push({ line: ln, code: 'SPID3R_LITERAL', message: 'Use true / false / null in Spid3r' });
      }
      if (needsSpid3rSemicolon(trimmed)) {
        issues.push({ line: ln, code: 'SPID3R_SEMI', message: 'Add missing trailing semicolon (E1027)' });
      }
    } else if (family === 'jsts') {
      if (/^\s*(?:export\s+)?var\s+/.test(line)) {
        issues.push({ line: ln, code: 'JS_VAR', message: "Use 'let' instead of 'var'" });
      }
      if (/[^=!]==[^=]/.test(line) && !/==\s*(?:null|undefined)\b/.test(line)) {
        issues.push({ line: ln, code: 'JS_EQ', message: "Use strict equality '==='" });
      }
      if (/[^!]!=[^=]/.test(line) && !/!=\s*(?:null|undefined)\b/.test(line)) {
        issues.push({ line: ln, code: 'JS_NEQ', message: "Use strict inequality '!=='" });
      }
    }
  });

  if (!opts.singleLine) {
    const { openBraces, closeBraces, openParens, closeParens } = countDelimiters(normalized);
    if (openBraces > closeBraces) {
      issues.push({
        line: lines.length,
        code: 'UNCLOSED_BRACE',
        message: `Missing ${openBraces - closeBraces} closing '}'`,
      });
    }
    if (openParens > closeParens) {
      issues.push({
        line: lines.length,
        code: 'UNCLOSED_PAREN',
        message: `Missing ${openParens - closeParens} closing ')'`,
      });
    }
  }

  return issues;
}

export function applyLocalMagicFixes(
  code: string,
  lang?: string,
  opts: { singleLine?: boolean } = {}
): MagicFixResult {
  const family = normalizeLang(lang);
  const original = String(code ?? '');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const normalized = original.replace(/\r\n/g, '\n');
  const issues = detectCodeIssues(normalized, lang, opts);
  const applied = new Set<string>();

  if (family === 'json') {
    let candidate = normalized
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/([{,]\s*)'([A-Za-z0-9_$-]+)'\s*:/g, '$1"$2":');
    if (candidate !== normalized) applied.add('Removed trailing commas / normalized keys');
    try {
      const parsed = JSON.parse(candidate);
      candidate = JSON.stringify(parsed, null, 2) + (normalized.endsWith('\n') ? '\n' : '');
      if (candidate !== normalized) applied.add('Formatted valid JSON');
    } catch {
      /* keep best-effort cleanup if syntax still incomplete */
    }
    const finalText = eol === '\r\n' ? candidate.replace(/\n/g, '\r\n') : candidate;
    return {
      fixedCode: finalText,
      changed: finalText !== original,
      issues,
      appliedFixes: [...applied],
    };
  }

  const lines = normalized.split('\n').map((line) => {
    let next = line;
    if (family === 'spid3r') {
      const res = fixSingleSpid3rLine(line);
      next = res.line;
      for (const f of res.fixes) applied.add(f);
    } else if (family === 'jsts') {
      const varFixed = next.replace(/^(\s*(?:export\s+)?)var\b/, '$1let');
      if (varFixed !== next) {
        next = varFixed;
        applied.add('var -> let');
      }
      const eqFixed = next
        .replace(/([^=!])==([^=])/g, (_m, a: string, b: string) => `${a}===${b}`)
        .replace(/([^!])!=([^=])/g, (_m, a: string, b: string) => `${a}!==${b}`);
      if (eqFixed !== next) {
        next = eqFixed;
        applied.add('== / != -> === / !==');
      }
    }
    return next;
  });

  let joined = lines.join('\n');
  if (!opts.singleLine) {
    const { openBraces, closeBraces, openParens, closeParens } = countDelimiters(joined);
    if (openParens > closeParens) {
      joined += ')'.repeat(openParens - closeParens);
      applied.add('Balanced missing )');
    }
    if (openBraces > closeBraces) {
      const needsNewline = joined.length > 0 && !joined.endsWith('\n');
      joined += (needsNewline ? '\n' : '') + Array(openBraces - closeBraces).fill('}').join('\n');
      applied.add('Closed unclosed } block(s)');
    }
  }

  const finalText = eol === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined;
  return {
    fixedCode: finalText,
    changed: finalText !== original,
    issues,
    appliedFixes: [...applied],
  };
}

/**
 * Fixes ONLY lines `startLine..endLine` (1-indexed inclusive) inside `code`,
 * leaving every other line byte-for-byte unchanged.
 */
export function applyMagicFixToLineRange(
  code: string,
  lang: string | undefined,
  startLine: number,
  endLine: number
): { fixedCode: string; changed: boolean; appliedFixes: string[] } {
  const original = String(code ?? '');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const normalized = original.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const lo = Math.max(1, Math.min(lines.length, Math.min(startLine, endLine)));
  const hi = Math.max(lo, Math.min(lines.length, Math.max(startLine, endLine)));
  const slice = lines.slice(lo - 1, hi).join('\n');
  const res = applyLocalMagicFixes(slice, lang, { singleLine: lo === hi });
  if (!res.changed) return { fixedCode: original, changed: false, appliedFixes: [] };
  const replacementLines = res.fixedCode.split('\n');
  lines.splice(lo - 1, hi - lo + 1, ...replacementLines);
  const joined = lines.join('\n');
  const finalText = eol === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined;
  return {
    fixedCode: finalText,
    changed: finalText !== original,
    appliedFixes: res.appliedFixes,
  };
}

/**
 * Finds function declarations and their balanced brace span (`startLine..endLine`,
 * 1-based inclusive) so Monaco CodeLens / Lightbulb actions can show VS Code-style
 * inline Magic Fix actions above every function.
 */
export function findFunctionsInSource(text: string, lang?: string): EditorFunctionBlock[] {
  const family = normalizeLang(lang);
  if (family === 'json' || family === 'other') return [];

  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const out: EditorFunctionBlock[] = [];

  const declPatterns =
    family === 'spid3r'
      ? [/^\s*(?:public\s+|private\s+|async\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/]
      : [
          /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/,
          /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>\s*\{/,
        ];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let fnName: string | null = null;
    for (const pat of declPatterns) {
      const m = pat.exec(line);
      if (m?.[1]) {
        fnName = m[1];
        break;
      }
    }
    if (!fnName) continue;

    let depth = 0;
    let sawOpen = false;
    let endIdx = i;
    for (let j = i; j < lines.length; j += 1) {
      const cur = lines[j];
      for (const ch of cur) {
        if (ch === '{') {
          depth += 1;
          sawOpen = true;
        } else if (ch === '}') {
          depth -= 1;
        }
      }
      endIdx = j;
      if (sawOpen && depth <= 0) break;
    }
    out.push({
      name: fnName,
      startLine: i + 1,
      endLine: Math.max(i + 1, endIdx + 1),
    });
  }

  return out;
}

/** Unwraps optional leading/trailing triple-backtick markdown fence if an AI reply returned one. */
export function stripCodeFence(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  const match = /^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(trimmed);
  if (match) return match[1];
  const single = /^```[^\r\n]*\s+([\s\S]*?)```\s*$/.exec(trimmed);
  if (single) return single[1].trim();
  return trimmed;
}

/** Applies a single diagnostic fix at `issue.line` without touching unrelated lines. */
export function applySingleIssueFix(
  code: string,
  lang: string | undefined,
  issue: MagicFixIssue
): { fixedCode: string; changed: boolean; summary: string } {
  const original = String(code ?? '');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const normalized = original.replace(/\r\n/g, '\n');

  if (issue.code === 'JSON_TRAILING_COMMA' || issue.code === 'JSON_SYNTAX') {
    const res = applyLocalMagicFixes(original, 'json');
    return { fixedCode: res.fixedCode, changed: res.changed, summary: issue.message };
  }

  if (issue.code === 'UNCLOSED_PAREN') {
    const { openParens, closeParens } = countDelimiters(normalized);
    if (openParens > closeParens) {
      const next = normalized + ')'.repeat(openParens - closeParens);
      const out = eol === '\r\n' ? next.replace(/\n/g, '\r\n') : next;
      return { fixedCode: out, changed: out !== original, summary: 'Balanced missing )' };
    }
  }

  if (issue.code === 'UNCLOSED_BRACE') {
    const { openBraces, closeBraces } = countDelimiters(normalized);
    if (openBraces > closeBraces) {
      const needsNewline = normalized.length > 0 && !normalized.endsWith('\n');
      const next = normalized + (needsNewline ? '\n' : '') + Array(openBraces - closeBraces).fill('}').join('\n');
      const out = eol === '\r\n' ? next.replace(/\n/g, '\r\n') : next;
      return { fixedCode: out, changed: out !== original, summary: "Closed missing '}'" };
    }
  }

  const lines = normalized.split('\n');
  const idx = Math.max(0, Math.min(lines.length - 1, issue.line - 1));
  let line = lines[idx] ?? '';
  const prevLine = line;

  switch (issue.code) {
    case 'JS_VAR':
      line = line.replace(/^(\s*(?:export\s+)?)var\b/, '$1let');
      break;
    case 'JS_EQ':
      line = line.replace(/([^=!])==([^=])/g, (_m, a: string, b: string) => `${a}===${b}`);
      break;
    case 'JS_NEQ':
      line = line.replace(/([^!])!=([^=])/g, (_m, a: string, b: string) => `${a}!==${b}`);
      break;
    default: {
      if (normalizeLang(lang) === 'spid3r' && issue.code.startsWith('SPID3R_')) {
        line = fixSingleSpid3rLine(line, issue.code).line;
      } else {
        const singleRes = applyLocalMagicFixes(line, lang, { singleLine: true });
        if (singleRes.changed) line = singleRes.fixedCode;
      }
      break;
    }
  }

  if (line !== prevLine) {
    lines[idx] = line;
    const joined = lines.join('\n');
    const out = eol === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined;
    return { fixedCode: out, changed: true, summary: `L${issue.line}: ${issue.message}` };
  }

  return { fixedCode: original, changed: false, summary: issue.message };
}
