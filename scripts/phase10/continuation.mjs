/**
 * Continuation stitching — unit checks (no model, no port, no child process).
 *
 * Covers the three ways a resumed reply goes wrong at the seam: the model
 * repeats the tail it was handed, it opens a second ``` fence inside the first,
 * or it stops mid-block and leaves the fence open. Everything here is pure, so
 * this runs in well under a second and can gate any change to continuation.js.
 *
 *   node scripts/phase10/continuation.mjs
 */
import {
  insideOpenFence,
  stripOverlap,
  mergeContinuation,
  sealFence,
  tailOf,
  CONTINUATION_TAIL_CHARS,
} from '../../server/ai/continuation.js';

let failures = 0;
const check = (name, actual, expected) => {
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}`);
  if (!ok) {
    console.log(`        expected: ${JSON.stringify(expected)}`);
    console.log(`        actual:   ${JSON.stringify(actual)}`);
  }
};

// --- fence detection ------------------------------------------------------
check('plain text is not inside a fence', insideOpenFence('just prose'), false);
check('one fence is open', insideOpenFence('```js\nconst a = 1;'), true);
check('two fences are closed', insideOpenFence('```js\nconst a = 1;\n```'), false);
check('empty text is not inside a fence', insideOpenFence(''), false);

// --- overlap --------------------------------------------------------------
check(
  'repeated last line is cut at the seam',
  stripOverlap('function add(a, b) {', 'function add(a, b) {\n  return a + b;\n}'),
  '\n  return a + b;\n}'
);
check('no overlap passes through untouched', stripOverlap('const a = 1;', '\nconst b = 2;'), '\nconst b = 2;');
// The window is the safety valve: it never removes more than it can prove is a
// repeat, so a pathological all-identical reply loses 200 chars, not 400.
check('overlap removal is capped at the window', stripOverlap('x'.repeat(400), 'x'.repeat(400) + 'y').length, 201);

// --- merge ----------------------------------------------------------------
check(
  'continuation inside a fence drops the reopened fence',
  mergeContinuation('```js\nfunction add(a, b) {', '```js\n  return a + b;\n}'),
  '\n  return a + b;\n}'
);
check(
  'continuation inside a fence drops the early closing fence',
  mergeContinuation('```js\nfunction add(a, b) {', '  return a + b;\n}\n```'),
  '  return a + b;\n}'
);
check(
  'continuation outside a fence keeps its own fences',
  mergeContinuation('Here is the plan.', '\n\n```js\nrun();\n```'),
  '\n\n```js\nrun();\n```'
);

// --- seal ----------------------------------------------------------------
check('open fence is closed', sealFence('```js\nconst a = 1;'), '```js\nconst a = 1;\n```\n');
check('closed fence is left alone', sealFence('```js\nconst a = 1;\n```'), '```js\nconst a = 1;\n```');
check('prose is left alone', sealFence('no code here'), 'no code here');

// --- tail window ---------------------------------------------------------
const long = 'a'.repeat(CONTINUATION_TAIL_CHARS + 500);
check('tail keeps only the last window', tailOf(long, CONTINUATION_TAIL_CHARS).length, CONTINUATION_TAIL_CHARS);
check('short text is returned whole', tailOf('abc', 100), 'abc');

// --- the end-to-end shape the runtime produces ---------------------------
const round0 = 'Here is the function:\n\n```js\nfunction add(a, b) {';
const round1 = '```js\nfunction add(a, b) {\n  return a + b;\n}\n```\n\nIt adds two numbers.';
const stitched = sealFence(round0 + mergeContinuation(round0, round1));
check(
  'stitched reply has exactly one fence pair',
  (stitched.match(/```/g) || []).length,
  2
);
check('stitched reply keeps the trailing prose', stitched.trimEnd().endsWith('It adds two numbers.'), true);
check('stitched reply is not inside an open fence', insideOpenFence(stitched), false);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
