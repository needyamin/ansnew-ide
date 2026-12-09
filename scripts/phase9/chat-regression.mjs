/**
 * Regression: AI chat must answer prose, not a ```matrix fence.
 *
 * The reported bug: sending "hi" produced "```matrix\nhi\n```" because the chat
 * system preamble read like a code task. These checks pin the behaviour:
 *   1 greeting      → prose, no fence
 *   2 non-code Q    → no fence
 *   3 code request  → fenced block (Insert-at-cursor depends on it)
 *   4 follow-up     → uses supplied history (memory) AND keeps the preamble
 */
import WebSocket from 'ws';

const url = `ws://127.0.0.1:${process.env.PORT || 5178}/ai`;
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function chat(payload) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let text = '';
    const t0 = Date.now();
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('timeout after 120s'));
    }, 120000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'chat', id: `r${Math.random().toString(36).slice(2)}`, maxTokens: 160, ...payload })));
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString());
      if (msg.type === 'token') text += msg.data;
      if (msg.type === 'done') {
        clearTimeout(timer);
        ws.close();
        resolve({ text: msg.text ?? text, ttfbMs: msg.ttfbMs, totalMs: Date.now() - t0 });
      }
      if (msg.type === 'error') {
        clearTimeout(timer);
        ws.close();
        reject(new Error(msg.message));
      }
    });
    ws.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

const startsFence = (t) => /^\s*```/.test(t);
const hasFence = (t) => /```/.test(t);

try {
  // 1 — the exact reported case.
  const hi = await chat({ message: 'hi' });
  check('greeting answers prose (no ```matrix)', !startsFence(hi.text) && !hasFence(hi.text), `${hi.ttfbMs}ms ${JSON.stringify(hi.text.slice(0, 60))}`);

  // 2 — an ordinary question must not drag a code block in.
  const fr = await chat({ message: 'What is the capital of France?' });
  check('non-code question has no code block', !hasFence(fr.text) && /paris/i.test(fr.text), JSON.stringify(fr.text.slice(0, 70)));

  // 3 — a real code request still returns one fenced block.
  const code = await chat({ message: 'Write a Spid3r function that adds two numbers.' });
  check('code request returns a fenced block', hasFence(code.text), `${code.text.length} chars`);

  // 4 — follow-up uses the history the client supplies...
  const followUp = await chat({
    messages: [
      { role: 'user', content: 'My name is Ada.' },
      { role: 'assistant', content: 'Nice to meet you, Ada.' },
      { role: 'user', content: 'What is my name?' },
    ],
  });
  check('follow-up uses conversation history', /ada/i.test(followUp.text), JSON.stringify(followUp.text.slice(0, 70)));

  // ...and the system preamble survives a history-bearing request: a bare
  // greeting inside history must still be prose, not a fence.
  const histHi = await chat({
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello!' },
      { role: 'user', content: 'hi again' },
    ],
  });
  check('preamble kept when history is supplied', !startsFence(histHi.text), JSON.stringify(histHi.text.slice(0, 60)));
} catch (err) {
  check('probe completed', false, err.message);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
