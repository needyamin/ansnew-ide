/**
 * Grounding checks for chat: the open buffer and the project index must reach
 * the model, and the fence regression must not come back now that the prompt
 * itself contains a fenced code block.
 */
import WebSocket from 'ws';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const url = `ws://127.0.0.1:${process.env.PORT || 5178}/ai`;
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

function chat(payload) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let text = '';
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('timeout'));
    }, 150000);
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'chat', id: `g${Math.random().toString(36).slice(2)}`, maxTokens: 200, ...payload }))
    );
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString());
      if (msg.type === 'token') text += msg.data;
      if (msg.type === 'done') {
        clearTimeout(timer);
        ws.close();
        resolve({ text: msg.text ?? text, ttfbMs: msg.ttfbMs, totalMs: msg.totalMs });
      }
      if (msg.type === 'error') {
        clearTimeout(timer);
        ws.close();
        reject(new Error(msg.message));
      }
    });
    ws.on('error', reject);
  });
}

const hello = fs.readFileSync(path.join(ROOT, 'workspace/hello.matrix'), 'utf8');
console.log(`[fixture] hello.matrix ${hello.length} chars`);

try {
  // 1 — the open buffer must be visible.
  const file = await chat({
    message: 'Which function does this file define? Answer in one short sentence.',
    path: 'workspace/hello.matrix',
    text: hello,
  });
  check('chat reads the open buffer', /main/i.test(file.text), `${file.ttfbMs}ms ${JSON.stringify(file.text.slice(0, 80))}`);

  // 2 — the project index must be visible when permitted.
  const proj = await chat({
    message: 'List the .matrix files you can see in this project. Just the names.',
    project: true,
  });
  check('chat reads the project index', /hello\.matrix/i.test(proj.text) && /main\.matrix/i.test(proj.text), JSON.stringify(proj.text.slice(0, 90)));

  // 3 — a selection wins over the whole buffer.
  const sel = await chat({
    message: 'What does the selected line print? One sentence.',
    path: 'workspace/hello.matrix',
    text: hello,
    selection: 'println("Hello from Spid3r Studio");',
  });
  check('chat uses the selection', /hello from spid3r studio/i.test(sel.text), JSON.stringify(sel.text.slice(0, 80)));

  // 4 — regression: a fenced block in the prompt must not re-trigger fences.
  const hi = await chat({ message: 'hi', path: 'workspace/hello.matrix', text: hello });
  check('grounded greeting stays prose', !/^\s*```/.test(hi.text) && !/```/.test(hi.text), JSON.stringify(hi.text.slice(0, 60)));

  console.log(`\n[perf] grounded TTFB: file=${file.ttfbMs}ms project=${proj.ttfbMs}ms selection=${sel.ttfbMs}ms`);
} catch (err) {
  check('probe completed', false, err.message);
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
