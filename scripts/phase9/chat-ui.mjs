/**
 * Browser check for the chat fix: prose greeting (not "```matrix"), no stuck
 * "…", and a second turn that can only be answered from conversation history.
 */
import { chromium } from 'playwright';

const PORT = process.env.PORT || 5178;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => {
  if (m.type() === 'error') console.log(`[console.error] ${m.text().slice(0, 160)}`);
});
page.on('websocket', (ws) => {
  if (!ws.url().includes('/ai')) return;
  ws.on('framesent', (f) => {
    const p = String(f.payload);
    console.log(`[ws-send] ${p.slice(0, 160)}`);
  });
  ws.on('framereceived', (f) => {
    const p = String(f.payload);
    if (/"type":"(done|error|cancelled)"/.test(p)) console.log(`[ws-recv] ${p.slice(0, 160)}`);
  });
});

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/** Reads the last assistant bubble once it has stopped streaming. */
async function lastReply(timeout = 120000) {
  await page.waitForFunction(
    () => {
      const nodes = [...document.querySelectorAll('.aipane__msg--assistant')];
      const last = nodes[nodes.length - 1];
      if (!last) return false;
      const text = (last.querySelector('.aipane__msg-text')?.textContent ?? '').trim();
      const settled = last.querySelector('.aipane__msg-actions') !== null;
      return settled && text.length > 0 && text !== '…';
    },
    null,
    { timeout }
  );
  return page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.aipane__msg--assistant')];
    return (nodes[nodes.length - 1]?.querySelector('.aipane__msg-text')?.textContent ?? '').trim();
  });
}

async function ask(text) {
  const input = page.locator('.aipane__input textarea');
  await input.fill(text);
  await page.keyboard.press('Enter');
  return lastReply();
}

try {
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
  await page.waitForTimeout(400);

  const first = await ask('hi');
  check('greeting shows prose, not a fence', !/^\s*```/.test(first) && !/```/.test(first), JSON.stringify(first.slice(0, 70)));

  const second = await ask('My name is Ada.');
  check('second turn answers', second.length > 0 && !/^\s*```/.test(second), JSON.stringify(second.slice(0, 50)));

  const third = await ask('What is my name?');
  check('follow-up recalls the name from history', /ada/i.test(third), JSON.stringify(third.slice(0, 70)));

  // Grounding: open a real file, then ask about it. The pane must send the
  // buffer; without it the model can only ask for the code.
  await page.locator('.tree__row', { hasText: 'hello.matrix' }).first().click();
  await page.waitForTimeout(800);
  const grounded = await ask('Which function does the open file define? One short sentence.');
  check('chat reads the open buffer from the pane', /main/i.test(grounded), JSON.stringify(grounded.slice(0, 80)));

  check('no page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join('; ') || 'none');

  await page.screenshot({ path: 'shots/phase9-chat-fixed.png' });
} catch (err) {
  check('ui probe completed', false, err.message.slice(0, 160));
  const dump = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.aipane__msg')];
    return nodes.map((n) => ({
      cls: n.className,
      text: (n.querySelector('.aipane__msg-text')?.textContent ?? '').slice(0, 60),
      actions: !!n.querySelector('.aipane__msg-actions'),
    }));
  });
  console.log('[dump]', JSON.stringify(dump, null, 1).slice(0, 1200));
  await page.screenshot({ path: 'shots/phase9-chat-ui-fail.png' });
}

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length ? 1 : 0);
