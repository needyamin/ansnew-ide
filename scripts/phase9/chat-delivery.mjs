/**
 * Delivery regression: a frame that never arrives must not cost 150 s.
 *
 * The reported failure: the pane said "AI request timed out — no response from
 * the bridge" after 150 s while the bridge reported zero active requests. That
 * is a half-open socket — the page believes it is OPEN, the frame goes nowhere,
 * and neither end raises an error.
 *
 * Here the first `chat` frame is dropped silently, exactly like that, and the
 * client must notice the missing acknowledgement, rebuild the socket, resend,
 * and answer.
 */
import { chromium } from 'playwright';

const HOST = '127.0.0.1';
const PORT = process.env.PORT || 5178;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

await page.addInitScript(() => {
  const origSend = WebSocket.prototype.send;
  // Swallow the first chat frame only — every later frame behaves normally.
  WebSocket.prototype.send = function (data) {
    const s = typeof data === 'string' ? data : '';
    if (!window.__droppedOnce && /"type":"chat"/.test(s)) {
      window.__droppedOnce = true;
      return;
    }
    return origSend.call(this, data);
  };
});

const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

try {
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
  await page.waitForTimeout(400);

  const t0 = Date.now();
  await page.locator('.aipane__input textarea').fill('hi');
  await page.keyboard.press('Enter');

  await page.waitForFunction(
    () => {
      const nodes = [...document.querySelectorAll('.aipane__msg--assistant')];
      const last = nodes[nodes.length - 1];
      if (!last) return false;
      const text = (last.querySelector('.aipane__msg-text')?.textContent ?? '').trim();
      return last.querySelector('.aipane__msg-actions') !== null && text.length > 0 && text !== '…';
    },
    null,
    { timeout: 45000 }
  );
  const elapsed = Date.now() - t0;

  const state = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.aipane__msg--assistant')];
    const last = nodes[nodes.length - 1];
    return {
      dropped: window.__droppedOnce === true,
      text: (last?.querySelector('.aipane__msg-text')?.textContent ?? '').trim(),
      isError: last?.classList.contains('aipane__msg--error') ?? false,
    };
  });

  check('the first frame was actually dropped', state.dropped, 'send() swallowed one chat frame');
  check('reply arrives after the resend', !state.isError && state.text.length > 0, `${elapsed} ms, ${JSON.stringify(state.text.slice(0, 50))}`);
  check('recovered well under the old 150 s watchdog', elapsed < 40000, `${elapsed} ms`);
  check('no page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join('; ') || 'none');
  await page.screenshot({ path: 'shots/phase9-chat-delivery.png' });
} catch (err) {
  check('ui probe completed', false, err.message.slice(0, 200));
  await page.screenshot({ path: 'shots/phase9-chat-delivery-fail.png' });
}

await browser.close();
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
