/**
 * Manual end-to-end probe (not part of npm test): exercises the model manager
 * against an ISOLATED models dir + a throwaway manifest + a dummy "model"
 * served slowly over loopback, so nothing here can touch the real weights in
 * %LOCALAPPDATA% — including any .part from a download the user has running.
 *
 * Verifies, in order:
 *   1. header button names the missing model and opens the manager
 *   2. the download auto-starts (one-click flow)
 *   3. the progress label shows % · speed · ETA
 *   4. Cancel keeps a resumable .part
 *   5. a resumed run completes and the row flips to installed
 *   6. Delete arms a two-step confirm, then removes the weights and frees
 *      the disk (row returns to Download)
 *
 *   node scripts/probe-model-manager.mjs
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const PORT = 5199;
const BRIDGE_PORT = 5198; // static dummy server
const DUMMY_MB = 60;

// ---- fixtures -------------------------------------------------------------
const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spid3r-probe-'));
const modelsDir = path.join(workDir, 'models');
await fs.mkdir(modelsDir, { recursive: true });

const dummy = Buffer.alloc(DUMMY_MB * 1024 * 1024, 0x5a);
const sha = createHash('sha256').update(dummy).digest('hex');
const manifestPath = path.join(workDir, 'models.json');
await fs.writeFile(
  manifestPath,
  JSON.stringify({
    models: [
      {
        id: 'probe-dummy',
        task: 'chat',
        tasks: ['chat'],
        file: 'probe-dummy.gguf',
        sha256: sha,
        bytes: dummy.length,
        source: `http://127.0.0.1:${BRIDGE_PORT}/probe-dummy.gguf`,
        license: 'probe-fixture',
        fimTokens: [],
        contextTokens: 1024,
      },
    ],
  })
);

// ---- slow static server (~5 MB/s so several progress frames land) ---------
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Length': dummy.length, 'Content-Type': 'application/octet-stream' });
  let off = 0;
  let stopped = false;
  const CHUNK = 1 * 1024 * 1024;
  const pump = () => {
    if (stopped) return;
    if (off >= dummy.length) {
      res.end();
      return;
    }
    const start = off;
    off = Math.min(off + CHUNK, dummy.length);
    // Respect backpressure: pause on false, resume on drain. Ending the
    // response here would truncate the transfer (Content-Length mismatch).
    if (!res.write(dummy.subarray(start, off))) {
      res.once('drain', () => setTimeout(pump, 200));
      return;
    }
    setTimeout(pump, 200);
  };
  req.on('close', () => {
    stopped = true;
  });
  pump();
});
await new Promise((r) => server.listen(BRIDGE_PORT, '127.0.0.1', r));

// ---- bridge ---------------------------------------------------------------
const bridge = spawn('node', ['server/bridge.js'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: String(PORT), SPID3R_AI_MODELS: modelsDir, SPID3R_AI_MANIFEST: manifestPath },
  stdio: 'ignore',
});
let bridgeUp = false;
for (let i = 0; i < 30 && !bridgeUp; i++) {
  await new Promise((r) => setTimeout(r, 500));
  bridgeUp = await fetch(`http://127.0.0.1:${PORT}/api/ai/status`).then((r) => r.ok).catch(() => false);
}
if (!bridgeUp) throw new Error('probe bridge did not come up');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
// The last run died with an external SIGTERM mid-poll — make any killer name itself.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.error(`PROBE: received ${sig}`);
    process.exit(2);
  });
}
process.on('uncaughtException', (err) => {
  console.error('PROBE: uncaughtException', err);
  process.exit(3);
});
process.on('unhandledRejection', (err) => {
  console.error('PROBE: unhandledRejection', err);
  process.exit(3);
});
try {
  await runFlow(page);
} finally {
  await browser.close().catch(() => {});
  bridge.kill();
  server.close();
  await fs.rm(workDir, { recursive: true, force: true }).catch((e) => console.error('cleanup rm failed:', e.message));
  console.log('probe done — temp fixtures removed');
}

async function runFlow(page) {
const notes = [];
const say = (k, v) => {
  notes.push(`${k}: ${v}`);
  console.log(`${k}: ${v}`);
};

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForSelector('.aipane', { timeout: 20000 });
await page.waitForTimeout(1200);

// With an all-absent inventory the first-run auto-open has already launched
// the manager (no target). Dismiss it, then exercise the one-click path.
const scrim = page.locator('.scrim');
if (await scrim.isVisible().catch(() => false)) {
  await page.locator('.modal__head button', { hasText: 'Close' }).first().click();
  await page.waitForTimeout(400);
  say('first-run auto-open', 'was open — dismissed to test the header-button path');
}

// 1 + 2: header button opens the manager AND the download starts itself.
const headerBtn = page.locator('.aipane__header button', { hasText: 'download' }).first();
say('header button', (await headerBtn.textContent())?.trim() ?? '(none)');
await headerBtn.click();
await page.waitForSelector('[data-testid="model-setup"]', { timeout: 10000 });
await page.waitForSelector('.modal .progress', { timeout: 20000 });
say('auto-start', 'progress bar appeared without any second click');

// 3: % · speed · ETA in the label.
console.log('polling for speed in progress label…');
let label = '';
for (let i = 0; i < 60; i++) {
  // Short locator timeout: the element disappears when the transfer ends or
  // errors, and a default 30 s wait per poll would hang the whole probe.
  label = (await page.locator('.modal .progress__label').innerText({ timeout: 2000 }).catch(() => '')).trim();
  if (label.includes('MB/s')) break;
  await page.waitForTimeout(300);
}
console.log('label poll finished');
say('progress label', label || '(never showed speed)');
await page.screenshot({ path: 'shots/probe-mgr-progress.png' });
console.log('progress screenshot saved');

// 4: cancel keeps the .part.
await page.locator('.model-row__actions button', { hasText: 'Cancel' }).first().click();
await page.waitForTimeout(1500);
const partAfterCancel = await fs.readdir(modelsDir);
say('dir after cancel', partAfterCancel.join(', '));
const rowAfterCancel = (await page.locator('.model-row').first().innerText()).replace(/\s+/g, ' ').trim();
say('row after cancel', rowAfterCancel);

// 5: resume to completion.
await page.locator('.model-row__actions button', { hasText: 'Download' }).first().click();
let installed = false;
for (let i = 0; i < 60; i++) {
  const txt = (await page.locator('.model-row').first().innerText()).replace(/\s+/g, ' ');
  if (txt.includes('installed')) {
    installed = true;
    break;
  }
  await page.waitForTimeout(1000);
}
say('resume completed', String(installed));

// 6: two-step delete, then verify the disk is clean.
await page.locator('.model-row__actions button', { hasText: 'Delete' }).first().click();
await page.waitForTimeout(300);
const confirmVisible = await page.locator('.model-row__actions button', { hasText: 'confirm delete' }).isVisible().catch(() => false);
say('two-step confirm', confirmVisible ? 'armed on first click' : '(confirm button did not appear)');
if (confirmVisible) {
  await page.locator('.model-row__actions button', { hasText: 'confirm delete' }).first().click();
  let deleted = false;
  for (let i = 0; i < 20; i++) {
    const txt = (await page.locator('.model-row').first().innerText()).replace(/\s+/g, ' ');
    if (txt.includes('not installed')) {
      deleted = true;
      break;
    }
    await page.waitForTimeout(500);
  }
  say('delete applied', String(deleted));
  say('dir after delete', (await fs.readdir(modelsDir)).join(', ') || '(empty — all disk freed)');
}
await page.screenshot({ path: 'shots/probe-mgr-final.png' });
}
