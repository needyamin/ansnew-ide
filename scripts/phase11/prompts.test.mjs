/**
 * Prompt tests — the output contract the model is given.
 *
 * Accuracy at 2–3 B parameters is mostly a formatting problem: a model that
 * knows exactly what shape to emit produces something applicable, and one that
 * is asked to "return the region" guesses. These tests pin the contract.
 */
import { test, ok, eq, includes, notIncludes } from './harness.mjs';
import {
  EDIT_PROTOCOL,
  buildAgentMessages,
  buildFimChatMessages,
  buildGenerateMessages,
  buildRepairMessages,
  chatContextBlock,
  chatSystemPreamble,
  cleanCompletion,
  codeSystemPreamble,
  extractCodeBlock,
  extractEditText,
  focusLines,
  parseFileSections,
} from '../../server/ai/prompts.js';

const FENCE = '```';
const block = (body) => `${FENCE}\n${body}\n${FENCE}`;

export function runPromptTests() {
  console.log('\nprompts');

  test('the code preamble teaches SEARCH/REPLACE, not "return the region"', () => {
    const text = codeSystemPreamble('PRIMER', { protocol: 'edits' });
    includes(text, '<<<<<<< SEARCH');
    includes(text, '>>>>>>> REPLACE');
    includes(text, 'SEARCH text must be copied exactly');
    includes(text, 'PRIMER');
  });

  test('the region protocol is still available for a whole-file replacement', () => {
    const text = codeSystemPreamble('', { protocol: 'region' });
    includes(text, 'complete replacement for the region');
    notIncludes(text, '<<<<<<< SEARCH');
  });

  test('the chat preamble states the public-export rule', () => {
    const text = chatSystemPreamble();
    includes(text, 'must declare it `public fn');
  });

  test('the generate message shows the file and the task', () => {
    const messages = buildGenerateMessages({
      instruction: 'add silver to rank',
      path: 'main.matrix',
      code: 'fn rank() {}',
      primer: 'P',
      protocol: 'edits',
    });
    includes(messages[1].content, 'TASK: add silver to rank');
    includes(messages[1].content, 'FILE: main.matrix');
    includes(messages[1].content, 'fn rank() {}');
  });

  test('extractEditText keeps every block, not just the first', () => {
    const reply = [
      'Here are the edits:',
      block('<<<<<<< SEARCH\nA\n=======\nB\n>>>>>>> REPLACE'),
      'and this one',
      block('<<<<<<< SEARCH\nC\n=======\nD\n>>>>>>> REPLACE'),
    ].join('\n');
    const text = extractEditText(reply);
    eq((text.match(/<<<<<<</g) || []).length, 2);
  });

  test('extractEditText falls back to the first fence for a plain reply', () => {
    const reply = `Sure.\n${block('fn main() {}')}`;
    eq(extractEditText(reply), 'fn main() {}');
  });

  test('extractEditText accepts unfenced markers', () => {
    const reply = 'ok\n<<<<<<< SEARCH\nA\n=======\nB\n>>>>>>> REPLACE\n';
    const text = extractEditText(reply);
    includes(text, '<<<<<<< SEARCH');
    includes(text, '>>>>>>> REPLACE');
  });

  test('parseFileSections splits one reply into per-file edits', () => {
    const reply = [
      '=== FILE: lib.matrix',
      block('<<<<<<< SEARCH\nfn add\n=======\npublic fn add\n>>>>>>> REPLACE'),
      '=== FILE: main.matrix',
      block('<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE'),
    ].join('\n');
    const sections = parseFileSections(reply);
    eq(sections.length, 2);
    eq(sections[0].path, 'lib.matrix');
    includes(sections[0].code, 'public fn add');
    eq(sections[1].path, 'main.matrix');
  });

  test('parseFileSections normalises a ./ path', () => {
    const reply = `=== FILE: ./lib.matrix\n${block('<<<<<<< SEARCH\nA\n=======\nB\n>>>>>>> REPLACE')}`;
    eq(parseFileSections(reply)[0].path, 'lib.matrix');
  });

  test('parseFileSections accepts a section header without the FILE: word', () => {
    // Measured: the code model writes `=== path.matrix` no matter how the
    // format is described. Rejecting it threw away a correct answer.
    const reply = `=== _agent_main.matrix\n${block('<<<<<<< SEARCH\nA\n=======\nB\n>>>>>>> REPLACE')}`;
    const sections = parseFileSections(reply);
    eq(sections.length, 1);
    eq(sections[0].path, '_agent_main.matrix');
  });

  test('parseFileSections does not mistake a SEARCH fence for a section', () => {
    const reply = [
      '=== lib.matrix',
      block('------- SEARCH\nA\n=======\nB\n-------'),
    ].join('\n');
    const sections = parseFileSections(reply);
    eq(sections.length, 1);
    eq(sections[0].path, 'lib.matrix');
    includes(sections[0].code, '------- SEARCH');
  });

  test('parseFileSections treats NOCHANGE as an empty result', () => {
    eq(parseFileSections('NOCHANGE').length, 0);
  });

  test('the repair prompt asks for SEARCH/REPLACE and carries the diagnostic', () => {
    const messages = buildRepairMessages({
      path: 'a.matrix',
      rejected: 'fn x(',
      diagnostic: { code: 'E1023', message: 'expected an identifier', line: 1, col: 7 },
      instruction: 'add a helper',
    });
    includes(messages[0].content, '<<<<<<< SEARCH');
    includes(messages[1].content, 'E1023 expected an identifier');
    includes(messages[1].content, 'line 1');
    includes(messages[1].content, 'fn x(');
  });

  test('the agent prompt states the section format and the no-invented-path rule', () => {
    const messages = buildAgentMessages({
      instruction: 'make add importable from main',
      openPath: 'main.matrix',
      openText: 'fn main() {}',
      project: 'lib.matrix (2 lines) exports: fn add',
      primer: 'P',
    });
    includes(messages[1].content, '=== FILE: relative/path.mt');
    includes(messages[1].content, 'Do not invent a path');
    includes(messages[1].content, 'NOCHANGE');
    // The system preamble must tell the model to always use .mt, never .matrix.
    includes(messages[0].content, 'always use the .mt extension');
  });

  test('EDIT_PROTOCOL contains a worked example', () => {
    includes(EDIT_PROTOCOL, '<<<<<<< SEARCH');
    includes(EDIT_PROTOCOL, '=======');
  });

  test('extractCodeBlock still returns one block for the legacy callers', () => {
    eq(extractCodeBlock(`${block('x')}`), 'x');
    eq(extractCodeBlock('no code here'), null);
  });

  test('focusLines finds the line an instruction names', () => {
    const src = [
      'fn main() {',
      '    println("fib sum: " + string(total));',
      '    println("unrelated output");',
      '}',
    ].join('\n');
    const lines = focusLines(src, 'change the line that prints "fib sum:" so it prints "fibonacci sum:"');
    ok(lines.some((l) => l.line.includes('fib sum')), 'expected the fib-sum line to be selected');
    ok(!lines.some((l) => l.line.includes('unrelated')), 'unrelated lines should not be selected');
  });

  test('focusLines is deterministic and bounded', () => {
    const src = Array.from({ length: 50 }, (_, i) => `    let v${i} = total + ${i};`).join('\n');
    const a = focusLines(src, 'change the total calculation', 5);
    const b = focusLines(src, 'change the total calculation', 5);
    eq(a.map((l) => l.i).join(','), b.map((l) => l.i).join(','));
    ok(a.length <= 5);
  });

  test('the generate message carries the focus block', () => {
    const src = 'fn main() {\n    println("fib sum: " + string(total));\n}\n';
    const messages = buildGenerateMessages({
      instruction: 'change the line that prints "fib sum:" so it prints "fibonacci sum:"',
      path: 'main.matrix',
      code: src,
      primer: 'P',
      protocol: 'edits',
    });
    includes(messages[1].content, 'LINES THAT LOOK RELEVANT TO THE TASK');
    includes(messages[1].content, 'fib sum');
  });

  test('repair and remote FIM chat prompts carry Spid3r grounding and strip fenced completions', () => {
    const repair = buildRepairMessages({
      path: 'app.mt',
      rejected: 'class A { protected let x; }',
      diagnostic: { code: 'E1027', message: 'unexpected protected', line: 1, col: 11 },
      primer: 'CORE_PRIMER',
      ecosystem: 'OOP_GUIDE',
    });
    includes(repair[0].content, 'CORE_PRIMER');
    includes(repair[0].content, 'OOP_GUIDE');

    const fim = buildFimChatMessages({
      path: 'views/HomeView.mt',
      prefix: 'public fn HomeView() -> map {\n    return ',
      suffix: '\n}',
      ecosystem: 'APPSTUDIO v1.5.0',
    });
    includes(fim[0].content, 'APPSTUDIO v1.5.0');
    includes(fim[1].content, '<PREFIX>');
    includes(fim[1].content, '<SUFFIX>');

    eq(cleanCompletion('```matrix\nui.page([])\n```', null), 'ui.page([])');
  });

  test('chatSystemPreamble lists runnable spid3r commands and forbids inventing CLI commands', () => {
    const sys = chatSystemPreamble();
    includes(sys, '`spid3r check <file>`');
    includes(sys, 'never invent one');
    includes(sys, 'WORKSPACE SUMMARY');
  });

  test('chatContextBlock places workspace summary before active file/project context', () => {
    const ctx = chatContextBlock({
      workspace: 'WORKSPACE SUMMARY (x): 3 files in 1 folder.',
    });
    includes(ctx, 'CONTEXT');
    includes(ctx, 'WORKSPACE SUMMARY');
  });
}
