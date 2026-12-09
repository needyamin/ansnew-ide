import { chromium } from 'playwright';

const OUT = 'C:/Users/needyamin/OneDrive/Desktop/IDE/spid3r-ide/shots';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
await page.waitForTimeout(3000);

// ---- open the sample
await page.locator('.tree__row', { hasText: 'main.matrix' }).first().click();
await page.waitForTimeout(3000);

// ---- PROBLEM 1: live diagnostics after an edit
await page.locator('.panel__tab', { hasText: 'PROBLEMS' }).first().click();
await page.waitForTimeout(500);
const beforeText = await page.locator('.problems').innerText().catch(() => '');

await page.locator('.monaco-editor .view-lines').first().click();
await page.keyboard.press('Control+End');
await page.keyboard.type('\nfn broken() {\n    let bad: int = ;\n}\n');
await page.waitForTimeout(2500);
const afterText = await page.locator('.problems').innerText().catch(() => '');
await page.screenshot({ path: `${OUT}/qa-live-diagnostics.png` });
// The parse error only exists because of what we just typed, so its appearance
// proves the server saw the edit — a count comparison would be misleading
// because a parse error replaces the pre-existing semantic warning.
const liveWorks = afterText.includes('E1027') && !beforeText.includes('E1027');
console.log(`LIVE DIAGNOSTICS: ${liveWorks ? 'PASS' : 'FAIL'}`);
console.log('  before:', beforeText.replace(/\n/g, ' | ').slice(0, 140));
console.log('  after :', afterText.replace(/\n/g, ' | ').slice(0, 140));

// ---- PROBLEM 3: Ctrl+P must actually open a file
const tabsBefore = await page.locator('.tab').count();
await page.keyboard.press('Control+P');
await page.waitForTimeout(600);
await page.locator('.palette__input').fill('hello');
await page.waitForTimeout(500);
await page.keyboard.press('Enter');
await page.waitForTimeout(2000);
const tabsAfter = await page.locator('.tab').count();
console.log(`QUICK OPEN: tabs ${tabsBefore} -> ${tabsAfter} -> ${tabsAfter > tabsBefore ? 'PASS' : 'FAIL'}`);

// ---- PROBLEM 5: terminal survives a tab switch
await page.locator('.panel__tab', { hasText: 'TERMINAL' }).first().click();
await page.waitForTimeout(2500);
await page.locator('.xterm').click();
await page.keyboard.type('echo TERMINAL_SURVIVED');
await page.keyboard.press('Enter');
await page.waitForTimeout(1500);
await page.locator('.panel__tab', { hasText: 'OUTPUT' }).first().click();
await page.waitForTimeout(600);
await page.locator('.panel__tab', { hasText: 'TERMINAL' }).first().click();
await page.waitForTimeout(1200);
const termText = await page.locator('.xterm-screen').innerText().catch(() => '');
console.log(`TERMINAL PERSISTENCE: ${termText.includes('TERMINAL_SURVIVED') ? 'PASS' : 'FAIL'}`);
await page.screenshot({ path: `${OUT}/qa-terminal-persist.png` });

console.log('ERRORS:', errs.slice(0, 5).join(' ;; ') || 'none');
await browser.close();
