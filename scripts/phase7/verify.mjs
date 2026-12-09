/**
 * Phase 7 verification — hardware optimisation and memory management
 * (plan §14 Phase 7 / §8).
 *
 * Proves:
 *   1. the resident server was started with the measured thread count, CPU
 *      backend and the manifest's context window (status is not decorative)
 *   2. every served request records real performance numbers (TTFB, prompt
 *      tokens, generation rate excluding prompt processing)
 *   3. switching models evicts the old server — exactly ONE llama-server process
 *      exists afterwards, and the new model still answers (the Phase 6 leak)
 *   4. the memory gate refuses an impossible load with numbers instead of dying
 *   5. the sweep result on disk justifies the shipped default
 *   6. the IDE's performance report shows the same numbers to the user
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { chromium } from 'playwright';
import WebSocket from 'ws';
import { canLoadModel, defaultThreads, KV_MARGIN } from '../../server/ai/hardware.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

/** Counts live llama-server processes. Windows-only, like the reference build. */
function llamaProcessCount() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq llama-server.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return out.split('\n').filter((l) => /llama-server\.exe/i.test(l)).length;
  } catch {
    return -1;
  }
}

function aiSocket() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`, { origin: `http://${HOST}:${PORT}` });
    const frames = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== 'token') {
        frames.push(`${msg.type}#${msg.id ?? ''}`);
        if (frames.length > 12) frames.shift();
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          clearTimeout(waiters[i].timer);
          waiters.splice(i, 1)[0].resolve(msg);
        }
      }
    });
    ws.on('open', () =>
      resolve({
        frames,
        send: (o) => ws.send(JSON.stringify(o)),
        waitFor: (pred, ms, label) =>
          new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`timeout ${label}; frames=${frames.join(',')}`)), ms);
            waiters.push({ pred, resolve: res, timer });
          }),
        close: () => ws.close(),
      })
    );
    ws.on('error', reject);
  });
}

const ws = await aiSocket();
const START = 120000;

// ---------- 1. start the code model and inspect what was actually launched
let startedStatus = null;
try {
  ws.send({ type: 'start', task: 'completion' });
  const ready = await ws.waitFor((m) => m.type === 'ready' || m.type === 'error', START, 'ready(completion)');
  if (ready.type === 'error') throw new Error(ready.message);
  startedStatus = ready.status;
  const expectedThreads = defaultThreads();
  record(
    'server starts with the measured thread count and CPU backend',
    startedStatus.threads === expectedThreads && startedStatus.backend === 'cpu' && startedStatus.ctxTokens === 8192,
    `threads=${startedStatus.threads} (default ${expectedThreads}) backend=${startedStatus.backend} ctx=${startedStatus.ctxTokens} resident=${Math.round((startedStatus.residentBytes ?? 0) / 1e6)}MB`
  );
} catch (err) {
  record('server starts with the measured thread count and CPU backend', false, err.message);
}

// ---------- 2. a served request records real performance numbers
try {
  ws.send({
    type: 'complete',
    id: 'p1',
    text: 'fn add(a: int, b: int) -> int {\n    ',
    cursorOffset: 33,
    fileKey: 'buffer:perf',
    maxTokens: 48,
  });
  await ws.waitFor((m) => (m.type === 'done' || m.type === 'error') && m.id === 'p1', START, 'done(p1)');

  ws.send({ type: 'status' });
  const st = await ws.waitFor((m) => m.type === 'status', 15000, 'status');
  const p = st.status.perf;
  record(
    'status reports measured request performance',
    Boolean(p && p.ttfbMs > 0 && p.genTokens > 0 && p.genTokPerSec > 0 && p.promptTokens > 0),
    p ? `ttfb=${p.ttfbMs}ms prompt=${p.promptTokens}tok gen=${p.genTokens}tok ${p.genTokPerSec}tok/s total=${p.totalMs}ms` : 'no perf recorded'
  );
} catch (err) {
  record('status reports measured request performance', false, err.message);
}

