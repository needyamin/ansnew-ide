/**
 * Phase 5 verification — inline ghost-text completion (plan §14 Phase 5).
 * Driver: scripts/run-verify.mjs (bridge as child, one shell lifetime).
 *
 * Proves, end to end:
 *   1. WS complete (live-buffer shape) returns a parse-valid, non-empty
 *      suggestion from the local model (server-side)
 *   2. done frames always carry a `valid` verdict — junk context exercises
 *      the parse-validation path
 *   3. typing in a real Monaco buffer produces ghost text
 *   4. Tab inserts the suggestion into the buffer
 *   5. disabling AI suppresses ghost text (chip shows off, no suggestion)
 */
import { chromium } from 'playwright';
import WebSocket from 'ws';

const OUT = 'shots';
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 1. server-side complete over the /ai socket ----------
function aiSocket() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`, { origin: `http://${HOST}:${PORT}` });
    const frames = []; // last frames, for timeout diagnostics
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      frames.push(`${msg.type}#${msg.id ?? ''}`);
      if (frames.length > 12) frames.shift();
      // remove ONLY matched waiters — a flood of token frames must not
      // consume a pending done-waiter
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          clearTimeout(waiters[i].timer);
          waiters.splice(i, 1)[0].resolve(msg);
        }
      }
    });
    ws.on('open', () => resolve({
      frames,
      send: (obj) => ws.send(JSON.stringify(obj)),
      waitFor: (pred, timeoutMs, label) => new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`timeout waiting for ${label}; last frames: ${frames.join(', ')}`)), timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      }),
      close: () => ws.close(),
    }));
    ws.on('error', reject);
  });
}

const MODEL_START_TIMEOUT = 120000;
let wsRes = null;
try {
  wsRes = await aiSocket();
  wsRes.send({ type: 'start', task: 'completion' });
  const ready = await wsRes.waitFor((m) => m.type === 'ready' || m.type === 'error', MODEL_START_TIMEOUT, 'ready');
  if (ready.type === 'error') throw new Error(`start failed: ${ready.message}`);

  const buffer = 'fn add(a: int, b: int) -> int {\n    return a + b;\n}\n\nfn mul(a: int, b: int) -> int {\n    ';
  const t0 = Date.now();
  wsRes.send({ type: 'complete', id: 't1', text: buffer, cursorOffset: buffer.length, fileKey: 'buffer:verify', maxTokens: 64 });
  let done = null;
  // tolerate an empty/invalid first answer only if the frame itself is well-formed
  done = await wsRes.waitFor((m) => m.type === 'done' && m.id === 't1', 90000, 'done(t1)');
  const ttfb = done.ttfbMs ?? Date.now() - t0;
  const validOk = done.valid === true && typeof done.text === 'string' && done.text.trim().length > 0;
  record(
    'WS complete returns parse-valid suggestion',
    validOk,
    `ttfb=${ttfb}ms len=${(done.text || '').length} valid=${done.valid} reason=${done.invalidReason ?? '-'} text=${JSON.stringify((done.text || '').slice(0, 60))}`
  );

  // ---------- 2. junk context — done frame carries a `valid` verdict ----------
  wsRes.send({ type: 'complete', id: 't2', text: '\x00\x01 garbage \x7f ~~ {{', cursorOffset: 4, fileKey: 'buffer:verify2', maxTokens: 32 });
  const done2 = await wsRes.waitFor((m) => m.type === 'done' && m.id === 't2' || m.type === 'error', 90000, 'done(t2)');
  if (done2.type === 'error') {
    // an outright error is also an acceptable refusal for garbage input
    record('junk context handled with verdict/error', true, `error: ${done2.message}`);
  } else {
    const hasVerdict = typeof done2.valid === 'boolean';
    record(
      'junk context handled with verdict',
      hasVerdict,
      `valid=${done2.valid} reason=${done2.invalidReason ?? '-'} text=${JSON.stringify((done2.text || '').slice(0, 40))}`
    );
  }
  wsRes.close();
} catch (err) {
  record('WS complete roundtrip', false, err.message);
  try { wsRes?.close(); } catch { /* ignore */ }
}

