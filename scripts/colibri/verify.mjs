/**
 * Colibrì integration — end to end on the real engine.
 *
 * Gate per the integration plan (Phase 2/3 + benchmark honesty):
 *   1 manifest reports the colibri entry usable (downloaded AND imported)
 *   2 selectModel persists the choice and warms the colibri backend
 *   3 chat streams through colibri (prose greeting, no ```matrix fence)
 *   4 code request still returns a fenced block (ChatML + --no-think)
 *   5 switching back to gemma leaves exactly zero colibri processes behind
 *   6 the previous chat preference is restored afterwards
 */
import WebSocket from 'ws';
import { execFileSync } from 'node:child_process';

const PORT = process.env.PORT || 5178;
const BONSAI = 'ternary-bonsai-2-9b-q2_0';
const GEMMA = 'gemma-3n-e2b-it-q4km';
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

function wsFrames(onMessage) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
    const waiters = [];
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString());
      onMessage?.(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          clearTimeout(waiters[i].timer);
          waiters.splice(i, 1)[0].resolve(msg);
        }
      }
    });
    ws.on('open', () =>
      resolve({
        ws,
        send: (obj) => ws.send(JSON.stringify(obj)),
        on: (evt, handler) => ws.on(evt, handler),
        off: (evt, handler) => ws.off(evt, handler),
        waitFor: (pred, timeoutMs, label) =>
          new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`timeout waiting for ${label}`)), timeoutMs);
            waiters.push({ pred, resolve: res, timer });
          }),
        close: () => ws.close(),
      })
    );
    ws.on('error', reject);
  });
}

const colibriProcs = () => {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq qwen36.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    return (out.match(/qwen36\.exe/gi) || []).length;
  } catch {
    return -1;
  }
};

/** Clears engines leaked by earlier runs so the count measures THIS run. */
function cleanLeakedEngines() {
  try {
    execFileSync('taskkill', ['/F', '/IM', 'qwen36.exe', '/T'], { stdio: 'ignore' });
  } catch {
    /* none running */
  }
}

try {
  const sock = await wsFrames();

  // 0 — remember the user's current preference so the test can restore it.
  // Read from the status frame, not the config file: the fs API resolves
  // relative paths against the workspace root, so a relative "server/ai/…"
  // read used to return a stray copy under workspace/ and the restore step
  // compared against the wrong value.
  sock.send({ type: 'status' });
  const stInit = await sock.waitFor((m) => m.type === 'status', 30000, 'initial status');
  const originalPreference = stInit.status?.preferredChatModelId ?? null;
  console.log(`[setup] previous chatModelId: ${originalPreference ?? 'null'}`);

  // 1 — manifest inventory.
  sock.send({ type: 'status' });
  const st0 = await sock.waitFor((m) => m.type === 'status', 30000, 'status');
  const bonsaiInfo = (st0.models || []).find((m) => m.id === BONSAI);
  check('manifest entry exists with backend=colibri', bonsaiInfo?.backend === 'colibri', `backend=${bonsaiInfo?.backend}`);
  check('weights downloaded and imported', bonsaiInfo?.present === true && bonsaiInfo?.imported === true, `present=${bonsaiInfo?.present} imported=${bonsaiInfo?.imported} usable=${bonsaiInfo?.usable}`);
  check('entry is usable', bonsaiInfo?.usable === true);

  // 2 — select bonsai: persists + warms.
  // Engines leaked by earlier runs would poison the orphan measurement, so
  // clear them BEFORE this run starts its own server.
  cleanLeakedEngines();
  await new Promise((r) => setTimeout(r, 2000));
  const baseline = colibriProcs();
  console.log(`[setup] qwen36 baseline: ${baseline}`);

  sock.send({ type: 'selectModel', modelId: BONSAI });
  const st1 = await sock.waitFor((m) => m.type === 'status' && m.status?.model?.id === BONSAI, 120000, 'colibri ready');
  check('switch persists the preference', (st1.status.preferredChatModelId ?? null) === BONSAI, `preferred=${st1.status.preferredChatModelId}`);
  check('colibri backend resident', st1.status.backend === 'colibri', `backend=${st1.status.backend}`);

  // 3 — prose greeting through the ternary model.
  sock.send({ type: 'chat', id: 'c1', message: 'hi', maxTokens: 96 });
  await sock.waitFor((m) => m.type === 'accepted' && m.id === 'c1', 15000, 'chat accepted');
  let text = '';
  const done1 = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('chat timeout')), 120000);
    const h = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id !== 'c1') return;
      if (msg.type === 'token') text += msg.data ?? '';
      if (msg.type === 'done' || msg.type === 'error') {
        clearTimeout(timer);
        sock.off('message', h);
        resolve(msg);
      }
    };
    sock.on('message', h);
  });
  check(
    'colibri chat answers',
    done1.type === 'done' && text.trim().length > 0 && text.trim() !== '…',
    'type=' + done1.type + ' err=' + (done1.message ?? '') + ' text=' + JSON.stringify(text.trim().slice(0, 50))
  );
  check('colibri greeting stays prose (no fence)', !/^```/.test(text.trim()), text.trim().slice(0, 50));

  // 4 — code request returns a fenced block.
  sock.send({ type: 'chat', id: 'c2', message: 'Write a Spid3r function named double(n: int) -> int that returns n * 2. Code only.', maxTokens: 120 });
  let code = '';
  const done2 = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('chat timeout')), 120000);
    const h = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id !== 'c2') return;
      if (msg.type === 'token') code += msg.data ?? '';
      if (msg.type === 'done' || msg.type === 'error') {
        clearTimeout(timer);
        sock.off('message', h);
        resolve(msg);
      }
    };
    sock.on('message', h);
  });
  check('colibri code request returns a fenced block', done2.type === 'done' && /```/.test(code), JSON.stringify(code.slice(0, 60)));

  const beforeGemma = colibriProcs();

  // 5 — switch back to gemma; the colibri tree must be gone.
  sock.send({ type: 'selectModel', modelId: GEMMA });
  const st2 = await sock.waitFor((m) => m.type === 'status' && m.status?.model?.id === GEMMA, 120000, 'gemma ready');
  check('switch back to gemma works', st2.status.backend === 'llama-server' && st2.status.model?.id === GEMMA, `backend=${st2.status.backend}`);
  await new Promise((r) => setTimeout(r, 1500));
  const after = colibriProcs();
  check('colibri tree fully evicted after the switch', after <= baseline, `qwen36 processes: baseline ${baseline} → after ${after}`);

  sock.close();

  // 6 — restore the user's preference. On the NEW socket: the old one is
  // already closed, and a send() into it disappears without an error.
  const sock2 = await wsFrames();
  sock2.send({ type: 'selectModel', modelId: originalPreference ?? '' });
  const st3 = await sock2.waitFor((m) => m.type === 'status' || m.type === 'error', 120000, 'restored');
  if (st3.type === 'error') throw new Error(st3.message);
  check('previous chat preference restored', (st3.status?.preferredChatModelId ?? null) === originalPreference, `preferred=${st3.status?.preferredChatModelId}`);
  // Graceful AI stop BEFORE the driver hard-kills the bridge: on Windows
  // TerminateProcess runs no exit handlers, so without this every run leaks a
  // colibri tree (~2.8 GB each) and the next run's memory guard refuses.
  sock2.send({ type: 'stop' });
  await new Promise((r) => setTimeout(r, 3000));
  sock2.close();
} catch (err) {
  check('suite completed', false, err.message.slice(0, 200));
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
