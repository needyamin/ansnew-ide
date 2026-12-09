/**
 * File outline — unit checks.
 *
 * The outline exists because a 125 KB file cannot be sent to a model with a
 * 16 K context, and the first 6 KB of it is not a summary of the other 119 KB.
 * These checks pin the two properties that make it useful: repetition collapses
 * to a count, and distinct code does not get merged.
 *
 *   node scripts/phase10/outline.mjs
 */
import { buildOutline } from '../../server/ai/outline.js';

let failures = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}`);
  if (!ok) {
    console.log(`        expected: ${JSON.stringify(expected)}`);
    console.log(`        actual:   ${JSON.stringify(actual)}`);
  }
};

const fn = (name, body = 'return a + b;') => `fn ${name}(a: int, b: int) -> int {\n  ${body}\n}\n`;

// --- 900 identical functions collapse to one line ------------------------
const many = `// synthetic\n${Array.from({ length: 900 }, (_, i) => fn(`sample_${i}`)).join('\n')}`;
const big = buildOutline(many);
check('900 identical functions become one group', big.groups, 1);
check('the group reports the true count', /×900/.test(big.text), true);
check('the group reports the name range', /sample_0 … sample_899/.test(big.text), true);
check('899 duplicates were collapsed', big.collapsed, 899);
check('the outline is small', big.text.length < 600, true);
check(
  'the outline is at least 100x smaller than the file',
  many.length / big.text.length > 100,
  true
);

// --- different bodies are not merged -------------------------------------
const varied = [fn('a', 'return 1;'), fn('b', 'return 2;'), fn('c', 'return 1;')].join('\n');
const v = buildOutline(varied);
check('two bodies produce two groups', v.groups, 2);
check('the duplicated body is counted', /×2/.test(v.text), true);
check('no false collapse', v.collapsed, 1);

// --- non-declaration files are handled -----------------------------------
const prose = buildOutline('just some text\nwith no declarations\n');
check('a file with no declarations says so', /no top-level declarations/.test(prose.text), true);
check('declaration count is zero', prose.decls, 0);

// --- nested declarations do not pollute the surface ----------------------
const nested = `fn outer() {\n  fn inner() {\n    return 1;\n  }\n  return inner();\n}\n`;
const n = buildOutline(nested);
check('a nested function is not a top-level declaration', n.decls, 1);
check('the outer function is named', /outer/.test(n.text), true);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
