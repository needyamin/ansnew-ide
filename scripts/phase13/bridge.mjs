/**
 * Phase 13 — the engine lifecycle as the renderer sees it, through the bridge.
 *
 * The engine suite (engine.mjs) proves the runtime's own guarantees. This one
 * proves the contract the UI actually consumes, over the real WebSocket:
 *
 *   1. `start` is acknowledged and its outcome arrives on the request id — a
 *      failed start used to send `{ type: 'error' }` with no id, which the
 *      client could only drop
 *   2. a failure carries its class and its hint, not just a sentence
 *   3. the bridge survives a failed start (it used to die on a spawn error)
 *   4. `ready` arrives only after the engine can generate, and a second start
 *      reuses the resident engine instead of reloading it
 *   5. chat streams tokens and completes
 *
 * Run: node scripts/run-verify.mjs scripts/phase13/bridge.mjs
 * (the driver starts a bridge with SPID3R_NO_WARM=1, so nothing is resident
 * before this suite asks for it)
 */
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const PORT = Number(process.env.PORT || 5178);
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;
const MODELS_DIR = process.env.SPID3R_AI_MODELS || path.join(os.homedir(), 'AppData', 'Local', 'Spid3rIDE', 'models');

let passed = 0;
let failed = 0;
const lines = [];
const check = (name, cond, detail = '') => {
  if (cond) {
    passed += 1;
    lines.push(`  PASS  ${name}`);
  } else {
    failed += 1;
    lines.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --------------------------------------------------------------- fixtures

const manifest = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'models', 'manifests', 'models.json'), 'utf8')
);
const weights = path.join(MODELS_DIR, manifest.models[0].file);
if (!fs.existsSync(weights)) {
  console.log(`SKIP: weights not found at ${weights} — download the model first.`);
  process.exit(0);
}

// --------------------------------------------------------------- socket

