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

// --- Run
await page.locator('.btn--primary').first().click();
await page.waitForTimeout(4000);
await page.screenshot({ path: `${OUT}/v-run.png` });
console.log('RUN output:', (await page.locator('.output').innerText().catch(() => '')).slice(0, 400).replace(/\n/g, ' | '));

// --- Bytecode via command palette
await page.keyboard.press('Control+Shift+P');
await page.waitForTimeout(600);
await page.locator('.palette__input').fill('Disassembly');
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/v-palette.png` });
await page.keyboard.press('Enter');
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/v-bytecode.png` });
console.log('BYTECODE rows:', await page.locator('.bytecode__row').count());

// --- Profile
await page.locator('.panel__tab', { hasText: 'PROFILE' }).first().click();
await page.waitForTimeout(600);
await page.screenshot({ path: `${OUT}/v-profile.png` });

// --- Terminal
await page.locator('.panel__tab', { hasText: 'TERMINAL' }).first().click();
await page.waitForTimeout(2200);
await page.locator('.xterm').click();
await page.keyboard.type('echo spid3r terminal works');
await page.keyboard.press('Enter');
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/v-terminal.png` });

console.log('ERRORS:', errs.slice(0, 5).join(' ;; ') || 'none');
await browser.close();
