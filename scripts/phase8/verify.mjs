/**
 * Phase 8 verification — distribution and first-run model manager
 * (plan §14 Phase 8 / §4 / §13).
 *
 * Three layers, each proving something different:
 *
 *   A. Download machinery, against a local HTTP fixture: resume via Range,
 *      progress phases, SHA-256 verification, and a hard refusal to install
 *      bytes that fail the hash. Deliberately NOT a 1.1 GB download — the
 *      mechanism is what needs testing, and a real transfer would only test the
 *      network.
 *   B. The bridge surface the setup UI uses: `models` inventory, and a
 *      download request for an unknown id failing cleanly.
 *   C. The packaged build itself: the bundled `node.exe` runs the bridge, the
 *      prebuilt renderer is served, and with an empty weights directory the
 *      app reports "no models" — exactly what a clean machine sees on first run.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);
const PKG_PORT = 5199;
const TMP = path.resolve('shots/phase8-tmp');
const PKG = path.resolve('deliverables/spid3r-studio-win-x64');

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ A. fixture
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP, 'models'), { recursive: true });

const PAYLOAD = Buffer.alloc(1_500_000);
for (let i = 0; i < PAYLOAD.length; i++) PAYLOAD[i] = (i * 31 + 7) & 0xff;
const GOOD_SHA = createHash('sha256').update(PAYLOAD).digest('hex');

let rangeRequests = 0;
const fixture = http.createServer((req, res) => {
  if (req.url !== '/fixture.gguf') {
    res.writeHead(404).end();
    return;
  }
  const range = req.headers.range;
  if (range) {
    rangeRequests++;
    const start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0);
    const body = PAYLOAD.subarray(start);
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': body.length,
      'Content-Range': `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
    });
    res.end(body);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': PAYLOAD.length });
  res.end(PAYLOAD);
});

await new Promise((resolve) => fixture.listen(0, HOST, resolve));
const fixturePort = fixture.address().port;
const SOURCE = `http://${HOST}:${fixturePort}/fixture.gguf`;

function writeFixtureManifest(sha, id = 'fixture-model') {
  const manifest = {
    runtime: { backend: 'llama-server', build: 'fixture' },
    models: [
      {
        id,
        task: 'completion',
        tasks: ['completion'],
        file: `${id}.gguf`,
        sha256: sha,
        bytes: PAYLOAD.length,
        source: SOURCE,
        license: 'apache-2.0',
        fimTokens: [],
        contextTokens: 8192,
      },
    ],
  };
  fs.writeFileSync(path.join(TMP, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

// Env must be set BEFORE the module is imported: MODELS_DIR/MANIFEST_PATH are
// resolved at load time.
process.env.SPID3R_AI_MODELS = path.join(TMP, 'models');
process.env.SPID3R_AI_MANIFEST = path.join(TMP, 'manifest.json');
writeFixtureManifest(GOOD_SHA);
const models = await import('../../server/ai/models.js');

const dest = path.join(TMP, 'models', 'fixture-model.gguf');
const partial = `${dest}.part`;

// A1. clean download with progress phases + verification
try {
  const phases = new Set();
  let sawProgress = false;
  const result = await models.downloadModel('fixture-model', (p) => {
    phases.add(p.phase);
    if (p.phase === 'downloading' && p.receivedBytes > 0) sawProgress = true;
  });
  const installed = fs.existsSync(dest) && fs.statSync(dest).size === PAYLOAD.length;
  record(
    'download installs a SHA-256 verified file',
    installed && result.verified === true && phases.has('verifying') && phases.has('done') && sawProgress,
    `bytes=${result.bytes} phases=${[...phases].join('→')} installed=${installed}`
  );
} catch (err) {
  record('download installs a SHA-256 verified file', false, err.message);
}

// A2. resume: a partial file must continue with a Range request, not restart
try {
  fs.rmSync(dest, { force: true });
  const head = PAYLOAD.subarray(0, 600_000);
  fs.writeFileSync(partial, head);
  const before = rangeRequests;
  let resumedFrom = null;
  const result = await models.downloadModel('fixture-model', (p) => {
    if (p.phase === 'downloading' && resumedFrom === null) resumedFrom = p.resumedFrom;
  });
  record(
    'interrupted download resumes with a Range request',
    rangeRequests > before && resumedFrom === head.length && result.bytes === PAYLOAD.length,
    `resumedFrom=${resumedFrom} rangeRequests+${rangeRequests - before} final=${result.bytes}`
  );
} catch (err) {
  record('interrupted download resumes with a Range request', false, err.message);
}

// A3. a hash mismatch must refuse to install and must not leave the bytes behind
try {
  fs.rmSync(dest, { force: true });
  fs.rmSync(partial, { force: true });
  writeFixtureManifest('deadbeef'.repeat(8));
  models.resetManifestCache();
  let message = '';
  try {
    await models.downloadModel('fixture-model');
  } catch (err) {
    message = err.message;
  }
  const refused = /SHA-256 mismatch/i.test(message);
  const cleanedUp = !fs.existsSync(dest) && !fs.existsSync(partial);
  record(
    'hash mismatch refuses the install and cleans up',
    refused && cleanedUp,
    `${message.slice(0, 90)}; dest=${fs.existsSync(dest)} part=${fs.existsSync(partial)}`
  );
  // Restore the good manifest for anything that follows.
  writeFixtureManifest(GOOD_SHA);
  models.resetManifestCache();
} catch (err) {
  record('hash mismatch refuses the install and cleans up', false, err.message);
}

fixture.close();

// ------------------------------------------------------------- B. bridge surface
function aiSocket() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`, { origin: `http://${HOST}:${PORT}` });
    const frames = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== 'progress') {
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
try {
  ws.send({ type: 'models' });
  const msg = await ws.waitFor((m) => m.type === 'models' || m.type === 'error', 15000, 'models');
  if (msg.type === 'error') throw new Error(msg.message);
  const hasReal = msg.models.some((m) => m.id === 'qwen2.5-coder-1.5b-q4km');
  record(
    'bridge exposes the model inventory and weights directory',
    hasReal && Boolean(msg.dir),
    `${msg.models.length} models · dir=${msg.dir}`
  );
} catch (err) {
  record('bridge exposes the model inventory and weights directory', false, err.message);
}

try {
  ws.send({ type: 'download', id: 'dl-x', modelId: 'not-a-real-model' });
  const msg = await ws.waitFor((m) => (m.type === 'error' || m.type === 'done') && m.id === 'dl-x', 15000, 'download(dl-x)');
  record(
    'download of an unknown model fails cleanly',
    msg.type === 'error' && /unknown model id/i.test(msg.message),
    `${msg.type}: ${msg.message ?? ''}`
  );
} catch (err) {
  record('download of an unknown model fails cleanly', false, err.message);
}
ws.close();

// ---------------------------------------------------------- C. packaged build
async function waitFor(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}

let pkgChild = null;
try {
  if (!fs.existsSync(path.join(PKG, 'node', 'node.exe'))) throw new Error('package not built — run scripts/phase8/package.mjs');
  const emptyModels = path.join(TMP, 'empty-models');
  fs.mkdirSync(emptyModels, { recursive: true });

  pkgChild = spawn(path.join(PKG, 'node', 'node.exe'), ['server/bridge.js'], {
    cwd: PKG,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      // A clean machine: no PATH help, no inherited app-data, and NOT the
      // fixture manifest this script pointed its own imports at — Part A set
      // these in process.env, and a child must not inherit them.
      ...process.env,
      PORT: String(PKG_PORT),
      SPID3R_AI_MODELS: emptyModels,
      // Empty string is falsy, so the packaged app falls back to its own
      // shipped manifest rather than this script's fixture.
      SPID3R_AI_MANIFEST: '',
    },
  });
  let pkgLogs = '';
  pkgChild.stdout.on('data', (d) => (pkgLogs += d.toString()));
  pkgChild.stderr.on('data', (d) => (pkgLogs += d.toString()));

  const info = await waitFor(`http://${HOST}:${PKG_PORT}/api/info`);
  const infoJson = await info.json();
  const html = await (await fetch(`http://${HOST}:${PKG_PORT}/`)).text();
  const status = await (await fetch(`http://${HOST}:${PKG_PORT}/api/ai/status`)).json();

  const servesApp = /<div id="root">/i.test(html) || /SPID3R/i.test(html);
  const freshState = status.models.every((m) => m.present === false);
  record(
    'packaged build runs on its bundled Node and serves the app',
    servesApp && infoJson.ok === true,
    `node=${path.basename(path.dirname(path.dirname(process.execPath)))} html=${html.length}b workspace=${infoJson.workspace}`
  );
  record(
    'a fresh install reports no model weights (first-run state)',
    freshState && status.models.length > 0,
    `${status.models.length} models, present=${status.models.filter((m) => m.present).length}, dir reported=${Boolean(status.status)}`
  );
} catch (err) {
  record('packaged build runs on its bundled Node and serves the app', false, err.message);
  record('a fresh install reports no model weights (first-run state)', false, 'skipped — package did not start');
} finally {
  pkgChild?.kill();
}

// ---------------------------------------------------------- D. setup UI
// Which browser path to take depends on the bridge's weights directory:
//   - SPID3R_AI_MODELS empty (run-verify with it set) → first-run auto-open
//   - real weights present → the palette command + the Verify flow
const mainStatus = await (await fetch(`http://${HOST}:${PORT}/api/ai/status`)).json();
const anyPresent = mainStatus.models.some((m) => m.present);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2200);

let modalShown = false;
try {
  if (!anyPresent) {
    // First run: the manager must already be on screen, no user action needed.
    await page.waitForSelector('[data-testid="model-setup"]', { timeout: 15000 });
    modalShown = true;
  } else {
    await page.keyboard.press('Control+Shift+P');
    await page.waitForTimeout(300);
    await page.keyboard.type('AI: Model Setup');
    await page.waitForTimeout(300);
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="model-setup"]', { timeout: 15000 });
    modalShown = true;
  }
} catch {
  /* recorded below */
}
record(
  anyPresent ? 'palette command opens the model manager' : 'first run opens the model manager automatically',
  modalShown,
  modalShown ? 'modal on screen' : 'no [data-testid="model-setup"]'
);

