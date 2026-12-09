/**
 * Phase 9 — production testing (plan §14 Phase 9).
 *
 * Every fault the plan lists, exercised against the real runtime:
 *
 *   Fault bridge (dedicated children with controlled env, so a broken state
 *   can never poison the app under test):
 *     1. missing weight file        → clean, actionable error
 *     2. corrupt weight file        → llama-server dies at startup; the bridge
 *                                      must survive it
 *     3. insufficient RAM           → refusal with numbers, no server spawned
 *     4. restart                    → stop → start returns to ready
 *     5. IDE shutdown mid-inference → the bridge's death takes the inference
 *                                      server with it (no orphan, no leak)
 *
 *   Live bridge:
 *     6. large source file          → bounded context, bounded latency
 *     7. oversized region           → refused with the limit, not attempted
 *     8. rapid typing               → same-file preemption: many cancelled,
 *                                      one done, runtime still healthy
 *     9. simultaneous requests      → all complete (queued, not dropped)
 *    10. long inference + cancel    → slot freed, next request fast
 *    11. offline by construction    → the only outbound fetch in server/ai is
 *                                      the model download
 *    12. acceptance telemetry       → shown/accepted counted in the real editor
 *
 * Spawn note (plan §18): the whole suite runs under scripts/run-verify.mjs so
 * every bridge is a child of one shell lifetime.
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);
const TMP = path.resolve('shots/phase9-tmp');
const REAL_MANIFEST = path.resolve('models/manifests/models.json');
const results = [];

const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => `${Math.round(n / 1e6)} MB`;

// Sandbox note: this machine's Node shim routes rmSync through the OS trash,
// which can fail on a busy directory — the previous hard requirement crashed
// the whole suite at import time. Best effort: reuse whatever is here.
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* stale contents are overwritten per-test below */
}
fs.mkdirSync(TMP, { recursive: true });

// ------------------------------------------------------------------ helpers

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

/** Spawns a bridge with controlled env and resolves when /api/info answers. */
async function startBridge(port, extraEnv = {}) {
  const child = spawn(process.execPath, ['server/bridge.js'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), NO_COLOR: '1', ...extraEnv },
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));
  const deadline = Date.now() + 25000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`bridge exited early: ${logs.slice(-300)}`);
    try {
      const res = await fetch(`http://${HOST}:${port}/api/info`);
      if (res.ok) return { child, logs: () => logs };
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`bridge on :${port} never became ready: ${logs.slice(-300)}`);
    }
    await sleep(200);
  }
}

function aiSocket(port = PORT) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${port}/ai`, { origin: `http://${HOST}:${port}` });
    const frames = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      frames.push(msg);
      if (frames.length > 200) frames.shift();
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
            const timer = setTimeout(() => rej(new Error(`timeout ${label}; tail=${frames.slice(-6).map((f) => f.type).join(',')}`)), ms);
            waiters.push({ pred, resolve: res, timer });
          }),
        close: () => ws.close(),
      })
    );
    ws.on('error', reject);
  });
}

const START = 150000;

// ------------------------------------------------- 1–3. fault bridge

// 1. missing weight file
try {
  const empty = path.join(TMP, 'no-models');
  fs.mkdirSync(empty, { recursive: true });
  const b = await startBridge(5201, { SPID3R_AI_MODELS: empty });
  const ws = await aiSocket(5201);
  ws.send({ type: 'start', task: 'completion' });
  const msg = await ws.waitFor((m) => m.type === 'ready' || m.type === 'error', START, 'start(missing)');
  record(
    'missing weight file fails with an actionable error',
    msg.type === 'error' && /no completion model/i.test(msg.message),
    `${msg.type}: ${msg.message ?? ''}`.slice(0, 130)
  );
  ws.close();
  b.child.kill();
} catch (err) {
  record('missing weight file fails with an actionable error', false, err.message);
}

