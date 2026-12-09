/**
 * Deterministic repair tests — the E1027 and E1302 fixes.
 *
 * E1027: the compiler reports a missing semicolon on the line AFTER the
 * mistake in the common shape, so a model asked to repair it edits the wrong
 * line. E1302: "return type mismatch" names both types and points at the
 * `return` line itself, so stripping a wrong cast (or wrapping one plain
 * value in the declared conversion) is mechanical — while a composed value
 * like `"big " + string(t)` is not decidable from one line and must be left
 * to the model.
 *
 * These tests pin the behaviour of both fixes: which lines are repaired, and
 * which are left alone because the change there cannot be what is meant.
 *
 * Every message below is copied verbatim from `spid3r check --json` (v1.7.1).
 */
import { test, ok, eq, includes, notIncludes } from './harness.mjs';
import { semicolonFixes, returnTypeFixes } from '../../server/ai/repairs.js';

/** The diagnostic shape for `println("a")` (no `;`) followed by `if`. */
const AFTER_EXPRESSION = {
  severity: 'error',
  code: 'E1027',
  phase: 'parser',
  message: "expected ';' after expression, found keyword 'if'",
  line: 3,
  col: 5,
};

/** The diagnostic shape for a `let` without its semicolon. */
const ENDS_THIS_LET = {
  severity: 'error',
  code: 'E1027',
  phase: 'parser',
  message: "expected ';' to end this let (before keyword 'if' on line 3)",
  line: 2,
  col: 13,
};

/**
 * The E1302 shapes are built per-test by `RETURN_AT(line, expected, got)` —
 * the diagnostic must point at the actual `return` line of the fixture, which
 * differs per case.
 */

