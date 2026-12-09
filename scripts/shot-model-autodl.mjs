/**
 * Manual visual probe (not part of npm test): verifies the one-click auto
 * download flow end to end — header button → manager opens → download starts
 * by itself → progress frames arrive → cancel keeps a resumable partial.
 *
 * Requires a bridge on the PORT below serving dist/. Cancels after a few
 * seconds so the probe never commits to a multi-GB transfer.
 *
 *   node scripts/shot-model-autodl.mjs shots/model-autodl.png
 */
import { chromium } from 'playwright';

const OUT = process.argv[2] ?? 'shots/model-autodl.png';
const PORT = process.env.PORT ?? '5178';
const TARGET = 'qwen3-coder-30b-a3b-ud-q4xl';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const consoleMsgs = [];
page.on('console', (m) => consoleMsgs.push(`[${m.type()}] ${m.text().slice(0, 160)}`));
page.on('pageerror', (e) => consoleMsgs.push(`[pageerror] ${e.message.slice(0, 160)}`));

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForSelector('.aipane', { timeout: 20000 });
await page.waitForTimeout(1500);

// One click: header button names the model, the manager auto-starts it.
await page.locator('.aipane__header button', { hasText: 'download' }).first().click();
await page.waitForSelector('[data-testid="model-setup"]', { timeout: 10000 });

// The auto-start effect fires once the inventory lands — poll for a progress bar.
let progressLabel = '(no progress appeared)';
try {
  await page.waitForSelector('.modal .progress', { timeout: 20000 });
  await page.waitForTimeout(4000); // let a few real chunks land
  progressLabel = (await page.locator('.modal .progress__label').innerText()).trim();
} catch {
  /* fall through — dump whatever the modal shows */
}
console.log('progress label:', progressLabel);

const busyRow = page.locator('.model-row', { hasText: TARGET });
console.log('--- busy row text ---');
console.log((await busyRow.innerText()).replace(/\n{2,}/g, '\n'));

// Cancel: the partial must be kept (resumable), the row returns to Download.
const cancelBtn = page.locator('.model-row__actions button', { hasText: 'Cancel' }).first();
if (await cancelBtn.isVisible().catch(() => false)) {
  await cancelBtn.click();
  await page.waitForTimeout(1500);
}
await page.waitForTimeout(500);
console.log('--- row after cancel ---');
console.log((await busyRow.innerText()).replace(/\n{2,}/g, '\n'));

const modal = page.locator('[data-testid="model-setup"]');
await page.screenshot({ path: OUT, fullPage: false });
console.log('saved:', OUT);
console.log('--- console (first 10) ---');
for (const m of consoleMsgs.slice(0, 10)) console.log(' ', m);
await browser.close();
