/**
 * Fast smoke for the Phase 6 socket surface — no browser, tiny token budgets.
 * Used during development to catch protocol mistakes before the full run.
 */
import WebSocket from 'ws';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);

const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`, { origin: `http://${HOST}:${PORT}` });
const frames = [];
const waiters = [];
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type !== 'token') frames.push(`${msg.type}#${msg.id ?? ''}`);
  for (let i = waiters.length - 1; i >= 0; i--) {
    if (waiters[i].pred(msg)) {
      clearTimeout(waiters[i].timer);
      waiters.splice(i, 1)[0].resolve(msg);
    }
  }
});
const waitFor = (pred, ms, label) =>
  new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`timeout ${label}; frames=${frames.join(',')}`)), ms);
    waiters.push({ pred, resolve: res, timer });
  });
const send = (o) => ws.send(JSON.stringify(o));

await new Promise((r) => ws.on('open', r));

send({ type: 'project' });
const proj = await waitFor((m) => m.type === 'project' || m.type === 'error', 15000, 'project');
console.log('project:', proj.type === 'project' ? `${proj.files.length} files` : proj.message);

const stub = 'fn triple(n: int) -> int {\n    \n}\n';
send({
  type: 'generate',
  id: 'g',
  instruction: 'Return n multiplied by three.',
  text: stub,
  path: 'ai_demo.matrix',
  regionStart: 0,
  regionEnd: stub.length,
  maxTokens: 120,
});
const gen = await waitFor((m) => (m.type === 'done' || m.type === 'error') && m.id === 'g', 150000, 'generate');
console.log('generate:', gen.type === 'error' ? `ERROR ${gen.message}` : JSON.stringify({
  valid: gen.valid,
  note: gen.note,
  proposed: gen.proposal?.proposed,
  diff: gen.proposal?.diff,
  ms: gen.totalMs,
}, null, 1));

send({
  type: 'diagnose',
  id: 'd',
  diagnostics: [{ severity: 'warning', code: 'E1391', message: "unused variable 'unused'", line: 3, col: 5 }],
  path: 'hello.matrix',
  text: 'fn main() {\n    let unused = 42;\n    return 0;\n}\n',
  maxTokens: 64,
});
const diag = await waitFor((m) => (m.type === 'done' || m.type === 'error') && m.id === 'd', 180000, 'diagnose');
console.log('diagnose:', diag.type === 'error' ? `ERROR ${diag.message}` : JSON.stringify(diag.text));

ws.close();
process.exit(0);