// 2. corrupt weight file — llama-server dies at startup, the bridge must not
try {
  const corruptDir = path.join(TMP, 'corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  const real = JSON.parse(fs.readFileSync(REAL_MANIFEST, 'utf8'));
  const entry = real.models.find((m) => m.id === 'qwen2.5-coder-1.5b-q4km');
  fs.writeFileSync(path.join(corruptDir, entry.file), Buffer.alloc(200_000, 0x00));
  const b = await startBridge(5201, { SPID3R_AI_MODELS: corruptDir });
  const ws = await aiSocket(5201);
  ws.send({ type: 'start', task: 'completion' });
  const msg = await ws.waitFor((m) => m.type === 'ready' || m.type === 'error', START, 'start(corrupt)');
  const refused = msg.type === 'error' && /exited during startup|did not become healthy/i.test(msg.message);
  // The bridge must still answer after the inference server died.
  ws.send({ type: 'status' });
  const st = await ws.waitFor((m) => m.type === 'status', 15000, 'status-after-crash');
  record(
    'corrupt weight file: inference server dies, bridge survives',
    refused && st.type === 'status',
    `${msg.type}: ${String(msg.message ?? '').slice(0, 110)}`
  );
  ws.close();
  b.child.kill();
} catch (err) {
  record('corrupt weight file: inference server dies, bridge survives', false, err.message);
}

// 3. insufficient RAM — refusal with numbers, and nothing spawned
try {
  const smallDir = path.join(TMP, 'small');
  fs.mkdirSync(smallDir, { recursive: true });
  const real = JSON.parse(fs.readFileSync(REAL_MANIFEST, 'utf8'));
  const entry = real.models.find((m) => m.id === 'qwen2.5-coder-1.5b-q4km');
  fs.writeFileSync(path.join(smallDir, entry.file), Buffer.alloc(4096, 0x00));
  const fake = { ...real, models: [{ ...entry, bytes: 64 * 1024 ** 3 }] };
  const fakeManifest = path.join(TMP, 'manifest-huge.json');
  fs.writeFileSync(fakeManifest, JSON.stringify(fake));
  const before = llamaProcessCount();
  const b = await startBridge(5201, { SPID3R_AI_MODELS: smallDir, SPID3R_AI_MANIFEST: fakeManifest });
  const ws = await aiSocket(5201);
  ws.send({ type: 'start', task: 'completion' });
  const msg = await ws.waitFor((m) => m.type === 'ready' || m.type === 'error', 30000, 'start(huge)');
  const after = llamaProcessCount();
  record(
    'insufficient RAM refuses with numbers and spawns nothing',
    msg.type === 'error' && /not enough free memory/i.test(msg.message) && after === before,
    `${String(msg.message ?? '').slice(0, 130)}; processes ${before}→${after}`
  );
  ws.close();
  b.child.kill();
} catch (err) {
  record('insufficient RAM refuses with numbers and spawns nothing', false, err.message);
}

// --------------------------------------- 6–10. live bridge stress

const ws = await aiSocket();

// 6. large source file — context must stay bounded and the answer must come
try {
  const unit =
    'fn sample_${i}(a: int, b: int) -> int {\n    let t = a * 2 + b;\n    if t > 100 {\n        println("big " + string(t));\n    }\n    return t;\n}\n\n';
  let big = '// large synthetic file\n';
  for (let i = 0; i < 900; i++) big += unit.replaceAll('${i}', String(i));
  const write = await fetch(`http://${HOST}:${PORT}/api/fs/write`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'large.matrix', content: big }),
  });
  if (!write.ok) throw new Error(`fs write failed: ${write.status}`);

  const t0 = Date.now();
  ws.send({
    type: 'complete',
    id: 'big1',
    text: big,
    cursorOffset: big.length - 1,
    fileKey: 'buffer:large',
    maxTokens: 64,
  });
  const done = await ws.waitFor((m) => (m.type === 'done' || m.type === 'error') && m.id === 'big1', 120000, 'done(big1)');
  const ms = Date.now() - t0;
  record(
    'large source file completes with bounded latency',
    done.type === 'done' && ms < 60000,
    `${mb(big.length)} file · ${done.type} in ${ms} ms · valid=${done.valid} · ttfb=${done.ttfbMs}ms`
  );
} catch (err) {
  record('large source file completes with bounded latency', false, err.message);
}