export function runRepairTests() {
  console.log('\ndeterministic repairs');

  test('a call statement missing its semicolon gets one, on the line above the error', () => {
    const src = 'fn main() {\n    println("a")\n    if 1 > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    const fixed = semicolonFixes(src, AFTER_EXPRESSION);
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    println("a");');
    notIncludes(fixed.text, 'println("a")\n', 'the semicolon did not land');
    eq(fixed.fixes.join(','), '2', 'exactly one line was changed');
  });

  test('a let missing its semicolon gets one on the named line', () => {
    const src = 'fn main() {\n    let x = 1\n    if x > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    const fixed = semicolonFixes(src, ENDS_THIS_LET);
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    let x = 1;');
  });

  test('blank lines between the expression and the keyword are walked over', () => {
    const src = 'fn main() {\n    println("a")\n\n    if 1 > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    const fixed = semicolonFixes(src, { ...AFTER_EXPRESSION, line: 4 });
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    println("a");');
  });

  test('several missing semicolons are all fixed from one diagnostic list', () => {
    const src = 'fn main() {\n    println("a")\n    let x = 1\n    if x > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    const fixed = semicolonFixes(src, [
      { ...AFTER_EXPRESSION, line: 3 },
      { ...ENDS_THIS_LET, line: 3, message: "expected ';' to end this let (before keyword 'if' on line 4)" },
    ]);
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    println("a");');
    includes(fixed.text, '    let x = 1;');
    eq(fixed.fixes.length, 2);
  });

  test('CRLF buffers keep their line endings', () => {
    const src = 'fn main() {\r\n    println("a")\r\n    if 1 > 0 {\r\n        println("pos");\r\n    }\r\n    return 0;\r\n}\r\n';
    const fixed = semicolonFixes(src, AFTER_EXPRESSION);
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    println("a");\r\n');
    ok(!fixed.text.includes(';\n'), 'a bare LF leaked into a CRLF buffer');
  });

  test('a line that already ends in a semicolon is left alone', () => {
    const src = 'fn main() {\n    println("a");\n    if 1 > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    ok(!semicolonFixes(src, AFTER_EXPRESSION).ok, 'appended a semicolon to a terminated statement');
  });

  test('block boundaries and operators are never "fixed"', () => {
    // `if ... {` ends the diagnostic's previous line: appending would corrupt it.
    const block = 'fn main() {\n    if 1 > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    ok(!semicolonFixes(block, AFTER_EXPRESSION).ok, 'appended to a block-opening line');
    // `foo(1,` — the expression is still open; a semicolon there is wrong.
    const open = 'fn main() {\n    let x = foo(1,\n    if 1 > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    ok(!semicolonFixes(open, AFTER_EXPRESSION).ok, 'appended to a line whose expression continues');
  });

  test('a line ending in a comment is left alone', () => {
    const src = 'fn main() {\n    let x = 1 // keep this\n    if x > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    ok(!semicolonFixes(src, { ...AFTER_EXPRESSION, line: 3 }).ok, 'a semicolon was appended after a comment');
  });

  test('non-E1027 diagnostics are ignored', () => {
    const src = 'fn main() {\n    println("a")\n    if 1 > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';
    ok(!semicolonFixes(src, { ...AFTER_EXPRESSION, code: 'E1300' }).ok, 'fixed a semantic error as punctuation');
    ok(!semicolonFixes(src, { ...AFTER_EXPRESSION, phase: 'semantic' }).ok, 'fixed a semantic-phase error');
    ok(!semicolonFixes(src, null).ok, 'handled a null diagnostic');
    ok(!semicolonFixes(src, []).ok, 'handled an empty diagnostic list');
  });

  test('out-of-range lines are ignored, not fatal', () => {
    const src = 'fn main() {\n    return 0;\n}\n';
    ok(!semicolonFixes(src, { ...AFTER_EXPRESSION, line: 99 }).ok, 'handled a line past the end of the file');
    ok(!semicolonFixes(src, { ...AFTER_EXPRESSION, line: 0 }).ok, 'handled a zero line');
  });

  console.log('\ndeterministic repairs — E1302 return types');

  /** An E1302 diagnostic pointing at the given 1-based line. */
  const RETURN_AT = (line, expected = 'int', got = 'string') => ({
    severity: 'error',
    code: 'E1302',
    phase: 'semantic',
    message: `return type mismatch: expected ${expected}, got ${got}`,
    line,
    col: 5,
    len: 6,
  });

  /** The sample_N body the failing proposal actually contained. */
  const SAMPLE_FN = (ret) =>
    `fn sample_271(a: int, b: int) -> int {\n    let t = a * 2 + b;\n    if t > 100 {\n        println("big " + string(t));\n    }\n    ${ret}\n}\n`;

  test('a cast to the wrong type is stripped, keeping the declared contract', () => {
    const fixed = returnTypeFixes(SAMPLE_FN('return string(t);'), RETURN_AT(6));
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    return t;');
    notIncludes(fixed.text, 'return string(t);', 'the wrong cast survived');
    eq(fixed.fixes.join(','), '6', 'exactly the return line was changed');
  });

  test('a plain value is wrapped in the declared conversion the compiler help names', () => {
    const src = 'fn g() -> string {\n    return 5;\n}\n';
    const fixed = returnTypeFixes(src, RETURN_AT(2, 'string', 'int'));
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    return string(5);');
  });

  test('a member chain is simple enough to wrap', () => {
    const src = 'fn g(o: Obj) -> string {\n    return self.n;\n}\n';
    const fixed = returnTypeFixes(src, RETURN_AT(2, 'string', 'int'));
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    return string(self.n);');
  });

  test('a composed value is left for the model — wrapping it would compile and still be wrong', () => {
    const src = SAMPLE_FN('return "big " + string(t);');
    ok(!returnTypeFixes(src, RETURN_AT(6)).ok, 'wrapped a string concatenation in int(...)');
  });

  test('only one cast layer is stripped per pass; the caller loop handles nesting', () => {
    const src = 'fn f(a: int) -> int {\n    return string(string(a));\n}\n';
    const fixed = returnTypeFixes(src, RETURN_AT(2));
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    return string(a);', 'stripped more than the outer cast in one pass');
  });

  test('a line the compiler does not name as a return is never touched', () => {
    const src = 'fn f(a: int) -> int {\n    let s = string(a);\n}\n';
    ok(!returnTypeFixes(src, RETURN_AT(2)).ok, 'rewrote a let statement as a return');
  });

  test('a bare return has nothing to convert', () => {
    const src = 'fn f(flag: bool) -> int {\n    return;\n}\n';
    ok(!returnTypeFixes(src, RETURN_AT(2)).ok, 'invented a value for a bare return');
  });

  test('CRLF buffers keep their line endings', () => {
    const src = SAMPLE_FN('return string(t);').replace(/\n/g, '\r\n');
    const fixed = returnTypeFixes(src, RETURN_AT(6));
    ok(fixed.ok, fixed.error);
    includes(fixed.text, '    return t;\r\n');
    ok(!fixed.text.includes(';\n'), 'a bare LF leaked into a CRLF buffer');
  });

  test('non-E1302 diagnostics are ignored', () => {
    const src = SAMPLE_FN('return string(t);');
    ok(!returnTypeFixes(src, { ...RETURN_AT(6), code: 'E1300' }).ok, 'fixed a non-E1302 code');
    ok(!returnTypeFixes(src, { ...RETURN_AT(6), phase: 'parser' }).ok, 'fixed a parser-phase error');
    ok(!returnTypeFixes(src, { ...RETURN_AT(6), message: 'something else entirely' }).ok, 'fixed an unrecognised message');
    ok(!returnTypeFixes(src, null).ok, 'handled a null diagnostic');
    ok(!returnTypeFixes(src, []).ok, 'handled an empty diagnostic list');
  });

  test('out-of-range lines are ignored, not fatal', () => {
    const src = SAMPLE_FN('return string(t);');
    ok(!returnTypeFixes(src, { ...RETURN_AT(6), line: 99 }).ok, 'handled a line past the end');
    ok(!returnTypeFixes(src, { ...RETURN_AT(6), line: 0 }).ok, 'handled a zero line');
  });

  test('several mismatched returns are fixed from one diagnostic list, one line each', () => {
    const src = 'fn f(a: int) -> int {\n    return string(a);\n    return string(a);\n}\n';
    const both = returnTypeFixes(src, [RETURN_AT(2), RETURN_AT(3)]);
    ok(both.ok, both.error);
    eq(both.fixes.length, 2, 'both return lines were repaired');
    eq((both.text.match(/return a;/g) ?? []).length, 2, 'each return was stripped once');
  });
}
