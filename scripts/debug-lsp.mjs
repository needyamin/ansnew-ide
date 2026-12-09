import { chromium } from 'playwright';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('console', (m) => console.log('CONSOLE', m.type(), m.text().slice(0, 200)));
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 200)));

await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
await page.waitForTimeout(3500);
console.log('STATUS:', (await page.locator('.statusbar').innerText()).replace(/\n/g, ' | '));

await page.locator('.tree__row', { hasText: 'main.matrix' }).first().click();
await page.waitForTimeout(3000);
console.log('STATUS AFTER OPEN:', (await page.locator('.statusbar').innerText()).replace(/\n/g, ' | '));

// Look at the Output panel for lsp log lines
await page.locator('.panel__tab', { hasText: 'OUTPUT' }).first().click();
await page.waitForTimeout(800);
const out = await page.locator('.output').innerText().catch(() => '');
console.log('OUTPUT:', out.slice(0, 600).replace(/\n/g, ' | ') || '(empty)');

// Problems
await page.locator('.panel__tab', { hasText: 'PROBLEMS' }).first().click();
await page.waitForTimeout(600);
console.log('PROBLEMS:', (await page.locator('.problems').innerText().catch(() => '(none)')).slice(0, 300).replace(/\n/g, ' | '));
console.log('problem rows:', await page.locator('.problem').count());

await browser.close();