// 7. oversized region — refused with the limit, not attempted
try {
  const huge = 'let x = 1;\n'.repeat(2000); // 12 000 chars > 6 000 limit
  ws.send({ type: 'refactor', id: 'huge1', text: huge, path: 'large.matrix', regionStart: 0, regionEnd: huge.length });
  const msg = await ws.waitFor((m) => (m.type === 'error' || m.type === 'done') && m.id === 'huge1', 60000, 'refactor(huge1)');
  record(
    'oversized region is refused with the limit',
    msg.type === 'error' && /select a block under/i.test(msg.message),
    `${msg.type}: ${String(msg.message ?? '').slice(0, 120)}`
  );
} catch (err) {
  record('oversized region is refused with the limit', false, err.message);
}

// 8. rapid typing — same-file preemption keeps exactly one live request
try {
  const base = 'fn add(a: int, b: int) -> int {\n    return a + b;\n}\n\nfn mul(a: int, b: int) -> int {\n    ';
  let arrivedDone = 0;
  let arrivedCancelled = 0;
  for (let i = 0; i < 8; i++) {
    ws.send({
      type: 'complete',
      id: `rapid${i}`,
      text: base + 'let s = '.repeat(i + 1),
      cursorOffset: base.length + 8 * (i + 1),
      fileKey: 'buffer:rapid',
      maxTokens: 48,
    });
    await sleep(150);
  }
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline && arrivedDone + arrivedCancelled < 8) {
    const last = ws.frames[ws.frames.length - 1];
    const dones = ws.frames.filter((f) => f.type === 'done' && /^rapid\d/.test(f.id ?? '')).length;
    const cancels = ws.frames.filter((f) => f.type === 'cancelled' && /^rapid\d/.test(f.id ?? '')).length;
    if (dones > arrivedDone || cancels > arrivedCancelled) {
      arrivedDone = dones;
      arrivedCancelled = cancels;
    }
    await sleep(300);
  }
  // The runtime must still be healthy after the storm.
  ws.send({ type: 'complete', id: 'after-storm', text: base, cursorOffset: base.length, fileKey: 'buffer:after-storm', maxTokens: 32 });
  const after = await ws.waitFor((m) => (m.type === 'done' || m.type === 'error') && m.id === 'after-storm', 120000, 'after-storm');
  record(
    'rapid typing: same-file preemption, runtime stays healthy',
    arrivedDone === 1 && arrivedCancelled >= 6 && after.type === 'done',
    `done=${arrivedDone} cancelled=${arrivedCancelled} follow-up=${after.type} (ttfb ${after.ttfbMs ?? '—'}ms)`
  );
} catch (err) {
  record('rapid typing: same-file preemption, runtime stays healthy', false, err.message);
}

// 9. simultaneous requests — queued, not dropped
try {
  const text = 'fn add(a: int, b: int) -> int {\n    ';
  for (let i = 0; i < 3; i++) {
    ws.send({
      type: 'complete',
      id: `sim${i}`,
      text: `// file ${i}\n${text}`,
      cursorOffset: (`// file ${i}\n${text}`).length,
      fileKey: `buffer:sim${i}`,
      maxTokens: 32,
    });
  }
  const deadline = Date.now() + 120000;
  let dones = 0;
  while (Date.now() < deadline && dones < 3) {
    dones = ws.frames.filter((f) => f.type === 'done' && /^sim\d/.test(f.id ?? '')).length;
    await sleep(300);
  }
  record('three simultaneous requests all complete', dones === 3, `${dones}/3 done`);
} catch (err) {
  record('three simultaneous requests all complete', false, err.message);
}

