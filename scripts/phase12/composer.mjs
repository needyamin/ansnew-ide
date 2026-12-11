/**
 * Browser check for the AI composer's size behaviour.
 *
 * What it pins down, because each of these is easy to break silently:
 *   1. the placeholder is the short one (the long version wrapped to three
 *      lines and pushed the send button off the card),
 *   2. dragging the top edge makes the box taller by the distance dragged,
 *   3. the box still auto-grows with typed lines, past the dragged height,
 *   4. a drag can never eat the transcript (ceiling ≈ 42% of the window),
 *   5. double-clicking the grip resets to the content-driven height.
 *
 * Run through the driver so the bridge owns one shell lifetime:
 *
 *   node scripts/run-verify.mjs scripts/phase12/composer.mjs
 */
import fs from 'node:fs';
import { chromium } from 'playwright';

const PORT = process.env.PORT ?? '5178';
const URL = `http://127.0.0.1:${PORT}`;
const OUT = 'shots';
fs.mkdirSync(OUT, { recursive: true });

const failures = [];
const check = (name, ok, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => check('no page error', false, e.message));

try {
  await page.goto(URL, { waitUntil: 'domcontentloaded' });

  // The AI pane is a right sidebar, mounted by default; open it if a build
  // ever ships it closed.
  const composer = page.locator('.aipane__composer');
  if (!(await composer.isVisible().catch(() => false))) {
    await page.keyboard.press('Control+Alt+i');
  }
  await composer.waitFor({ state: 'visible', timeout: 15000 });
  // The sidebar animates in; a drag aimed at coordinates captured mid-slide
  // lands on whatever is passing under the cursor and looks like a no-op.
  await page.waitForTimeout(600);

  const ta = page.locator('.aipane__input textarea');
  const grip = page.locator('.aipane__resizer');
  const heightOf = async () => (await ta.boundingBox())?.height ?? 0;

  // 1. placeholder ---------------------------------------------------------
  const placeholder = await ta.getAttribute('placeholder');
  check('placeholder is short', placeholder === 'Ask about Spid3r, or describe a change…', `"${placeholder}"`);
  check('placeholder no longer carries the key hints', !/Enter to send/i.test(placeholder ?? ''));
  check('key hints moved to the title', /Shift\+Enter/.test((await ta.getAttribute('title')) ?? ''));

  // 2. the handle is quiet at rest, visible when you reach for it ----------
  const gripOpacity = () =>
    page.evaluate(() => getComputedStyle(document.querySelector('.aipane__resizer'), '::before').opacity);
  await page.mouse.move(700, 400); // away from the composer
  await page.waitForTimeout(220);
  const restOpacity = Number(await gripOpacity());
  check('grip is hidden at rest', restOpacity < 0.1, `opacity ${restOpacity}`);

  const gb = await grip.boundingBox();
  await page.mouse.move(gb.x + gb.width / 2, gb.y + gb.height / 2);
  await page.waitForTimeout(220);
  const hoverOpacity = Number(await gripOpacity());
  check('grip appears on hover', hoverOpacity > 0.5, `opacity ${hoverOpacity}`);

  // 3. drag to grow --------------------------------------------------------
  const base = await heightOf();
  // Re-read the handle: a font/layout shift between load and here moves it,
  // and a drag that starts on the textarea instead would look like a no-op.
  const box = await grip.boundingBox();
  const startY = box.y + box.height / 2;
  const x = box.x + box.width / 2;

  await page.mouse.move(x, startY);
  await page.mouse.down();
  for (let dy = 10; dy <= 90; dy += 10) await page.mouse.move(x, startY - dy);
  await page.mouse.up();

  const dragged = await heightOf();
  check('drag up grows the box', dragged > base + 60, `${Math.round(base)} → ${Math.round(dragged)} px (expected ~+90)`);

  // 4. content still grows past the dragged floor --------------------------
  // `fill`, not `type`: Enter is "send" in this composer by design, so typing
  // newlines would post messages instead of adding lines.
  await ta.fill('one\ntwo\nthree\nfour\nfive\nsix\nseven');
  const typed = await heightOf();
  check('long input grows past the dragged height', typed > dragged, `${Math.round(dragged)} → ${Math.round(typed)} px`);

  // 5. ceiling ------------------------------------------------------------
  const beforeCeiling = await heightOf();
  const grip2 = await grip.boundingBox();
  const y2 = grip2.y + grip2.height / 2;
  await page.mouse.move(x, y2);
  await page.mouse.down();
  for (let dy = 50; dy <= 1400; dy += 100) await page.mouse.move(x, y2 - dy);
  await page.mouse.up();
  const capped = await heightOf();
  const viewport = await page.evaluate(() => window.innerHeight);
  const ceiling = Math.max(120, Math.round(viewport * 0.42));
  check(
    'drag cannot swallow the transcript',
    capped <= ceiling + 2 && capped >= beforeCeiling,
    `${Math.round(capped)} px vs ceiling ${ceiling} px (window ${viewport})`,
  );
  check('composer still fits the pane', (await composer.boundingBox()).height < viewport * 0.75);

  // 6. double-click resets ------------------------------------------------
  // "Reset" means back to what the content needs, not back to empty — there
  // are still seven lines in the box.
  await grip.dblclick();
  const reset = await heightOf();
  check(
    'double-click resets to the content height',
    Math.abs(reset - typed) < 14,
    `${Math.round(capped)} → ${Math.round(reset)} px (content needs ${Math.round(typed)})`,
  );

  await page.screenshot({ path: `${OUT}/p12-composer-resize.png` });

  // A cleared box should be back to the two-row default.
  await ta.fill('');
  const empty = await heightOf();
  check('empty box returns to two rows', empty < base + 12, `${Math.round(empty)} px (default ${Math.round(base)})`);
} catch (err) {
  check('suite ran to completion', false, err.message);
} finally {
  await browser.close();
}

console.log(failures.length ? `\nFAILED: ${failures.length} — ${failures.join(', ')}` : '\nALL PASS');
process.exit(failures.length ? 1 : 0);
