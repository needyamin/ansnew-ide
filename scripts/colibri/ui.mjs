/**
 * Browser check for the chat-model switcher (plan Phase 3):
 * dropdown lists both engines, switching from the header works live, and the
 * AI chip reflects the new resident model without a reload.
 */
import { chromium } from 'playwright';
import WebSocket from 'ws';

const PORT = process.env.PORT || 5277;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

try {
  // Reset any persisted chat preference first — through the bridge itself, not
  // by editing the file behind its config cache. Switching to an
  // already-selected model is correctly a no-op, and earlier runs may have
  // left ternary chosen. `selectModel ''` = "back to the manifest default".
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'selectModel', modelId: '' })));
    ws.on('message', (buf) => {
      const m = JSON.parse(buf.toString());
      if (m.type === 'status' || m.type === 'error') {
        ws.close();
        resolve();
      }
    });
    ws.on('error', () => resolve());
    setTimeout(() => resolve(), 60000);
  });

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
  await page.waitForTimeout(600);

  const select = page.locator('.aipane__model-select');
  check('switcher exists in the header', (await select.count()) === 1);

  const options = await select.locator('option').allInnerTexts();
  check(
    'lists both chat models with engine tags',
    options.some((o) => o.includes('gemma-3n-e2b-it-q4km') && o.includes('llama')) &&
      options.some((o) => o.includes('ternary-bonsai-2-9b-q2_0') && o.includes('colibri')),
    options.join(' | ').slice(0, 110)
  );

  // Switch to the colibri model through the UI.
  await select.selectOption('ternary-bonsai-2-9b-q2_0');
  const chip = page.locator('.statusbar .status-item', { hasText: 'AI:' }).first();
  await page.waitForFunction(
    () => document.querySelector('.statusbar .status-item[title*="Ternary"]') !== null ||
      [...document.querySelectorAll('.statusbar .status-item')].some((el) => /ternary-bonsai/i.test(el.textContent || '')),
    null,
    { timeout: 120000 }
  );
  check('AI chip shows the ternary model after the switch', true, (await chip.innerText().catch(() => '')).trim());

  // The value sticks across a status refresh.
  const value = await select.inputValue();
  check('switcher value is the ternary model', value === 'ternary-bonsai-2-9b-q2_0', value);

  // And a chat through the new backend works from the pane.
  const input = page.locator('.aipane__input textarea');
  await input.fill('hi');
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
  const reply = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.aipane__msg--assistant')];
    return (nodes[nodes.length - 1]?.querySelector('.aipane__msg-text')?.textContent ?? '').trim();
  });
  check('chat answers on the ternary model from the pane', reply.length > 0 && !/^\s*```/.test(reply), JSON.stringify(reply.slice(0, 60)));

  check('no page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join('; ') || 'none');
  await page.screenshot({ path: 'shots/colibri-switcher.png' });

  // Restore the default so the test leaves no preference behind. Through the
  // product: a relative path in /api/fs/write resolves against the WORKSPACE
  // root, so the previous file-based restore silently created a stray
  // workspace/server/ai/config.local.json while the real config kept ternary.
  await page.waitForTimeout(1000);
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'selectModel', modelId: '' })));
    ws.on('message', (buf) => {
      const m = JSON.parse(buf.toString());
      if (m.type === 'status' || m.type === 'error') {
        ws.close();
        resolve();
      }
    });
    ws.on('error', () => resolve());
    setTimeout(() => resolve(), 60000);
  });
  // Hand the engine back before the driver's hard kill.
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'stop' })));
    setTimeout(() => resolve(), 3000);
  });
} catch (err) {
  check('ui probe completed', false, err.message.slice(0, 200));
  await page.screenshot({ path: 'shots/colibri-switcher-fail.png' });
}

await browser.close();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