// 10. long inference + cancel — the slot must free for the next request
try {
  ws.send({ type: 'chat', id: 'long1', message: 'Write a long essay about compilers.', maxTokens: 512 });
  // Cancelling before the model has even loaded is a no-op — the request id
  // does not exist yet (found the hard way: the first run "cancelled" nothing
  // and the reply finished normally). Wait for generation to actually start.
  await ws.waitFor((m) => m.type === 'token' && m.id === 'long1', START, 'token(long1)');
  await sleep(800);
  ws.send({ type: 'cancel', id: 'long1' });
  const cancelled = await ws.waitFor((m) => (m.type === 'cancelled' || m.type === 'done') && m.id === 'long1', 60000, 'cancel(long1)');
  ws.send({ type: 'complete', id: 'post-cancel', text: 'fn add(a: int, b: int) -> int {\n    ', cursorOffset: 33, fileKey: 'buffer:post-cancel', maxTokens: 32 });
  const next = await ws.waitFor((m) => (m.type === 'done' || m.type === 'error') && m.id === 'post-cancel', 120000, 'post-cancel');
  record(
    'cancel mid-generation frees the slot',
    cancelled.type === 'cancelled' && next.type === 'done' && (next.ttfbMs ?? 99999) < 5000,
    `first=${cancelled.type}; next=${next.type} ttfb=${next.ttfbMs ?? '—'}ms`
  );
} catch (err) {
  record('cancel mid-generation frees the slot', false, err.message);
}
ws.close();

// --------------------------------- 4–5. restart + shutdown, dedicated bridge

const baseCount = llamaProcessCount();
let shutBridge = null;
try {
  shutBridge = await startBridge(5202);
  const ws2 = await aiSocket(5202);

  // 4. model replacement is a stop → start cycle
  ws2.send({ type: 'start', task: 'chat' });
  const ready1 = await ws2.waitFor((m) => m.type === 'ready' || m.type === 'error', START, 'ready(chat1)');
  if (ready1.type === 'error') throw new Error(ready1.message);
  ws2.send({ type: 'stop' });
  await ws2.waitFor((m) => m.type === 'status', 15000, 'stop');
  // stop() now awaits the OS release, so the drop is already visible.
  const midCount = llamaProcessCount();
  ws2.send({ type: 'start', task: 'chat' });
  const ready2 = await ws2.waitFor((m) => m.type === 'ready' || m.type === 'error', START, 'ready(chat2)');
  record(
    'stop → start recovers to ready (model replacement path)',
    ready2.type === 'ready' && midCount === baseCount,
    `after stop processes=${midCount} (baseline ${baseCount}); second start=${ready2.type}`
  );

  // Hand the model back before the TerminateProcess kill, or bridge D's own
  // child becomes exactly the orphan the next scenario is hunting for.
  ws2.send({ type: 'stop' });
  await ws2.waitFor((m) => m.type === 'status', 15000, 'stop(before kill)');

  ws2.close();
  shutBridge.child.kill();
} catch (err) {
  record('stop → start recovers to ready (model replacement path)', false, err.message);
} finally {
  shutBridge?.child.kill();
}

// 5. IDE shutdown during inference: run the exact `process.on('exit')` code
// (runtime.shutdown) against a real llama-server child, then confirm the child
// is gone. TerminateProcess itself cannot run exit handlers — that residual is
// documented in plan §14 Phase 9 and mitigated by the signal wiring below.
try {
  const bridgeSrc = fs.readFileSync(path.resolve('server/bridge.js'), 'utf8');
  const handlers = ['exit', 'SIGINT', 'SIGHUP', 'SIGBREAK'];
  const wired = handlers.every((h) => bridgeSrc.includes(`process.on('${h}'`));
  const run = spawnSync(process.execPath, ['scripts/phase9/orphan.mjs'], {
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  });
  let result = null;
  try {
    result = JSON.parse(run.stdout.trim().split('\n').pop());
  } catch {
    /* recorded below */
  }
  record(
    'shutdown during inference leaves no orphan llama-server',
    Boolean(result?.ok) && wired,
    result ? result.detail : `child failed: ${(run.stderr || run.stdout || '').slice(-150)}`
  );
} catch (err) {
  record('shutdown during inference leaves no orphan llama-server', false, err.message);
}

