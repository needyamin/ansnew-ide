/**
 * Manual visual probe (not part of npm test): verifies the model picker shows
 * the undownloaded optional model and the header offers the one-click path to
 * the model manager. Requires a bridge on the PORT below serving dist/.
 *
 *   node scripts/shot-model-picker.mjs shots/model-picker.png
 */
import { chromium } from 'playwright';

const OUT = process.argv[2] ?? 'shots/model-picker.png';
const PORT = process.env.PORT ?? '5178';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForSelector('.aipane', { timeout: 20000 });
await page.waitForTimeout(1500);

// The header button should name the one undownloaded chat candidate.
const setupBtn = page.locator('.aipane__header button', { hasText: 'download' }).first();
let setupLabel = null;
try {
  setupLabel = (await setupBtn.textContent({ timeout: 5000 }))?.trim() ?? null;
} catch {
  setupLabel = '(no download button in header)';
}
console.log('header setup button:', setupLabel);

// Open the picker and screenshot both the header and the open dropdown.
await page.locator('.aipane__model-select').first().click();
await page.waitForTimeout(400);

const pane = page.locator('.aipane');
const box = await pane.boundingBox();
await page.screenshot({
  path: OUT,
  clip: box ? { x: box.x, y: Math.max(0, box.y), width: box.width, height: Math.min(box.height, 720) } : undefined,
  fullPage: false,
});
console.log('saved:', OUT);
if (errs.length) console.log('pageerrors:', errs.slice(0, 3));
await browser.close();
