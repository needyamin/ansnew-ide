/**
 * Deterministic repairs for errors the compiler points at precisely enough to
 * fix without inference.
 *
 * E1027 is the case that motivated this module. The compiler reports a missing
 * semicolon in one of two shapes, and in the common one the location is a trap:
 *
 *   expected ';' to end this let (before keyword 'if' on line 3)
 *       → the named line IS the broken one; append `;` to it.
 *
 *   expected ';' after expression, found keyword 'if'
 *       → the named line is the line AFTER the mistake. The `;` belongs at the
 *         end of the previous non-blank line.
 *
 * Measured with the repair loop: a 1.5 B model given the second message edits
 * the line the compiler names — the `if` — and the error survives. The fix is
 * mechanical, so it is done here, and the compiler verifies the result before
 * anything is offered.
 *
 * Pure: no filesystem, no inference. The caller re-runs `spid3r check` on the
 * returned text and refuses anything that still fails, so a wrong guess here
 * costs one compiler run, not a broken file.
 */

/** "expected ';' to end this let (before keyword 'if' on line 3)" */
const ENDS_THIS_RE = /expected ';' to end this/;

/** "expected ';' after expression, found keyword 'if'" */
const AFTER_EXPRESSION_RE = /expected ';' after expression/;

/** An expression that provably continues on the next line. */
const CONTINUES_RE = /[-+*/%,&|(<!=?:]$/;

/** "expected ';' after let, found Colon" — annotation written after the value. */
const LET_AFTER_VALUE_COLON_RE = /expected ';' after let, found colon/i;

/** "expected '=' before the value, found Colon" — annotation on a destructuring. */
const LET_DESTRUCTURE_COLON_RE = /expected '=' before the value, found colon/i;

/** A type that may be deleted whole: `int`, `list<int>`, `T?`, `int | string`. */
const TYPE_SHAPE_RE =
  /^\s*[A-Za-z_][\w.]*(?:\s*<[^<>]*>)?\s*\??(?:\s*\|\s*[A-Za-z_][\w.]*(?:\s*<[^<>]*>)?\s*\??)*\s*$/;

/** `(int, int)` — a tuple type, legal in the same position. */
const TUPLE_TYPE_RE = /^\s*\(\s*[A-Za-z_][\w.]*\s*(?:,\s*[A-Za-z_][\w.]*\s*)*\)\s*$/;

/**
 * The conversion built-ins the compiler's own E1302 help text names:
 * "use `any` to opt out, or convert explicitly with string(x) / int(x) /
 * float(x)". Only these may be *introduced* by a deterministic fix; anything
 * else would be inventing an API the language may not have.
 */
const CAST_NAMES = new Set(['string', 'int', 'float']);

/** "return type mismatch: expected int, got string" — E1302, verbatim v1.7.1. */
const RETURN_MISMATCH_RE =
  /^return type mismatch: expected ([A-Za-z_][A-Za-z0-9_]*), got ([A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * Steps over a string/char literal starting at `i`; returns `i` otherwise.
 * Mirrors `skipNonCode` in patch.js (comment forms omitted: a `//` here means
 * the statement already ended, which the line guards reject upstream).
 */
function skipLiteral(text, i) {
  const ch = text[i];
  if (ch === '"' || ch === "'" || ch === '`') {
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === '\\') {
        j += 2;
        continue;
      }
      if (text[j] === ch) return j + 1;
      if (text[j] === '\n') return j; // unterminated — never cross the line
      j += 1;
    }
    return text.length;
  }
  return i;
}

/**
 * When `expr` is exactly one call to `name` — `string(t)`, not
 * `string(t) + "x"` — returns the argument list inside the parentheses,
 * else null. The parentheses must balance and the call must end the
 * expression: anything after the closing paren means the value is built
 * from more than this cast, and its intent is not decidable here.
 */
function castCallArgument(expr, name) {
  const s = expr.trim();
  if (!s.startsWith(`${name}(`)) return null;
  let depth = 0;
  for (let i = name.length; i < s.length; i += 1) {
    const next = skipLiteral(s, i);
    if (next !== i) {
      i = next - 1;
      continue;
    }
    const ch = s[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        if (i !== s.length - 1) return null; // trailing text after the call
        const inner = s.slice(name.length + 1, i).trim();
        return inner || null;
      }
    }
  }
  return null; // unbalanced — not a single call
}

