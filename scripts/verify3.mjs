import { chromium } from 'playwright';

const OUT = 'C:/Users/needyamin/OneDrive/Desktop/IDE/spid3r-ide/shots';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
await page.waitForTimeout(3000);
await page.locator('.tree__row', { hasText: 'main.matrix' }).first().click();
await page.waitForTimeout(3000);

// Engine comparison
await page.locator('.titlebar__menu button', { hasText: 'Compare' }).click();
await page.waitForTimeout(9000);
await page.screenshot({ path: `${OUT}/v-compare.png` });
console.log('COMPARE:', (await page.locator('.output').innerText().catch(() => '')).slice(-500).replace(/\n/g, ' | '));

// Terminal
await page.locator('.panel__tab', { hasText: 'TERMINAL' }).first().click();
await page.waitForTimeout(2500);
await page.locator('.xterm').click();
await page.keyboard.type('spid3r --version');
await page.keyboard.press('Enter');
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/v-terminal.png` });
console.log('TERM:', (await page.locator('.xterm-screen').innerText().catch(() => 'n/a')).slice(0, 300).replace(/\n/g, ' | '));

console.log('ERRORS:', errs.slice(0, 5).join(' ;; ') || 'none');
await browser.close();
