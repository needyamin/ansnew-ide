/**
 * Live acceptance for the coding model — the one test that cannot be faked.
 *
 * Everything else in the suite fakes the model, because a UI test must not go
 * red when a 1.5 B model writes Python. This one does the opposite: it asks the
 * real local model, through the real bridge, for real Spid3r code, and then
 * hands that code to the real compiler. It is the only check that proves the
 * product does what it claims end to end.
 *
 * It is deliberately tolerant about WHICH correct answer comes back (any
 * function that compiles and adds two numbers passes) and strict about the
 * things that matter: tokens must stream, the reply must be non-empty, the code
 * must parse, and the engine must not claim success on an empty generation.
 *
 * Run:
 *   node scripts/run-verify.mjs scripts/phase14/live-qwen.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';

const PORT = process.env.PORT ?? '5178';
const ROOT = process.cwd();

let passed = 0;
let failed = 0;
const lines = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    lines.push(`  PASS  ${name}`);
  } else {
    failed += 1;
    lines.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** One request/response over the bridge's own /ai protocol. */
function ask(payload, { timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
    const id = `live-${Date.now()}`;
    let text = '';
    let tokens = 0;
    let firstTokenAt = null;
    const started = Date.now();
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s (${tokens} tokens, ${text.length} chars)`));
    }, timeoutMs);

    ws.on('open', () => ws.send(JSON.stringify({ type: 'chat', id, ...payload })));
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.id !== id) {
        if (msg.type === 'status' && msg.status?.phase === 'error') {
          clearTimeout(timer);
          ws.close();
          reject(new Error(`engine error: ${msg.status.lastError ?? 'unknown'}`));
        }
        return;
      }
      if (msg.type === 'token') {
        if (firstTokenAt === null) firstTokenAt = Date.now() - started;
        tokens += 1;
        text += msg.data;
        return;
      }
      if (msg.type === 'done') {
        clearTimeout(timer);
        ws.close();
        resolve({
          text: msg.text ?? text,
          streamed: text,
          tokens,
          firstTokenAt,
          totalMs: msg.totalMs ?? Date.now() - started,
          genTokens: msg.genTokens ?? null,
          genTokPerSec: msg.genTokPerSec ?? null,
          incomplete: Boolean(msg.incomplete),
          finishReason: msg.finishReason ?? null,
          continuations: msg.continuations ?? 0,
        });
        return;
      }
      if (msg.type === 'error') {
        clearTimeout(timer);
        ws.close();
        reject(new Error(msg.message));
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const fenceOf = (text) => {
  const m = /```(?:matrix|mt)?\s*\n([\s\S]*?)```/.exec(String(text ?? ''));
  return m ? m[1] : null;
};

const dir = path.join(ROOT, 'workspace');
const file = path.join(dir, '_live_qwen_probe.matrix');

try {
  // ---------------------------------------------------------------- warm-up
  console.log('\n[A] the engine answers a trivial question');
  const warm = await ask({ message: 'Reply with the single word: ready', maxTokens: 24 });
  check('tokens streamed', warm.tokens > 0, `tokens=${warm.tokens}`);
  check('the reply is not empty', warm.text.trim().length > 0, JSON.stringify(warm.text.slice(0, 60)));
  check('the engine reported a decode rate', typeof warm.genTokPerSec === 'number' && warm.genTokPerSec > 0, String(warm.genTokPerSec));
  console.log(`  info  ttfb ${warm.firstTokenAt} ms, ${warm.genTokPerSec} tok/s, ${warm.tokens} chunks`);

  // -------------------------------------------------- real code, real compiler
  console.log('\n[B] the model writes Spid3r that the compiler accepts');
  const code = await ask({
    message:
      'Write a Spid3r function named add that takes two parameters and returns their sum, plus a main that prints add(2, 3). Reply with one ```matrix code block and nothing else.',
    maxTokens: 400,
  });
  const snippet = fenceOf(code.text);
  check('the reply contains a matrix code block', Boolean(snippet), JSON.stringify(code.text.slice(0, 120)));
  check('the generation finished rather than being cut off', !code.incomplete, `finishReason=${code.finishReason}`);

  if (snippet) {
    fs.writeFileSync(file, snippet, 'utf8');
    let verdict = null;
    try {
      const out = execFileSync('spid3r', ['check', '--json', path.basename(file)], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 20000,
      });
      verdict = out;
    } catch (err) {
      verdict = String(err.stdout ?? err.message);
    }
    const diags = String(verdict)
      .split('\n')
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const errors = diags.filter((d) => d.severity === 'error');
    check(
      'the generated code compiles',
      errors.length === 0,
      errors.map((e) => `${e.code}: ${e.message}`).join(' | ').slice(0, 220)
    );
    // Naming a function `add` is the instruction, but a model that names it
    // `sum` and still compiles has done the job; only the structure is asserted.
    check('the code declares a function and a main', /fn\s+\w+\s*\(/.test(snippet) && /fn\s+main\s*\(/.test(snippet), snippet.slice(0, 120));
    if (errors.length === 0) {
      try {
        const ran = execFileSync('spid3r', ['run', path.basename(file)], { cwd: dir, encoding: 'utf8', timeout: 30000 });
        check('the generated program runs and prints 5', /\b5\b/.test(ran), ran.slice(0, 120));
      } catch (err) {
        check('the generated program runs and prints 5', false, String(err.stdout ?? err.message).slice(0, 160));
      }
    }
    console.log('\n  generated:\n' + snippet.split('\n').map((l) => `    ${l}`).join('\n'));
  }

  // ------------------------------------------------ long prompt, one answer
  console.log('\n[C] a long prompt with the open buffer as context stays coherent');
  const longPrompt = [
    'CONTEXT: this is the file the user has open.',
    '```matrix',
    'public fn area(w: int, h: int) -> int {',
    '    return w * h;',
    '}',
    '```',
    'TASK: add a second function named perimeter that returns 2 * (w + h). Reply with the complete file in one ```matrix block.',
  ].join('\n');
  const long = await ask({ message: longPrompt, maxTokens: 400 });
  const longSnippet = fenceOf(long.text);
  check('the long prompt produced a code block', Boolean(longSnippet), JSON.stringify(long.text.slice(0, 120)));
  check('the answer is not a repetition loop', !/began repeating itself/.test(long.text), 'loop marker present');
  check('the long prompt did not time out', long.totalMs < 180000, `${long.totalMs} ms`);
  if (longSnippet) {
    fs.writeFileSync(file, longSnippet, 'utf8');
    let errors = [];
    try {
      const out = execFileSync('spid3r', ['check', '--json', path.basename(file)], { cwd: dir, encoding: 'utf8', timeout: 20000 });
      errors = String(out)
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => JSON.parse(l))
        .filter((d) => d.severity === 'error');
    } catch (err) {
      errors = String(err.stdout ?? '')
        .split('\n')
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return { severity: 'error', message: l };
          }
        })
        .filter((d) => d.severity === 'error');
    }
    check(
      'the edited file still compiles',
      errors.length === 0,
      errors.map((e) => `${e.code}: ${e.message}`).join(' | ').slice(0, 220)
    );
  }
} catch (err) {
  check(`the live run completed (${err.message})`, false);
} finally {
  fs.rmSync(file, { force: true });
  console.log(lines.join('\n'));
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}
