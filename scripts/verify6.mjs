import { chromium } from 'playwright';

/**
 * Verifies the rename path, which is the one fix with no coverage.
 *
 * Before the fix: `renameTab` moved the tab but left the LSP document at the
 * old URI, and `changeDocument` silently dropped updates for URIs it had never
 * seen. So after a rename the buffer got no language features at all, and the
 * server kept publishing diagnostics for a path that no longer existed.
 *
 * Assertions:
 *   1. diagnostics migrate to the new path (Problems group follows the rename)
 *   2. typing after the rename still produces a NEW diagnostic — proving the
 *      document was adopted under its new URI rather than silently ignored
 */
const OUT = 'C:/Users/needyamin/OneDrive/Desktop/IDE/spid3r-ide/shots';
const NEW_NAME = 'renamed-probe.matrix';
const ORIGINAL = 'main.matrix';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

let dialogValue = null;
page.on('dialog', async (d) => {
  if (d.type() === 'prompt') await d.accept(dialogValue ?? NEW_NAME);
  else await d.accept();
});

await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
await page.waitForTimeout(3000);

// ---- open the sample and confirm it has diagnostics before the rename
await page.locator('.tree__row', { hasText: ORIGINAL }).first().click();
await page.waitForTimeout(3000);
await page.locator('.panel__tab', { hasText: 'PROBLEMS' }).first().click();
await page.waitForTimeout(600);
const before = await page.locator('.problems').innerText().catch(() => '');
console.log('BEFORE:', before.replace(/\n/g, ' | ').slice(0, 160));

// ---- rename through the explorer context menu
await page.locator('.tree__row', { hasText: ORIGINAL }).first().click({ button: 'right' });
await page.waitForTimeout(400);
dialogValue = NEW_NAME;
await page.locator('.ctxmenu__item', { hasText: 'Rename' }).first().click();
await page.waitForTimeout(2500);

const tabNames = await page.locator('.tab').allInnerTexts();
const renamedTab = tabNames.some((t) => t.includes(NEW_NAME));
console.log(`TAB FOLLOWED RENAME: ${renamedTab ? 'PASS' : 'FAIL'} (tabs: ${tabNames.join(', ')})`);

const afterRename = await page.locator('.problems').innerText().catch(() => '');
const groupFollowed = afterRename.includes(NEW_NAME) && !afterRename.includes(`/${ORIGINAL}`);
console.log(`DIAGNOSTICS MIGRATED: ${groupFollowed ? 'PASS' : 'FAIL'}`);
console.log('  after rename:', afterRename.replace(/\n/g, ' | ').slice(0, 160));

// ---- the real test: does the renamed buffer still talk to the language server?
await page.locator('.monaco-editor .view-lines').first().click();
await page.keyboard.press('Control+End');
await page.keyboard.type('\nfn after_rename() {\n    let bad: int = ;\n}\n');
await page.waitForTimeout(3000);
const afterEdit = await page.locator('.problems').innerText().catch(() => '');
const liveAfterRename = afterEdit.includes('E1027') && !afterRename.includes('E1027');
console.log(`LSP ALIVE AFTER RENAME: ${liveAfterRename ? 'PASS' : 'FAIL'}`);
console.log('  after edit:', afterEdit.replace(/\n/g, ' | ').slice(0, 160));

await page.screenshot({ path: `${OUT}/qa-rename-lsp.png` });

// ---- restore the original filename so the sample stays as shipped
page.removeAllListeners('dialog');
page.on('dialog', async (d) => {
  if (d.type() === 'prompt') await d.accept(ORIGINAL);
  else await d.accept();
});
await page.locator('.tree__row', { hasText: NEW_NAME }).first().click({ button: 'right' });
await page.waitForTimeout(400);
await page.locator('.ctxmenu__item', { hasText: 'Rename' }).first().click();
await page.waitForTimeout(1500);
console.log('RESTORED:', ORIGINAL);

console.log('ERRORS:', errs.slice(0, 5).join(' ;; ') || 'none');
await browser.close();
