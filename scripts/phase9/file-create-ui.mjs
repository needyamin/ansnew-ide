/**
 * "write yamin.matrix with hello output" → Create → approve → the file exists.
 *
 * The model has no filesystem access; App writes only after approval. This
 * drives the whole path through the real pane and checks the file on disk.
 */
import { chromium } from 'playwright';

const HOST = '127.0.0.1';
const PORT = process.env.PORT || 5178;
const NAME = 'yamin.matrix';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const fs = (path) => `/api/fs/${path}`;
const removeFile = () =>
  page
    .evaluate((name) => fetch('/api/fs/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: name }),
    }).then((r) => r.json()), NAME)
    .catch(() => null);

try {
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  // Start clean: an existing file would (correctly) be refused, not overwritten.
  await removeFile();

  await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
  await page.waitForTimeout(400);
  await page.locator('.aipane__input textarea').fill('write yamin.matrix with hello output');
  await page.keyboard.press('Enter');

  await page.waitForFunction(
    () => {
      const nodes = [...document.querySelectorAll('.aipane__msg--assistant')];
      const last = nodes[nodes.length - 1];
      return last && last.querySelector('.aipane__msg-actions') !== null;
    },
    null,
    { timeout: 120000 }
  );

  const createBtn = page.locator('.aipane__msg-actions button', { hasText: `Create ${NAME}` }).last();
  check('pane offers "Create yamin.matrix"', (await createBtn.count()) > 0);

  await createBtn.click();
  await page.waitForSelector('[data-testid="ai-diff"]', { timeout: 60000 });
  const badge = (await page.locator('.diff__badge').last().innerText()).trim();
  check('candidate is compiler-checked', /pars/i.test(badge), `badge="${badge}"`);

  // Nothing on disk until approval.
  const before = await page.evaluate((name) => fetch(`/api/fs/read?path=${encodeURIComponent(name)}`).then((r) => r.json()), NAME);
  check('file does not exist before approval', before.ok === false, JSON.stringify(before).slice(0, 60));

  await page.locator('.diff__foot button', { hasText: 'Apply' }).last().click();
  await page.waitForTimeout(1200);

  const after = await page.evaluate((name) => fetch(`/api/fs/read?path=${encodeURIComponent(name)}`).then((r) => r.json()), NAME);
  check('file written after approval', after.ok === true && /println/.test(after.content ?? ''), JSON.stringify((after.content ?? '').slice(0, 50)));

  const tabNames = await page.locator('.tab').allInnerTexts();
  check('new file opened in a tab', tabNames.some((t) => t.includes(NAME)), tabNames.join(' | ').slice(0, 80));

  const inTree = await page.locator('.tree__row', { hasText: NAME }).count();
  check('explorer shows the new file', inTree > 0);

  check('no page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join('; ') || 'none');
  await page.screenshot({ path: 'shots/phase9-file-create.png' });
} catch (err) {
  check('ui probe completed', false, err.message.slice(0, 200));
  await page.screenshot({ path: 'shots/phase9-file-create-fail.png' });
}

// Leave the workspace as we found it.
await removeFile();
await browser.close();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