// ---------- 3. model switch evicts the resident server
try {
  const before = llamaProcessCount();
  ws.send({ type: 'start', task: 'chat' });
  const ready = await ws.waitFor((m) => m.type === 'ready' || m.type === 'error', START, 'ready(chat)');
  if (ready.type === 'error') throw new Error(ready.message);

  // The new model must actually answer — eviction that leaves a dead runtime
  // would pass a process count and fail the user.
  ws.send({ type: 'chat', id: 'c1', message: 'Reply with the single word: ready', maxTokens: 16 });
  const done = await ws.waitFor((m) => (m.type === 'done' || m.type === 'error') && m.id === 'c1', START, 'done(c1)');
  if (done.type === 'error') throw new Error(done.message);

  const after = llamaProcessCount();
  record(
    'model switch leaves exactly one llama-server process',
    after === 1,
    `processes before=${before} after=${after}; model=${ready.status.model?.id}; reply=${JSON.stringify(String(done.text).slice(0, 40))}`
  );
} catch (err) {
  record('model switch leaves exactly one llama-server process', false, err.message);
}

// ---------- 4. the memory gate refuses with numbers
try {
  const huge = 64 * 1024 ** 3;
  const refusal = canLoadModel(huge);
  const small = canLoadModel(64 * 1024 ** 2);
  record(
    'memory gate refuses an impossible load with numbers',
    refusal.ok === false && refusal.requiredBytes > refusal.freeBytes && small.ok === true,
    `64GB → need ${Math.round(refusal.requiredBytes / 1e6)}MB / free ${Math.round(refusal.freeBytes / 1e6)}MB (margin ${Math.round(KV_MARGIN * 100)}%); 64MB → ok=${small.ok}`
  );
} catch (err) {
  record('memory gate refuses an impossible load with numbers', false, err.message);
}

// ---------- 5. the sweep on disk justifies the shipped default
try {
  const file = 'shots/phase7-thread-sweep.json';
  const sweep = JSON.parse(fs.readFileSync(file, 'utf8'));
  const usable = sweep.rows.filter((r) => r.ok && r.gen1024);
  const best = sweep.best;
  const shipped = defaultThreads();
  // The shipped value must be at or very near the measured plateau — the point
  // of the sweep is that the default is data, not folklore.
  const bestGen = Math.max(...usable.map((r) => r.gen1024));
  const shippedRow = usable.find((r) => r.threads === shipped);
  const withinNoise = shippedRow && shippedRow.gen1024 >= bestGen * 0.95;
  record(
    'sweep result justifies the shipped thread default',
    Boolean(withinNoise && best),
    `shipped=${shipped} threads (${shippedRow?.gen1024} tok/s, best ${bestGen} tok/s at 1K); sweep best=${best?.threads} threads; rows=${usable.length}`
  );
} catch (err) {
  record('sweep result justifies the shipped thread default', false, err.message);
}

ws.close();

// ---------- 6. the IDE reports the same numbers
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

let perfShown = false;
let perfText = '';
try {
  await page.keyboard.press('Control+Shift+P');
  await page.waitForTimeout(300);
  await page.keyboard.type('AI: Show Performance');
  await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  perfText = await page.locator('.output').first().innerText();
  // Wording is "… · 16 threads · ctx 8192 · resident ~1397 MB".
  perfShown = /\d+\s+threads/.test(perfText) && /tok\/s/.test(perfText) && /resident/.test(perfText);
} catch {
  /* recorded below */
}
record(
  'IDE performance report shows threads and the last request',
  perfShown,
  perfShown ? JSON.stringify(perfText.split('\n').filter(Boolean).slice(0, 4).join(' | ').slice(0, 220)) : 'not shown'
);

await page.screenshot({ path: 'shots/phase7-performance.png' });
console.log('ERRORS:', errs.slice(0, 4).join(' ;; ') || 'none');

// The single-process invariant must survive the whole run, including the UI.
const finalCount = llamaProcessCount();
record('one llama-server process after the whole run', finalCount === 1, `count=${finalCount}`);

const failed = results.filter((r) => !r.ok).length;
console.log(`=== ${results.length - failed}/${results.length} passed ===`);
await browser.close();
process.exit(failed ? 1 : 0);