function openAi() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`);
    const frames = [];
    const waiters = [];
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      frames.push(msg);
      for (const w of [...waiters]) {
        if (w.match(msg)) {
          waiters.splice(waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });
    ws.on('error', reject);
    ws.on('open', () =>
      resolve({
        ws,
        frames,
        send: (obj) => ws.send(JSON.stringify(obj)),
        /** Resolves with the first frame matching `match` (optionally already seen). */
        wait: (match, ms = 120000) =>
          new Promise((res, rej) => {
            const seen = frames.find(match);
            if (seen) return res(seen);
            const w = { match, resolve: res, timer: setTimeout(() => rej(new Error('frame timeout')), ms) };
            waiters.push(w);
          }),
        close: () => {
          try {
            ws.close();
          } catch {
            /* already closed */
          }
        },
      })
    );
  });
}

const status = async () => (await (await fetch(`${BASE}/api/ai/status`)).json()).status;

/** Holds every port the runtime would scan, so a start has nowhere to bind. */
async function occupyPorts(from, count) {
  const servers = [];
  for (let i = 0; i < count; i += 1) {
    const s = net.createServer();
    await new Promise((resolve) => {
      s.once('error', resolve);
      s.listen(from + i, HOST, resolve);
    });
    servers.push(s);
  }
  return servers;
}
const release = (servers) =>
  Promise.all(servers.map((s) => new Promise((r) => (s.listening ? s.close(() => r()) : r()))));

// --------------------------------------------------------------- 1. contract

console.log('\n[1] the status frame describes the engine, not just a phase');
const ai = await openAi();
{
  ai.send({ type: 'status' });
  const frame = await ai.wait((m) => m.type === 'status');
  check('status carries startupPhase', typeof frame.status.startupPhase === 'string', JSON.stringify(frame.status.startupPhase));
  check('status carries errorKind (null when healthy)', 'errorKind' in frame.status);
  check('status carries hint (null when healthy)', 'hint' in frame.status);
  check('no engine is resident before the first start', frame.status.phase !== 'ready', frame.status.phase);
}

// --------------------------------------------------------------- 2. failure

console.log('\n[2] a start that cannot bind is reported on its own request id');
{
  const blocked = await occupyPorts(8191, 40);
  ai.send({ type: 'start', id: 's1', task: 'chat' });
  const acked = await ai.wait((m) => m.type === 'accepted' && m.id === 's1').catch(() => null);
  check('the request was acknowledged on arrival', Boolean(acked));

  const err = await ai.wait((m) => m.type === 'error' && m.id === 's1', 60000).catch(() => null);
  check('the failure came back on the request id', Boolean(err), 'no error frame for s1');
  check('it is classified as a port problem', err?.kind === 'port', `${err?.kind}: ${err?.message}`);
  check('it carries an actionable hint', Boolean(err?.hint), err?.hint);
  check('the message says the ports were exhausted', /no free port/i.test(err?.message ?? ''), err?.message);
  check('the error frame carries the status too', err?.status?.phase === 'error', err?.status?.phase);

  // The regression that started all of this: a failed start used to take the
  // bridge down with it.
  const info = await fetch(`${BASE}/api/info`).then((r) => r.json()).catch(() => null);
  check('the bridge is still alive after a failed start', Boolean(info?.ok), JSON.stringify(info).slice(0, 80));
  await release(blocked);
}

// --------------------------------------------------------------- 3. readiness

console.log('\n[3] ready means the engine can generate, and starting twice reloads nothing');
{
  const started = Date.now();
  ai.send({ type: 'start', id: 's2', task: 'chat' });
  const done = await ai.wait((m) => (m.type === 'done' || m.type === 'error') && m.id === 's2', 120000);
  check('the start succeeded once the ports were free', done.type === 'done', done.message);
  const st = done.status ?? (await status());
  check('the engine reports ready', st.phase === 'ready', `${st.phase}: ${st.lastError}`);
  check('it reports how long it took', Number(st.startupMs) > 0, String(st.startupMs));
  check('the start took less than the timeout budget', Date.now() - started < 90000, `${Date.now() - started} ms`);

  // The proof that `ready` is not a lie: a real generation.
  ai.send({ type: 'chat', id: 'c1', message: 'Say OK and nothing else.' });
  const firstToken = await ai.wait((m) => m.type === 'token' && m.id === 'c1', 60000).catch(() => null);
  const chatDone = await ai.wait((m) => (m.type === 'done' || m.type === 'error') && m.id === 'c1', 120000);
  check('a real request produced tokens', Boolean(firstToken), 'no token frames');
  check('the request completed', chatDone.type === 'done', chatDone.message);
  check('the reply is not empty', String(chatDone.text ?? '').trim().length > 0, String(chatDone.text ?? '').slice(0, 60));

  // A second start must join the resident engine, not load 1.1 GB again.
  const before = await status();
  ai.send({ type: 'start', id: 's3', task: 'chat' });
  const again = await ai.wait((m) => (m.type === 'done' || m.type === 'error') && m.id === 's3', 60000);
  const after = again.status ?? (await status());
  check('a second start reuses the resident engine', after.port === before.port, `${before.port} → ${after.port}`);
  check('the engine was not restarted', after.startedAt === before.startedAt, `${before.startedAt} → ${after.startedAt}`);
}

// --------------------------------------------------------------- 4. stop

console.log('\n[4] stop leaves nothing resident');
{
  ai.send({ type: 'stop' });
  // Polled, not matched against the frame stream: a `stopped` status from
  // before the engine ever started is still in the buffer, and matching it
  // would assert against the state that preceded this stop.
  let st = await status();
  const deadline = Date.now() + 30000;
  while (st.phase !== 'stopped' && Date.now() < deadline) {
    await sleep(150);
    st = await status();
  }
  check('the engine reaches stopped', st.phase === 'stopped', st.phase);
  check('no port is reported afterwards', st.port === null, String(st.port));
  check('no model is reported afterwards', st.model === null, JSON.stringify(st.model));
  check('no error is left over', !st.lastError, st.lastError);
}

ai.close();
await sleep(300);

console.log(`\n${lines.join('\n')}`);
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
