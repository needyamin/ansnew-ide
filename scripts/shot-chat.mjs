/**
 * Manual visual probe (not part of npm test): drives the real chat UI with a
 * real model reply, then screenshots the AI pane for before/after polish
 * comparison. Requires a bridge on :5178 and downloaded model weights.
 *
 *   node scripts/shot-chat.mjs shots/chat-before.png
 */
import { chromium } from 'playwright';

const OUT = process.argv[2] ?? 'shots/chat-ui.png';
const PROMPT =
  'Reply with ONE short sentence about the Spid3r language, then one ```matrix code block containing a small `fn add(a: int, b: int) -> int`. Nothing else.';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

await page.goto('http://127.0.0.1:5178/', { waitUntil: 'networkidle' });
await page.waitForSelector('.aipane', { timeout: 20000 });
if (process.env.CHAT_THEME) {
  // Visual QA only: flip the theme token without touching app state.
  await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), process.env.CHAT_THEME);
}
await page.waitForTimeout(1500);

const box = await page.locator('.aipane').boundingBox();
console.log('aipane box:', JSON.stringify(box));

// Send a real message — the composer, streaming, reply formatting and the
// action row are then all real DOM, not fixtures.
const input = page.locator('.aipane__input textarea');
await input.click();
await input.fill(PROMPT);
await page.keyboard.press('Enter');

// Wait for the reply to finish: the send button comes back and stops changing.
await page.waitForTimeout(90000);
await page.waitForTimeout(4000);

await page.screenshot({ path: OUT, fullPage: false });
console.log('saved:', OUT);
if (errs.length) console.log('pageerrors:', errs.slice(0, 3));
await browser.close();
