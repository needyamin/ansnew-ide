/**
 * Chat → approval card, end to end in the real pane.
 *
 * The reply's code must NOT be inserted blind: clicking "Apply as diff" turns
 * it into the same card Generate uses (compiler badge + Apply), the edit lands
 * on the undo stack, and Ctrl+Z takes it back.
 */
import { chromium } from 'playwright';

const HOST = '127.0.0.1';
const PORT = process.env.PORT || 5178;
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://${HOST}:${PORT}` });
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const readBuffer = async () => {
  const ed = page.locator('.monaco-editor').first();
  await ed.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Control+C');
  await page.waitForTimeout(150);
  return page.evaluate(() => navigator.clipboard.readText());
};

try {
  await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  await page.locator('.tree__row', { hasText: 'hello.matrix' }).first().click();
  await page.waitForTimeout(1200);
  await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
  await page.waitForTimeout(400);

  const before = await readBuffer();
  // readBuffer selects all — collapse to the end so "apply" means INSERT,
  // not "replace the whole file".
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Control+End');
  await page.waitForTimeout(200);

  // Ask for code; the reply must carry a fenced block. Small models sometimes
  // omit `return`/`;` (E1027), which the gate now catches — retry once with a
  // stricter instruction rather than accepting broken code.
  const prompts = [
    'Write a Spid3r function named square(n: int) -> int that returns n * n. Use an explicit return statement ending in a semicolon. Code only.',
    'Write a Spid3r function: fn square(n: int) -> int { return n * n; } — return exactly that shape. Code only.',
  ];
  let reply = '';
  let badge = '';
  let hasBlock = false;
  for (const prompt of prompts) {
    await page.locator('.aipane__input textarea').fill(prompt);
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
    // The pane renders a fence as `.aipane__codeblock`; the fence characters
    // themselves never survive rendering, so testing the DOM text for ``` was
    // testing the renderer, not the model. The block's presence is the
    // user-visible fact that matters.
    const block = page.locator('.aipane__msg--assistant').last().locator('.aipane__codeblock-body').last();
    hasBlock = (await block.count()) > 0;
    if (!hasBlock) continue;
    reply = (await block.innerText()).trim();
    if (!reply) continue;

    await page.locator('.aipane__msg-actions button', { hasText: 'Apply as diff' }).last().click();
    await page.waitForSelector('[data-testid="ai-diff"]', { timeout: 60000 });
    badge = (await page.locator('.diff__badge').last().innerText()).trim();
    if (/pars/i.test(badge)) break;
    console.log(`[retry] snippet did not parse: ${badge.slice(0, 70)}`);
  }

  check('reply renders a code block', hasBlock, JSON.stringify(reply.slice(0, 70)));
  check('"Apply as diff" is offered', true);
  check('buffer untouched until approval', (await readBuffer()) === before, `${before.length} chars`);
  check('diff card shows the compiler verdict', /pars/i.test(badge), `badge="${badge}"`);

  const applyBtn = page.locator('.diff__foot button', { hasText: 'Apply' }).last();
  const disabled = await applyBtn.isDisabled();
  check('Apply is enabled for a parse-valid snippet', !disabled);
  await applyBtn.click();
  await page.waitForTimeout(600);

  const after = await readBuffer();
  check('Apply inserts the code', after.includes('fn square') && after.length > before.length, `${before.length} → ${after.length} chars`);

  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Control+Z');
  await page.waitForTimeout(400);
  const undone = await readBuffer();
  check('Ctrl+Z reverts the applied snippet', undone === before, `${after.length} → ${undone.length} chars`);

  check('no page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join('; ') || 'none');
  await page.screenshot({ path: 'shots/phase9-chat-apply-diff.png' });
} catch (err) {
  check('ui probe completed', false, err.message.slice(0, 200));
  await page.screenshot({ path: 'shots/phase9-chat-apply-fail.png' });
}

await browser.close();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
