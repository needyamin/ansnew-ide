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
  if (/^(let|return)\b/.test(trimmed)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_.\[\]]*\s*=\s*.+$/.test(trimmed)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_.]*\([^;]*\)$/.test(trimmed) && !/^(if|while|for|match|fn|public|async)\b/.test(trimmed)) {
    return true;
  }
  return false;
}

export function detectCodeIssues(code: string, lang?: string): MagicFixIssue[] {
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
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//')) return;

    if (family === 'spid3r') {
      if (/\bprintln!\s*\(/.test(line)) {
        issues.push({ line: ln, code: 'SPID3R_PRINTLN', message: "Use Spid3r's print(...) instead of Rust println!(...)" });
      }
      if (/(\b(?:i32|i64|u32|u64|usize|f32|f64|str|String|bool)\b)/.test(line) && /[:->]\s*(?:i32|i64|u32|u64|usize|f32|f64|str|String|bool)\b/.test(line)) {
        issues.push({ line: ln, code: 'SPID3R_TYPE', message: 'Replace Rust type annotation with Spid3r type (int/float/string/boolean)' });
      }
      if (/\blet\s+mut\s+/.test(line)) {
        issues.push({ line: ln, code: 'SPID3R_MUT', message: "Spid3r variables use 'let', not 'let mut'" });
      }
      if (/^\s*match\s+[^(={\n]+\{/.test(line)) {
        issues.push({ line: ln, code: 'SPID3R_MATCH_PARENS', message: 'Wrap match expression in parentheses: match (expr) {' });
      }
      if (needsSpid3rSemicolon(trimmed)) {
        issues.push({ line: ln, code: 'SPID3R_SEMI', message: 'Add missing trailing semicolon' });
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

  return issues;
}

export function applyLocalMagicFixes(code: string, lang?: string): MagicFixResult {
  const family = normalizeLang(lang);
  const original = String(code ?? '');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const normalized = original.replace(/\r\n/g, '\n');
  const issues = detectCodeIssues(normalized, lang);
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
      if (/\bprintln!\s*\(/.test(next)) {
        next = next.replace(/\bprintln!\s*\(/g, 'print(');
        applied.add('println! -> print');
      }
      const beforeTypes = next;
      next = next.replace(
        /(\b[A-Za-z_][A-Za-z0-9_]*\s*:\s*|->\s*)(i32|i64|u32|u64|usize|f32|f64|String|str|bool)\b/g,
        (_m, prefix: string, ty: string) => {
          if (ty === 'f32' || ty === 'f64') return `${prefix}float`;
          if (ty === 'str' || ty === 'String') return `${prefix}string`;
          if (ty === 'bool') return `${prefix}boolean`;
          return `${prefix}int`;
        }
      );
      if (next !== beforeTypes) applied.add('Mapped Rust types -> Spid3r types');

      if (/\blet\s+mut\s+/.test(next)) {
        next = next.replace(/\blet\s+mut\s+/g, 'let ');
        applied.add('let mut -> let');
      }

      const matchPat = /^(\s*)match\s+([^(={\n]+?)\s*\{(.*)$/;
      const mm = matchPat.exec(next);
      if (mm) {
        next = `${mm[1]}match (${mm[2].trim()}) {${mm[3]}`;
        applied.add('Wrapped match condition in ()');
      }

      const trimmed = next.trim();
      if (needsSpid3rSemicolon(trimmed)) {
        const trailingWs = /\s*$/.exec(next)?.[0] ?? '';
        next = `${next.slice(0, next.length - trailingWs.length)};${trailingWs}`;
        applied.add('Added missing semicolons');
      }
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

  const finalText = eol === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined;
  return {
    fixedCode: finalText,
    changed: finalText !== original,
    issues,
    appliedFixes: [...applied],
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
