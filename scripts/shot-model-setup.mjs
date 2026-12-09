/**
 * Manual visual probe (not part of npm test): opens the Model Setup modal the
 * way the user does — via the header "…— download" button — and dumps what the
 * modal actually received (rows, dir, error banner, console messages).
 *
 *   node scripts/shot-model-setup.mjs shots/model-setup.png
 */
import { chromium } from 'playwright';

const OUT = process.argv[2] ?? 'shots/model-setup.png';
const PORT = process.env.PORT ?? '5178';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const consoleMsgs = [];
page.on('console', (m) => consoleMsgs.push(`[${m.type()}] ${m.text().slice(0, 160)}`));
page.on('pageerror', (e) => consoleMsgs.push(`[pageerror] ${e.message.slice(0, 160)}`));

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForSelector('.aipane', { timeout: 20000 });
await page.waitForTimeout(1500);

// Open the modal exactly as the user would.
await page.locator('.aipane__header button', { hasText: 'download' }).first().click();
await page.waitForSelector('[data-testid="model-setup"]', { timeout: 10000 });
// Give the one-shot WS round trip time to land (or the 10 s timeout to fire).
await page.waitForTimeout(2500);

const modal = page.locator('[data-testid="model-setup"]');
console.log('--- modal text ---');
console.log((await modal.innerText()).replace(/\n{2,}/g, '\n'));
const rows = await modal.locator('.model-row').count();
console.log('--- model rows:', rows, '---');
for (const r of await modal.locator('.model-row__title').allInnerTexts()) {
  console.log('  row:', r.replace(/\s+/g, ' ').trim());
}
await page.screenshot({ path: OUT, fullPage: false });
console.log('saved:', OUT);
console.log('--- console (first 12) ---');
for (const m of consoleMsgs.slice(0, 12)) console.log(' ', m);
await browser.close();
