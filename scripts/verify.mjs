import { chromium } from 'playwright';

const url = process.argv[2] || 'http://127.0.0.1:5178/';
const out = process.argv[3] || '/tmp/v1.png';
const actions = process.argv[4] || '';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => {
  if (m.type() === 'error') errs.push('console: ' + m.text());
});

await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(3000);

const row = page.locator('.tree__row', { hasText: 'main.matrix' }).first();
if (await row.count()) {
  await row.click();
  await page.waitForTimeout(3500);
}

if (actions.includes('run')) {
  await page.locator('.btn--primary').first().click();
  await page.waitForTimeout(3000);
}
if (actions.includes('bytecode')) {
  await page.locator('.panel__tab', { hasText: 'BYTECODE' }).first().click();
  await page.waitForTimeout(800);
}
if (actions.includes('profile')) {
  await page.locator('.panel__tab', { hasText: 'PROFILE' }).first().click();
  await page.waitForTimeout(800);
}
if (actions.includes('terminal')) {
  await page.locator('.panel__tab', { hasText: 'TERMINAL' }).first().click();
  await page.waitForTimeout(1800);
}
if (actions.includes('palette')) {
  await page.keyboard.press('Control+Shift+P');
  await page.waitForTimeout(700);
}

await page.screenshot({ path: out });
const status = await page.locator('.statusbar').innerText().catch(() => 'n/a');
console.log('STATUS:', status.replace(/\n/g, ' | '));
console.log('ERRORS:', errs.slice(0, 6).join(' ;; ') || 'none');
await browser.close();
