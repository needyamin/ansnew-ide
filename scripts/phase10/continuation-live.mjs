/**
 * Continuation loop — integration check against a fake llama-server.
 *
 * The unit tests cover stitching; this covers the loop itself: does the runtime
 * notice `finish_reason: "length"`, ask again with the tail as an assistant
 * turn, splice the answer, and stop at the cap? A real model is not needed —
 * what is being verified is the protocol handling, which is where the bug was.
 *
 *   node scripts/phase10/continuation-live.mjs
 */
import http from 'node:http';
import { AiRuntime } from '../../server/ai/runtime.js';
import { CONTINUE_INSTRUCTION } from '../../server/ai/prompts.js';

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

/** Streams one OpenAI-shaped reply: content pieces, then a finish_reason. */
function streamReply(res, pieces, finishReason) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const piece of pieces) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece }, finish_reason: null }] })}\n\n`);
  }
  res.write(
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 100, completion_tokens: 40 },
    })}\n\n`
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const payload = JSON.parse(body || '{}');
    server.requests.push(payload);
    const round = server.requests.length;

    if (server.mode === 'echo') {
      // The model restarts instead of continuing: the seam repair removes the
      // repeat, so the round contributes nothing and the loop must notice.
      streamReply(res, ['same text '], 'length');
      return;
    }
    if (server.mode === 'always-length') {
      // Distinct content per round: a model that echoed itself would be stopped
      // by the no-progress guard, which is a different check.
      streamReply(res, [String(round).repeat(6)], 'length');
      return;
    }
    if (server.mode === 'single-pass') {
      streamReply(res, ['```js\nconst a = 1;\n```'], 'stop');
      return;
    }
    // 'resume': round 1 is cut off mid-function, round 2 finishes it and the
    // model reopens the fence — the exact shape the seam repair exists for.
    if (round === 1) {
      streamReply(res, ['```js\nfunction add(a, b) {'], 'length');
    } else {
      streamReply(res, ['```js\n  return a + b;\n}\n```\n'], 'stop');
    }
  });
});
server.requests = [];
server.mode = 'resume';

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const runtime = new AiRuntime({ onLog: () => {} });
runtime.phase = 'ready';
runtime.port = port;
runtime.apiKey = 'test-key';
runtime.backendTag = 'cpu';
runtime.modelEntry = { id: 'fake-model' };

const messages = [
  { role: 'system', content: 'You write code.' },
  { role: 'user', content: 'Write an add function.' },
];

// --- 1. a cut-off reply is resumed and stitched ---------------------------
server.mode = 'resume';
server.requests = [];
const tokens = [];
const resumed = await runtime.generate({
  requestId: 'r1',
  messages,
  maxTokens: 64,
  onToken: (d) => tokens.push(d),
  continueOnLength: true,
  maxContinuations: 4,
  continuationBudgetChars: 12000,
});

check('resume: two requests were sent', server.requests.length, 2);
check('resume: reported one continuation', resumed.continuations, 1);
check('resume: final finish_reason is stop', resumed.finishReason, 'stop');
check('resume: exactly one fence pair survived the seam', (resumed.text.match(/```/g) || []).length, 2);
check('resume: both halves are present', resumed.text.includes('function add(a, b) {') && resumed.text.includes('return a + b;'), true);
check('resume: the seam did not glue { onto return', resumed.text.includes('{\n  return'), true);
check('resume: the second request carries the continuation instruction', server.requests[1].messages.at(-1).content, CONTINUE_INSTRUCTION);
check('resume: the second request carries the partial reply as assistant', server.requests[1].messages.at(-2).role, 'assistant');
check('resume: the partial reply is the tail that was written', server.requests[1].messages.at(-2).content.endsWith('function add(a, b) {'), true);
check('resume: streamed tokens rebuild the final text', tokens.join(''), resumed.text);

// --- 2. a reply that finished in one pass is not resumed ------------------
server.mode = 'single-pass';
server.requests = [];
const single = await runtime.generate({
  requestId: 'r2',
  messages,
  maxTokens: 64,
  continueOnLength: true,
  maxContinuations: 4,
});
check('single pass: one request only', server.requests.length, 1);
check('single pass: no continuation reported', single.continuations, 0);

// --- 3. a model that never stops is capped, not looped forever -----------
server.mode = 'always-length';
server.requests = [];
const capped = await runtime.generate({
  requestId: 'r3',
  messages,
  maxTokens: 64,
  continueOnLength: true,
  maxContinuations: 3,
  continuationBudgetChars: 12000,
});
check('cap: 1 initial + 3 continuations', server.requests.length, 4);
check('cap: continuation count matches the cap', capped.continuations, 3);

// --- 4. the char budget stops it earlier than the round cap --------------
server.mode = 'always-length';
server.requests = [];
const budgeted = await runtime.generate({
  requestId: 'r4',
  messages,
  maxTokens: 64,
  continueOnLength: true,
  maxContinuations: 10,
  continuationBudgetChars: 20,
});
check('budget: the reply reached the character budget', budgeted.text.length >= 20, true);
check('budget: it stopped well before the 10-round cap', server.requests.length <= 5, true);

// --- 5. a model that only echoes itself is stopped, not looped ------------
server.mode = 'echo';
server.requests = [];
const echoed = await runtime.generate({
  requestId: 'r5',
  messages,
  maxTokens: 64,
  continueOnLength: true,
  maxContinuations: 6,
  continuationBudgetChars: 12000,
});
check('no progress: one continuation was tried', server.requests.length, 2);
check('no progress: the repeat was not appended twice', echoed.text, 'same text ');

// --- 6. the raw completions path is never resumed ------------------------
server.mode = 'always-length';
server.requests = [];
const fim = await runtime.generate({
  requestId: 'r6',
  prompt: 'prefix',
  maxTokens: 64,
  continueOnLength: true,
  maxContinuations: 4,
});
check('FIM path: a snippet is not a truncated reply', server.requests.length, 1);
check('FIM path: no continuation reported', fim.continuations, 0);

server.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
