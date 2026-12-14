#!/usr/bin/env node
/**
 * Unit tests for exact-place patch relocation, destructive-overwrite blocking,
 * surgical revert preserving unrelated user edits, and shortModelName formatting.
 */
import assert from 'node:assert/strict';
import {
  isDestructiveSnippetOverwrite,
  minimalLineSpan,
  relocateSpan,
  shortModelName,
  surgicalRevert,
} from '../src/lib/exact-patch.ts';

let passed = 0;
const ok = (name) => {
  passed += 1;
  console.log(`  PASS  ${name}`);
};

// 1. minimalLineSpan only touches the changed lines
{
  const before = ['fn a() -> int { return 1; }', 'fn b() -> int {', '    return 2;', '}', 'fn c() -> int { return 3; }'].join('\n');
  const after = ['fn a() -> int { return 1; }', 'fn b() -> int {', '    return 42;', '}', 'fn c() -> int { return 3; }'].join('\n');
  const span = minimalLineSpan(before, after);
  assert.equal(span.changed, true);
  assert.equal(span.original, '    return 2;\n');
  assert.equal(span.replacement, '    return 42;\n');
  assert.equal(before.slice(0, span.start) + span.replacement + before.slice(span.end), after);
  ok('minimalLineSpan isolates exact line diff');
}

// 2. relocateSpan finds exact, shifted, and CRLF hits, and refuses ambiguous matches
{
  const origBlock = 'fn target() -> int {\n    return 10;\n}';
  const shiftedDoc = '// User added 5 lines at top!\n// line 2\n\n' + origBlock + '\nfn other() {}\n';
  const found = relocateSpan(shiftedDoc, origBlock, 0, origBlock.length);
  assert.ok(found);
  assert.equal(shiftedDoc.slice(found.start, found.end), origBlock);

  const crlfDoc = shiftedDoc.replace(/\n/g, '\r\n');
  const foundCrlf = relocateSpan(crlfDoc, origBlock, 0, origBlock.length);
  assert.ok(foundCrlf);
  assert.equal(crlfDoc.slice(foundCrlf.start, foundCrlf.end).replace(/\r\n/g, '\n'), origBlock);

  const dupDoc = origBlock + '\n\n' + origBlock;
  assert.equal(relocateSpan(dupDoc, origBlock, -1, -1), null);
  ok('relocateSpan exact, shifted, CRLF, and ambiguous rejection');
}

// 3. isDestructiveSnippetOverwrite catches small snippet replacement of larger files
{
  const bigFile = Array.from({ length: 18 }, (_, i) => `fn f${i}() -> int { return ${i}; }`).join('\n');
  const partialSnippet = 'fn f5() -> int {\n    return 99;\n}';
  assert.equal(isDestructiveSnippetOverwrite(bigFile, partialSnippet), true);
  const fullRewrite = bigFile.replace('return 5;', 'return 55;');
  assert.equal(isDestructiveSnippetOverwrite(bigFile, fullRewrite), false);
  ok('isDestructiveSnippetOverwrite blocks partial snippet overwrite');
}

// 4. surgicalRevert undoes ONLY the AI hunk even after user edited elsewhere in the file
{
  const before = [
    'fn helper() -> int {',
    '    return 1;',
    '}',
    '',
    'fn compute(x: int) -> int {',
    '    return x + 1;',
    '}',
  ].join('\n');
  const after = [
    'fn helper() -> int {',
    '    return 1;',
    '}',
    '',
    'fn compute(x: int) -> int {',
    '    return x * 2 + 10;',
    '}',
  ].join('\n');

  // Exact undo
  const exactRes = surgicalRevert(after, before, after);
  assert.equal(exactRes.ok, true);
  assert.equal(exactRes.mode, 'exact');
  assert.equal(exactRes.text, before);

  // User later modified helper() cleanly above compute()
  const withUserEdit = after.replace('return 1;', 'return 999; // user edit');
  const survRes = surgicalRevert(withUserEdit, before, after);
  assert.equal(survRes.ok, true);
  assert.equal(survRes.mode, 'surgical');
  assert.ok(survRes.text.includes('return 999; // user edit'), 'User edit must survive revert');
  assert.ok(survRes.text.includes('return x + 1;'), 'AI change must be reverted');
  assert.ok(!survRes.text.includes('return x * 2 + 10;'), 'Old AI line removed');

  // Ambiguous / conflicting edit directly inside AI hunk refuses safely
  const conflicted = withUserEdit.replace('return x * 2 + 10;', 'return x * 3 + 10;');
  const conflictRes = surgicalRevert(conflicted, before, after);
  assert.equal(conflictRes.ok, false);
  // Pure-deletion AI hunk surrounded by unrelated user edits elsewhere
  const delBefore = [
    'fn top() -> int {',
    '    return 1;',
    '}',
    '',
    'fn deadCode() -> int {',
    '    return 7;',
    '}',
    '',
    'fn main() {',
    '    println(top());',
    '}',
  ].join('\n');
  const delAfter = [
    'fn top() -> int {',
    '    return 1;',
    '}',
    '',
    'fn main() {',
    '    println(top());',
    '}',
  ].join('\n');
  const delEdited = delAfter.replace('return 1;', 'return 88;');
  const delRevert = surgicalRevert(delEdited, delBefore, delAfter);
  assert.equal(delRevert.ok, true);
  assert.ok(delRevert.text.includes('fn deadCode()'), 'Deleted function must be restored');
  assert.ok(delRevert.text.includes('return 88;'), 'User edit outside deleted hunk must survive');

  ok('surgicalRevert preserves unrelated user edits & refuses inside-hunk conflicts');
}

// 5. Minimal browser-global sanity check for shortModelName source contract
{
  assert.equal(shortModelName('qwen2.5-coder-1.5b-q4km'), 'Qwen2.5 1.5B');
  assert.equal(shortModelName('qwen2.5-coder-7b-q4km'), 'Qwen2.5 7B');
  assert.equal(shortModelName('ternary-bonsai-2-9b-q2_0'), 'Bonsai 9B');
  assert.equal(shortModelName('custom:ternary-bonsai-2-9b', 'ternary-bonsai-2-9b'), 'Bonsai 9B');
  assert.equal(shortModelName('custom:deepseek-chat', 'DeepSeek V3'), 'DeepSeek V3');
  assert.equal(shortModelName('custom:llama-3.3-70b-instruct'), 'Llama 3.3 70B');
  ok('shortModelName formats local & custom models cleanly');
}

console.log(`\n[test:patch] All ${passed} checks passed.`);