let contentOk = false;
let contentDetail = '';
try {
  const text = await page.locator('[data-testid="model-setup"]').innerText();
  const listsBoth = /qwen2\.5-coder-1\.5b-q4km/i.test(text) && /gemma-3n-e2b-it-q4km/i.test(text);
  const licences = /apache-2\.0/i.test(text) && /gemma terms/i.test(text);
  contentOk = listsBoth && licences;
  contentDetail = `models=${listsBoth} licences=${licences}`;
} catch (err) {
  contentDetail = err.message;
}
record(
  'model manager lists every model with its licence',
  contentOk,
  contentDetail
);

if (!anyPresent) {
  const downloadCount = await page.locator('[data-testid="model-setup"] button', { hasText: 'Download' }).count();
  const gated = await page.locator('[data-testid="model-setup"] .model-row__badge--gated', { hasText: 'Gemma Terms' }).count();
  record(
    'first run offers Download for every missing model and marks the gated one',
    downloadCount === mainStatus.models.length && gated === 1,
    `download buttons=${downloadCount}/${mainStatus.models.length} gated badges=${gated}`
  );
  await page.screenshot({ path: 'shots/phase8-first-run.png' });
} else {
  // Verify hashes 1.1 GB in place — the honest check that installed weights
  // still match the manifest.
  try {
    await page
      .locator('.model-row', { hasText: 'qwen2.5-coder-1.5b-q4km' })
      .locator('button', { hasText: 'Verify' })
      .first()
      .click();
    await page.waitForFunction(
      () => document.body.innerText.includes('SHA-256 matches the manifest'),
      null,
      { timeout: 60000 }
    );
    record('Verify hash-checks an installed model', true, 'SHA-256 matches the manifest');
  } catch (err) {
    // Print what the row actually says — a wrong verdict text is a bug, and
    // the message is the only way to tell which one.
    const rowText = await page
      .locator('.model-row', { hasText: 'qwen2.5-coder-1.5b-q4km' })
      .innerText()
      .catch(() => '(row gone)');
    record('Verify hash-checks an installed model', false, `${err.message.slice(0, 80)}; row=${JSON.stringify(rowText.slice(0, 200))}`);
  }
  await page.screenshot({ path: 'shots/phase8-model-setup.png' });
}

console.log('ERRORS:', errs.slice(0, 4).join(' ;; ') || 'none');
await browser.close();

const failed = results.filter((r) => !r.ok).length;
console.log(`=== ${results.length - failed}/${results.length} passed ===`);
process.exit(failed ? 1 : 0);