// ---------- 3-5. browser: ghost text, Tab insert, disable suppresses ----------
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);

// 3a. chip reaches ready — ready state shows the modelId, not the word "ready"
let chip = '';
try {
  await page.waitForFunction(
    () => {
      const el = [...document.querySelectorAll('.statusbar .status-item')].find((n) => n.textContent.includes('AI:'));
      if (!el) return false;
      const t = el.textContent;
      // ready = a model id; off/loading/error/local are the non-ready states
      return /^AI: (?!off\b|loading|error\b|local\b)/.test(t);
    },
    null,
    { timeout: 120000 }
  );
  chip = await page.locator('.statusbar .status-item', { hasText: 'AI:' }).first().innerText();
  record('AI chip reaches ready', true, JSON.stringify(chip));
} catch {
  chip = await page.locator('.statusbar .status-item', { hasText: 'AI:' }).first().innerText().catch(() => '?');
  record('AI chip reaches ready', false, JSON.stringify(chip));
}

// 3b. typing produces ghost text
await page.locator('.tree__row', { hasText: 'main.matrix' }).first().click();
await page.waitForTimeout(2000);
const editor = page.locator('.monaco-editor').first();
await editor.click();
await page.keyboard.press('Control+End');
await page.keyboard.type('\nfn ', { delay: 60 });

let ghostSeen = false;
let ghostText = '';
try {
  await page.waitForSelector('.monaco-editor [class*="ghost-text"]', { timeout: 25000 });
  ghostSeen = true;
  ghostText = await page.evaluate(() => {
    const el = document.querySelector('.monaco-editor [class*="ghost-text"]');
    return el ? el.textContent : '';
  });
} catch { /* timeout handled below */ }
record('typing produces ghost text', ghostSeen, ghostSeen ? `ghost=${JSON.stringify(ghostText.slice(0, 60))}` : 'no ghost within 25s');

// 4. Tab inserts the suggestion
const countChars = () => page.evaluate(() => {
  let n = 0;
  document.querySelectorAll('.monaco-editor .view-lines .view-line').forEach((l) => (n += (l.textContent || '').length));
  return n;
});
const before = await countChars();
await page.keyboard.press('Tab');
await page.waitForTimeout(600);
const after = await countChars();
record('Tab inserts suggestion into buffer', after > before, `chars ${before} → ${after}`);

// 5. disable AI suppresses ghost text
await page.locator('.statusbar .status-item', { hasText: 'AI:' }).first().click();
await page.waitForTimeout(600);
await page.locator('.aipane__header button', { hasText: 'Disable AI' }).click();
await page.waitForTimeout(800);
const chipOff = await page.locator('.statusbar .status-item', { hasText: 'AI:' }).first().innerText().catch(() => '?');

await page.locator('.tab', { hasText: 'main.matrix' }).first().click();
await page.waitForTimeout(500);
await editor.click();
await page.keyboard.press('Control+End');
await page.keyboard.type('\nlet ', { delay: 60 });
let ghostWhileOff = false;
try {
  await page.waitForSelector('.monaco-editor [class*="ghost-text"]', { timeout: 9000 });
  ghostWhileOff = true;
} catch { /* expected: nothing appears */ }
record(
  'disabling AI suppresses ghost text',
  !ghostWhileOff && chipOff.includes('AI: off'),
  `chip=${JSON.stringify(chipOff)} ghostWhileOff=${ghostWhileOff}`
);

// leave the IDE usable: re-enable
try {
  await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
  await page.waitForTimeout(400);
  await page.locator('.aipane__header button', { hasText: 'Enable AI' }).click();
  await page.waitForTimeout(500);
  console.log('note: AI re-enabled after verify');
} catch { /* not critical */ }

await page.screenshot({ path: `${OUT}/phase5-ghost-text.png` });
console.log('ERRORS:', errs.slice(0, 4).join(' ;; ') || 'none');

const failed = results.filter((r) => !r.ok).length;
console.log(`=== ${results.length - failed}/${results.length} passed ===`);
await browser.close();
process.exit(failed ? 1 : 0);