// --------------------------------------- 11. offline by construction
try {
  const files = ['runtime.js', 'socket.js', 'context.js', 'prompts.js', 'hardware.js', 'grounding.js', 'diff.js', 'config.js'];
  const external = [];
  for (const f of files) {
    const src = fs.readFileSync(path.resolve('server/ai', f), 'utf8');
    const re = /fetch\(([^)]{0,80})/g;
    let m;
    while ((m = re.exec(src))) {
      const arg = m[1].replace(/\s+/g, ' ');
      if (!/this\.baseUrl|HOST|entry\.source/.test(arg)) external.push(`${f}: ${arg.trim().slice(0, 60)}`);
    }
  }
  // models.js is the one deliberate exception: it fetches entry.source to
  // download weights, and nothing else.
  const modelsSrc = fs.readFileSync(path.resolve('server/ai/models.js'), 'utf8');
  const modelsFetches = [...modelsSrc.matchAll(/fetch\(([^)]{0,40})/g)].map((m) => m[1].trim());
  const modelsOk = modelsFetches.length === 1 && modelsFetches[0].startsWith('entry.source');
  record(
    'offline by construction: only loopback calls, one download fetch',
    external.length === 0 && modelsOk,
    `non-loopback fetches: ${external.length ? external.join(' | ') : 'none'}; models.js fetches=${modelsFetches.join(',')}`
  );
} catch (err) {
  record('offline by construction: only loopback calls, one download fetch', false, err.message);
}

// --------------------------------------- 12. acceptance telemetry in the UI
try {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2200);

  // Wait for the AI chip to be ready, then type until ghost text appears.
  await page.waitForFunction(
    () => {
      const el = [...document.querySelectorAll('.statusbar .status-item')].find((n) => n.textContent.includes('AI:'));
      return el && /^AI: (?!off\b|loading|error\b|local\b)/.test(el.textContent);
    },
    null,
    { timeout: 150000 }
  );

  await page.locator('.tree__row', { hasText: 'hello.matrix' }).first().click();
  await page.waitForTimeout(1500);
  const editor = page.locator('.monaco-editor').first();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nfn ', { delay: 60 });

  let ghost = false;
  try {
    await page.waitForSelector('.monaco-editor [class*="ghost-text"]', { timeout: 40000 });
    ghost = true;
  } catch { /* counted below */ }

  if (ghost) {
    await page.keyboard.press('Tab');
    await page.waitForTimeout(600);
  }

  // The report reads the same persisted counters the editor increments.
  await page.keyboard.press('Control+Shift+P');
  await page.waitForTimeout(300);
  await page.keyboard.type('AI: Show Performance');
  await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  const report = await page.locator('.output').first().innerText();
  const shownMatch = /(\d+) shown/.exec(report);
  const acceptedMatch = /(\d+) accepted/.exec(report);
  const shown = shownMatch ? Number(shownMatch[1]) : 0;
  const accepted = acceptedMatch ? Number(acceptedMatch[1]) : 0;

  record(
    'acceptance telemetry counts shown and accepted suggestions',
    ghost && shown >= 1 && accepted >= 1,
    `ghost=${ghost} shown=${shown} accepted=${accepted}`
  );
  await page.screenshot({ path: 'shots/phase9-telemetry.png' });
  console.log('ERRORS:', errs.slice(0, 4).join(' ;; ') || 'none');
  await browser.close();
} catch (err) {
  record('acceptance telemetry counts shown and accepted suggestions', false, err.message);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`=== ${results.length - failed}/${results.length} passed ===`);
process.exit(failed ? 1 : 0);
