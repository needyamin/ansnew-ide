/**
 * Design probe #3 (not part of npm test): header fit for the new conversation
 * header. Renders the live dev server at a range of sidebar widths and reports
 * whether the header's children overflow, which one shrinks, and whether any
 * control is clipped or pushed out of reach.
 *
 *   node scripts/design/measure-header.mjs
 */
import { chromium } from 'playwright';

const URL = process.env.PROBE_URL ?? 'http://localhost:5188/';

const browser = await chromium.launch();
const rows = [];

for (const width of [320, 360, 440, 560, 720]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('**/api/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        status: { phase: 'ready', modelId: 'probe', enabled: true },
        models: [{ id: 'probe', present: true, usable: true, backend: 'local' }],
        items: [],
        entries: [],
      }),
    })
  );
  await page.addInitScript(() => {
    localStorage.setItem(
      'spid3r.chat.v2',
      JSON.stringify({
        version: 2,
        activeId: 'a',
        items: [
          {
            id: 'a',
            title: 'Refactor the parser without breaking the diff cards',
            createdAt: 1,
            updatedAt: 2,
            workspace: null,
            messages: [
              { role: 'user', content: 'hello' },
              { role: 'assistant', content: 'hi' },
            ],
            draft: '',
          },
          { id: 'b', title: 'Second thread', createdAt: 1, updatedAt: 1, workspace: null, messages: [], draft: '' },
        ],
      })
    );
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aipane__header', { timeout: 20000 });
  await page.waitForTimeout(900);

  // Narrow the sidebar the way the app does: inline width on .aichat.
  await page.evaluate((w) => {
    const el = document.querySelector('.aichat');
    if (el) el.style.width = `${w}px`;
  }, width);
  await page.waitForTimeout(350);

  const m = await page.evaluate(() => {
    const px = (n) => Math.round(n);
    const head = document.querySelector('.aipane__header');
    const kids = [...head.children].map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        tag: el.tagName.toLowerCase(),
        cls: el.className?.toString().slice(0, 34) || '',
        w: px(r.width),
        right: px(r.right),
        clipped: el.scrollWidth > el.clientWidth + 1,
        shrink: cs.flexShrink,
        label: (el.textContent || '').trim().slice(0, 28),
      };
    });
    const hr = head.getBoundingClientRect();
    return {
      headerW: px(hr.width),
      headerSW: px(head.scrollWidth),
      overflow: head.scrollWidth > head.clientWidth + 1,
      kids,
      lastRight: px(kids.length ? kids[kids.length - 1].right : 0),
      headerRight: px(hr.right),
    };
  });

  // Is every header control actually clickable at this width?
  const clickable = await page.evaluate(() => {
    const head = document.querySelector('.aipane__header');
    const hr = head.getBoundingClientRect();
    return [...head.querySelectorAll('button')].map((b) => {
      const r = b.getBoundingClientRect();
      const inView = r.left >= hr.left - 0.5 && r.right <= hr.right + 0.5 && r.width > 0;
      return { title: (b.getAttribute('title') || '').slice(0, 24), w: Math.round(r.width), inView };
    });
  });

  rows.push({ width, ...m, clickable });
  await page.screenshot({ path: `shots/design-header-${width}.png`, clip: { x: 1440 - width, y: 0, width, height: 220 } });
  await page.close();
}

await browser.close();
for (const r of rows) {
  console.log(
    `w=${String(r.width).padEnd(4)} header ${r.headerW} scrollW ${r.headerSW} overflow=${r.overflow} lastRight ${r.lastRight}/${r.headerRight}`
  );
  for (const k of r.kids) {
    console.log(`   ${k.tag}.${k.cls} w=${k.w} shrink=${k.shrink} clipped=${k.clipped} "${k.label}"`);
  }
  const off = r.clickable.filter((c) => !c.inView);
  console.log(`   buttons out of view: ${off.length ? JSON.stringify(off) : 'none'}`);
  console.log('');
}