/**
 * True when the expression carries no operator at the top level: one literal,
 * identifier, member chain or call. `t`, `self.n`, `foo(1, 2)` are simple;
 * `"big " + string(t)` is not — wrapping a sentence in `int(...)` would
 * compile and still be the wrong repair, so anything composed is left to the
 * model, which has the surrounding context.
 */
function isSimpleExpr(expr) {
  const s = expr.trim();
  if (!s) return false;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const next = skipLiteral(s, i);
    if (next !== i) {
      i = next - 1;
      continue;
    }
    const ch = s[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (depth === 0 && '+-*/%&|!<>=?:'.includes(ch)) return false;
  }
  return depth === 0;
}

/**
 * True when the line carries a `//` comment outside any string literal.
 * A regex cannot do this in one pass (the comment may be followed by nothing,
 * but the rest of the line may contain a URL like `http://…`), so it is
 * scanned character by character, mirroring `skipNonCode` in patch.js.
 */
function endsInLineComment(line) {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i += 1;
      while (i < line.length && line[i] !== ch) {
        if (line[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') return true;
  }
  return false;
}

/**
 * Appends the semicolons E1027 asks for.
 *
 * Guards are deliberately conservative: a line that already ends in `;`, opens
 * or closes a block, ends in an operator, or ends in a comment is left alone,
 * because appending there cannot be what the parser wants. Anything skipped
 * simply falls back to the model repair, which is slower but not dumber.
 *
 * @param {string} source the candidate file (the one that failed `check`)
 * @param {object|Array<object>} diagnostics compiler errors from `check --json`
 * @returns {{ok: true, text: string, fixes: number[]}
 *          | {ok: false, error: string}}
 */
export function semicolonFixes(source, diagnostics) {
  const src = String(source ?? '');
  const list = Array.isArray(diagnostics) ? diagnostics : [diagnostics];
  const lines = src.split('\n');
  /** 0-based line index → replacement text. */
  const edit = new Map();

  for (const d of list) {
    if (!d || String(d.code) !== 'E1027' || String(d.phase ?? 'parser') !== 'parser') continue;
    const message = String(d.message ?? '');
    const line1 = Number(d.line);
    if (!Number.isFinite(line1) || line1 < 1 || line1 > lines.length) continue;
    if (!ENDS_THIS_RE.test(message) && !AFTER_EXPRESSION_RE.test(message)) continue;

    // The "after expression" shape names the FOLLOWING line; the semicolon
    // belongs on the last line of the expression, so walk up over blanks.
    let idx = (ENDS_THIS_RE.test(message) ? line1 : line1 - 1) - 1;
    let hops = 0;
    while (idx >= 0 && hops <= 3 && !lines[idx].trim()) {
      idx -= 1;
      hops += 1;
    }
    if (idx < 0) continue;

    const raw = lines[idx];
    const m = /^(.*?)(\r?)$/.exec(raw);
    const body = m[1];
    const cr = m[2];
    const trimmed = body.trimEnd();
    if (!trimmed) continue;
    if (/;$/.test(trimmed)) continue; // already terminated — the error is elsewhere
    if (/[{}]$/.test(trimmed)) continue; // a block boundary, not an expression end
    if (CONTINUES_RE.test(trimmed)) continue; // the expression is still open below
    if (endsInLineComment(trimmed)) continue; // the statement ended above the comment

    const fixed = `${trimmed};${cr}`;
    if (fixed !== raw) edit.set(idx, fixed);
  }

  if (!edit.size) {
    return { ok: false, error: 'no line the compiler points at can take a semicolon' };
  }
  const out = [...lines];
  for (const [i, v] of edit) out[i] = v;
  return { ok: true, text: out.join('\n'), fixes: [...edit.keys()].map((i) => i + 1) };
}

/**
 * Removes a type annotation that the compiler found in the wrong place.
 *
 * Measured on v1.7.1: `let x: int = 1;` is legal, but the annotation is only
 * accepted BEFORE the `=`. A model that has seen too much TypeScript and Rust
 * writes the annotation after the value instead —
 *
 *   let x = 1: int;                  → E1027 "expected ';' after let, found Colon"
 *   let (a, b): (int, int) = (1, 2); → E1027 "expected '=' before the value, found Colon"
 *
 * and in both shapes the diagnostic's column lands exactly on the colon, which
 * makes the repair positional rather than a guess: delete the colon and the
 * type that follows it, up to the terminator the message names (`;`/`,` for the
 * first shape, `=` for the second). The declared type is redundant here —
 * Spid3r infers it — so dropping it cannot change what the statement means.
 *
 * Deliberately conservative. The deleted slice must parse as a type
 * (`int`, `list<int>`, `T?`, `int | string`, `(int, int)`); anything else — an
 * expression, a call, a map literal — is left for the model repair. A generic
 * type containing a comma (`map<string, int>`) is also skipped, because the
 * scanner treats that comma as the terminator and the slice then fails the
 * shape test. Coverage is traded for never deleting code.
 *
 * Pure: no filesystem, no inference. The caller re-runs `spid3r check` on the
 * returned text and refuses anything that still fails.
 *
 * @param {string} source the candidate file (the one that failed `check`)
 * @param {object|Array<object>} diagnostics compiler errors from `check --json`
 * @returns {{ok: true, text: string, fixes: number[]}
 *          | {ok: false, error: string}}
 */
export function letTypeFixes(source, diagnostics) {
  const src = String(source ?? '');
  const list = Array.isArray(diagnostics) ? diagnostics : [diagnostics];
  const lines = src.split('\n');
  /** 0-based line index → [start, end) ranges to delete. */
  const deletions = new Map();

  for (const d of list) {
    if (!d || String(d.code) !== 'E1027' || String(d.phase ?? 'parser') !== 'parser') continue;
    const message = String(d.message ?? '');
    const afterValue = LET_AFTER_VALUE_COLON_RE.test(message);
    const destructure = LET_DESTRUCTURE_COLON_RE.test(message);
    if (!afterValue && !destructure) continue;

    const line1 = Number(d.line);
    const col1 = Number(d.col);
    if (!Number.isFinite(line1) || line1 < 1 || line1 > lines.length) continue;
    const line = lines[line1 - 1];

    // Trust the reported column when it really is a colon; fall back to the
    // first one on the line so a shifted diagnostic still gets a chance.
    let colon = Number.isFinite(col1) && col1 >= 1 && line[col1 - 1] === ':' ? col1 - 1 : line.indexOf(':');
    if (colon < 0) continue;
    if (!/\blet\b/.test(line.slice(0, colon))) continue;

    const end = findTerminator(line, colon + 1, afterValue ? [';', ','] : ['=']);
    if (end < 0) continue;
    // Do not swallow the separator space: deleting `: (int, int) ` leaves
    // `let (a, b)= (1, 2);`, which compiles but reads like a typo.
    let stop = end;
    while (stop - 1 > colon && /\s/.test(line[stop - 1])) stop -= 1;
    const annotation = line.slice(colon + 1, stop);
    if (!/[A-Za-z_]/.test(annotation)) continue;
    if (!TYPE_SHAPE_RE.test(annotation) && !TUPLE_TYPE_RE.test(annotation)) continue;

    const ranges = deletions.get(line1 - 1) ?? [];
    ranges.push([colon, stop]);
    deletions.set(line1 - 1, ranges);
  }

  if (!deletions.size) return { ok: false, error: 'no misplaced let annotation to remove' };

  const out = [...lines];
  for (const [i, ranges] of deletions) {
    let line = out[i];
    // Right to left, so the earlier offsets on this line stay valid.
    for (const [start, end] of [...ranges].sort((a, b) => b[0] - a[0])) {
      line = line.slice(0, start) + line.slice(end);
    }
    out[i] = line;
  }
  return { ok: true, text: out.join('\n'), fixes: [...deletions.keys()].map((i) => i + 1) };
}

/**
 * Index of the first wanted character at bracket depth 0, skipping string
 * literals. `=>`, `==`, `!=`, `<=` and `>=` are not terminators.
 */
function findTerminator(line, from, wanted) {
  let depth = 0;
  for (let i = from; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i += 1;
      while (i < line.length && line[i] !== ch) {
        if (line[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && wanted.includes(ch)) {
      if (ch === '=') {
        const next = line[i + 1];
        const prev = line[i - 1];
        if (next === '>' || next === '=' || prev === '=' || prev === '!' || prev === '<' || prev === '>') continue;
      }
      return i;
    }
  }
  return -1;
}

/**
 * Appends what E1302 asks for: the return value must match the declared type.
 *
 * The compiler names both sides (`expected int, got string`) and points at the
 * offending `return` line itself — verified against v1.7.1, the line/col land
 * on the `return` keyword. Two shapes are mechanical, because the *declared*
 * return type is the contract the rest of the program was written against:
 *
 *   - the value is already a cast to the wrong type: `return string(t);` in a
 *     `-> int` function. Strip the cast — `return t;`.
 *   - the value is one plain expression and the expected type is a conversion
 *     the compiler's own help names: `return 5;` in a `-> string` function
 *     becomes `return string(5);`.
 *
 * Everything else — `return "big " + string(t);` above all — is left alone.
 * What the value should have been is not decidable from one line, and a
 * guessed wrap compiles while still being wrong. Those fall to the model
 * repair unchanged.
 *
 * Pure: no filesystem, no inference. The caller re-runs `spid3r check` on the
 * returned text and refuses anything that still fails, so a wrong guess here
 * costs one compiler run, not a broken file.
 *
 * @param {string} source the candidate file (the one that failed `check`)
 * @param {object|Array<object>} diagnostics compiler errors from `check --json`
 * @returns {{ok: true, text: string, fixes: number[]}
 *          | {ok: false, error: string}}
 */
export function returnTypeFixes(source, diagnostics) {
  const src = String(source ?? '');
  const list = Array.isArray(diagnostics) ? diagnostics : [diagnostics];
  const lines = src.split('\n');
  /** 0-based line index → replacement text. */
  const edit = new Map();

  for (const d of list) {
    if (!d || String(d.code) !== 'E1302' || String(d.phase ?? 'semantic') !== 'semantic') continue;
    const m = RETURN_MISMATCH_RE.exec(String(d.message ?? ''));
    if (!m) continue;
    const expected = m[1];
    const got = m[2];
    const line1 = Number(d.line);
    if (!Number.isFinite(line1) || line1 < 1 || line1 > lines.length) continue;
    if (edit.has(line1 - 1)) continue; // one fix per line; the compiler sees the next one

    const raw = lines[line1 - 1];
    const mm = /^(.*?)(\r?)$/.exec(raw);
    const body = mm[1];
    const cr = mm[2];
    const trimmed = body.trim();
    // The compiler names the `return` keyword. A line that is not a complete
    // single-line `return …;` statement cannot be repaired blindly here.
    const stmt = /^return\b(.+);$/.exec(trimmed);
    if (!stmt) continue;
    const expr = stmt[1].trim();
    if (!expr) continue; // bare `return;` — nothing to convert

    let replacement = null;
    const inner = castCallArgument(expr, got);
    if (inner) {
      // `return string(t);` declared `-> int`: the cast to the wrong type is
      // the mistake, and the value underneath is what the declaration wants.
      replacement = `return ${inner};`;
    } else if (CAST_NAMES.has(expected) && isSimpleExpr(expr)) {
      // `return 5;` declared `-> string`: the conversion the compiler's own
      // help recommends, applied to a value whose shape is not in question.
      replacement = `return ${expected}(${expr});`;
    }
    if (!replacement || replacement === trimmed) continue;

    const indent = body.slice(0, body.length - body.trimStart().length);
    edit.set(line1 - 1, `${indent}${replacement}${cr}`);
  }

  if (!edit.size) {
    return { ok: false, error: 'no named return line has a mechanically fixable type mismatch' };
  }
  const out = [...lines];
  for (const [i, v] of edit) out[i] = v;
  return { ok: true, text: out.join('\n'), fixes: [...edit.keys()].map((i) => i + 1) };
}
