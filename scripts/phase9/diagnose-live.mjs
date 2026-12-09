/** Live diagnosis of the user's stuck chat — watch frames on their bridge. */
import { chromium } from 'playwright';

const HOST = '127.0.0.1';
const PORT = 5178;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
page.on('console', (msg) => {
  const t = msg.text();
  if (/error|warn|ai|ws/i.test(t)) console.log(`[console:${msg.type()}] ${t.slice(0, 160)}`);
});
const wsFrames = [];
page.on('websocket', (ws) => {
  if (!ws.url().includes('/ai')) return;
  console.log(`[ws-open] ${ws.url()}`);
  ws.on('framereceived', (f) => {
    const p = (f.payload || '').toString();
    if (/chat|error|status/.test(p)) console.log(`[ws-recv] ${p.slice(0, 140)}`);
  });
  ws.on('framesent', (f) => {
    const p = (f.payload || '').toString();
    if (/chat/.test(p)) {
      wsFrames.push(p.slice(0, 120));
      console.log(`[ws-send] ${p.slice(0, 140)}`);
    }
  });
  ws.on('close', () => console.log('[ws-close] /ai socket closed'));
});

await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);
await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
await page.waitForTimeout(400);

const textarea = page.locator('.aipane__input textarea');
await textarea.fill('hi');
await page.keyboard.press('Enter');
console.log('[ui] sent hi, waiting up to 90s for real text (not "…")…');

try {
  await page.waitForFunction(
    () => {
      const msgs = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
      const last = msgs[msgs.length - 1];
      const text = (last?.textContent ?? '').trim();
      return text.length > 0 && text !== '…';
    },
    null,
    { timeout: 90000 }
  );
  const reply = await page.evaluate(() => {
    const msgs = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
    return (msgs[msgs.length - 1]?.textContent ?? '').slice(0, 120);
  });
  console.log(`[ui] REPLY ARRIVED: ${JSON.stringify(reply)}`);
} catch (err) {
  console.log(`[ui] TIMEOUT waiting for reply: ${err.message.slice(0, 100)}`);
  console.log(`[ui] chat frames sent on /ai: ${wsFrames.length}`);
  console.log(`[ui] page errors: ${errs.slice(0, 3).join(' ;; ') || 'none'}`);
}

await browser.close();
