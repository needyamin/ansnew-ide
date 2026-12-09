/**
 * Patch engine tests — the part that decides where an edit lands.
 *
 * Each case below is a real failure that was reported as "same file edit not
 * working". They are written against `workspace/main.matrix`, so the shapes are
 * the language's own (an interface, a class with methods, nested match arms).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, ok, eq, includes } from './harness.mjs';
import { applyPatch, declSpans, minimalSpan, parseSearchReplace, stripFileDirective, trustRegion } from '../../server/ai/patch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'workspace', 'main.matrix'), 'utf8');

/** Applies the returned proposal the way the client does, and checks it. */
function reconstruct(baseline, result) {
  return baseline.slice(0, result.start) + result.replacement + baseline.slice(result.end);
}

export function runPatchTests() {
  console.log('\npatch engine');

  test('declSpans finds interface, class and nested methods', () => {
    const spans = declSpans(MAIN);
    const names = spans.map((s) => `${s.kind} ${s.name}`);
    ok(names.includes('interface Greetable'), `interface missing: ${names.join(', ')}`);
    ok(names.includes('class User'), 'class User missing');
    ok(names.some((n) => n === 'fn rank'), 'nested method rank missing');
    ok(spans.some((s) => s.depth > 0), 'nested declarations should report depth > 0');
  });

  test('declSpans records public visibility', () => {
    const spans = declSpans('public fn a() {}\nfn b() {}\npublic class C {}\n');
    eq(spans.find((s) => s.name === 'a')?.public, true);
    eq(spans.find((s) => s.name === 'b')?.public, false);
    eq(spans.find((s) => s.name === 'C')?.public, true);
  });

  test('an interface fragment anchors to the interface, not the whole file', () => {
    const reply = 'interface Greetable {\n    public fn greet(self) -> string { return "Hey, " + self.name; }\n}';
    const r = applyPatch(MAIN, reply);
    ok(r.ok, r.error);
    eq(r.strategy, 'declaration');
    ok(r.end - r.start < MAIN.length / 2, 'region should be the interface, not the file');
    eq(reconstruct(MAIN, r), r.text);
  });

  test('a nested method fragment anchors to that method', () => {
    const reply = [
      '    public fn rank(self) -> string {',
      '        return match(self.score) {',
      '            92 => "gold",',
      '            _ => "bronze",',
      '        };',
      '    }',
    ].join('\n');
    const r = applyPatch(MAIN, reply);
    ok(r.ok, r.error);
    eq(r.strategy, 'declaration');
    // The change is the removed silver arm; the rest of the file is untouched.
    includes(r.original, 'silver');
    eq(reconstruct(MAIN, r), r.text);
  });

  test('the same function with different indentation still lands', () => {
    const reply = [
      'fn fibonacci(n: int) -> int {',
      '  if n < 2 {',
      '    return n;',
      '  }',
      '  return fibonacci(n - 1) + fibonacci(n - 2);',
      '}',
    ].join('\n');
    const r = applyPatch(MAIN, reply);
    ok(r.ok, r.error);
    ok(['declaration', 'normalized', 'anchor'].includes(r.strategy), `unexpected strategy ${r.strategy}`);
    eq(reconstruct(MAIN, r), r.text);
  });

  test('a body rewrite with the signature intact anchors on the signature', () => {
    const reply = [
      'fn fibonacci(n: int) -> int {',
      '    if n < 2 { return n; }',
      '    let a = 0;',
      '    let b = 1;',
      '    for i in 0..n { let t = a + b; a = b; b = t; }',
      '    return b;',
      '}',
    ].join('\n');
    const r = applyPatch(MAIN, reply);
    ok(r.ok, r.error);
    eq(reconstruct(MAIN, r), r.text);
    includes(r.text, 'let a = 0;');
    includes(r.text, 'fn main()'); // the rest of the file survives
  });

  test('SEARCH/REPLACE applies every block in the reply', () => {
    const reply = [
      '<<<<<<< SEARCH',
      '    println("fib sum: " + string(total));',
      '=======',
      '    println("fibonacci sum: " + string(total));',
      '>>>>>>> REPLACE',
    ].join('\n');
    const r = applyPatch(MAIN, reply);
    ok(r.ok, r.error);
    eq(r.strategy, 'search-replace');
    includes(r.text, 'fibonacci sum');
    eq(reconstruct(MAIN, r), r.text);
  });

  test('SEARCH/REPLACE fails loudly when the quoted text is absent', () => {
    const reply = ['<<<<<<< SEARCH', 'this text is not in the file', '=======', 'x', '>>>>>>> REPLACE'].join('\n');
    const r = applyPatch(MAIN, reply);
    eq(r.ok, false);
    includes(r.error, 'SEARCH block was not found');
  });

  test('an ambiguous fragment is refused instead of editing the wrong copy', () => {
    const dup = 'fn a() {\n  return 1;\n}\n\nfn b() {\n  return 1;\n}\n';
    const r = applyPatch(dup, 'return 1;');
    eq(r.ok, false);
    includes(r.error, 'could not find where this code belongs');
  });

  test('pure insertion at a cursor is accepted', () => {
    const r = applyPatch('fn main() {\n    return 0;\n}\n', 'fn extra() -> int { return 1; }', {
      hintStart: 0,
      hintEnd: 0,
    });
    ok(r.ok, r.error);
    eq(r.strategy, 'insert');
    includes(r.text, 'fn extra');
  });

  test('a CRLF buffer keeps CRLF and still reconstructs', () => {
    const crlf = 'fn main() {\r\n    println("x");\r\n    return 0;\r\n}\r\n';
    const r = applyPatch(crlf, 'fn main() {\n    println("y");\n    return 0;\n}');
    ok(r.ok, r.error);
    ok(!/(^|[^\r])\n/.test(r.replacement), 'replacement introduced a bare LF into a CRLF file');
    eq(crlf.slice(0, r.start) + r.replacement + crlf.slice(r.end), r.text);
  });

  test('an empty file accepts a whole program', () => {
    const r = applyPatch('', 'fn main() {\n    return 0;\n}');
    ok(r.ok, r.error);
    eq(r.strategy, 'insert');
  });

  test('a reply identical to the file reports no change', () => {
    const r = applyPatch(MAIN, MAIN);
    eq(r.ok, false);
    includes(r.error, 'identical');
  });

  test('a leading // file: directive is stripped before matching', () => {
    const parsed = stripFileDirective('// file: main.matrix\nfn main() {}');
    eq(parsed.path, 'main.matrix');
    eq(parsed.code, 'fn main() {}');
  });

  test('minimalSpan only touches the changed lines', () => {
    const span = minimalSpan('a\nb\nc\n', 'a\nB\nc\n');
    eq(span.original, 'b\n');
    eq(span.replacement, 'B\n');
  });

  test('parseSearchReplace handles both fence dialects', () => {
    const text = [
      '<<<<<<< SEARCH',
      'A',
      '=======',
      'A2',
      '>>>>>>> REPLACE',
      '------- SEARCH',
      'B',
      '=======',
      'B2',
      '-------',
    ].join('\n');
    eq(parseSearchReplace(text).length, 2);
  });

  test('a whole-file region is only trusted for a selection or a real rewrite', () => {
    const region = 'fn a() {\n    return 1;\n}\n\nfn b() {\n    return 2;\n}\n';
    // The measured failure: a long reply that covers only the tail of the file.
    const tailOnly = 'fn b() {\n    return 3;\n}\n';
    eq(trustRegion({ selection: false, regionText: region, reply: tailOnly }), false);
    // A genuine rewrite starts and ends where the region does.
    const rewrite = 'fn a() {\n    return 9;\n}\n\nfn b() {\n    return 8;\n}\n';
    eq(trustRegion({ selection: false, regionText: region, reply: rewrite }), true);
    // A selection is always trusted: the user chose the bytes.
    eq(trustRegion({ selection: true, regionText: region, reply: tailOnly }), true);
    eq(trustRegion({ selection: false, regionText: '', reply: '' }), false);
  });
}
