/**
 * Design probe #4 (not part of npm test): A/B the code-block clamp.
 *
 *   A  current shipped rule      .aipane__codeblock { max-height: min(45vh, 420px) }
 *   B  container-query variant   .aipane__list { container-type: size } + min(55cqh, 420px)
 *   C  container-query variant   same, 70cqh
 *
 * For each, at rest and with a 5000-char draft, reports the block height, the
 * transcript height, whether the block fits inside the transcript without the
 * outer list having to scroll, and whether `container-type: size` damaged the
 * list's own width or scrollHeight.
 *
 *   node scripts/design/ab-clamp.mjs
 */
import { chromium } from 'playwright';

const URL = process.env.PROBE_URL ?? 'http://localhost:5188/';

const code = '```spid3r\n' + Array.from({ length: 60 }, (_, i) => `  let v${i} = f(${i});`).join('\n') + '\n```';
const seed = JSON.stringify({
  version: 2,
  activeId: 'a',
  items: [
    {
      id: 'a',
      title: 'clamp probe',
      createdAt: 1,
      updatedAt: 2,
      workspace: null,
      draft: '',
      messages: [
        { role: 'user', content: 'write it' },
        { role: 'assistant', content: 'Here:\n\n' + code + '\n\nDone.' },
        { role: 'user', content: 'again' },
        { role: 'assistant', content: 'Here:\n\n' + code + '\n\nDone.' },
      ],
    },
  ],
});

const VARIANTS = {
  A_vh45: '',
  B_cqh55: '.aipane__list{container-type:size}.aipane__codeblock{max-height:min(55cqh,420px)}',
  C_cqh70: '.aipane__list{container-type:size}.aipane__codeblock{max-height:min(70cqh,420px)}',
};

const browser = await chromium.launch();
const rows = [];

for (const [w, h] of [
  [1440, 900],
  [1100, 620],
]) {
  for (const [name, css] of Object.entries(VARIANTS)) {
    for (const draft of [false, true]) {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      await page.route('**/api/**', (r) =>
        r.fulfill({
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
      await page.addInitScript((s) => localStorage.setItem('spid3r.chat.v2', s), seed);
      await page.goto(URL, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.aipane__codeblock');
      await page.waitForTimeout(900);
      if (css) await page.addStyleTag({ content: css });
      if (draft) {
        const ta = page.locator('.aipane__input textarea');
        await ta.click();
        await ta.fill('word '.repeat(1000));
      }
      await page.waitForTimeout(500);

      const m = await page.evaluate(() => {
        const px = (n) => Math.round(n);
        const list = document.querySelector('.aipane__list');
        const block = document.querySelector('.aipane__codeblock');
        const body = document.querySelector('.aipane__codeblock-body');
        const br = block.getBoundingClientRect();
        const lr = list.getBoundingClientRect();
        return {
          listH: px(lr.height),
          listW: px(lr.width),
          listSH: px(list.scrollHeight),
          blockH: px(br.height),
          bodyH: px(body.getBoundingClientRect().height),
          bodySW: px(body.scrollWidth),
          bodyCW: px(body.clientWidth),
          fitsInList: br.height <= lr.height,
          ratio: Math.round((br.height / lr.height) * 100) / 100,
        };
      });
      rows.push({ vp: `${w}x${h}`, variant: name, draft, ...m });
      await page.close();
    }
  }
}
await browser.close();

console.log('vp        variant  draft  listH  blockH  fits  ratio  listW  bodySW/CW');
for (const r of rows) {
  console.log(
    `${r.vp.padEnd(9)} ${r.variant.padEnd(8)} ${String(r.draft).padEnd(6)} ${String(r.listH).padEnd(6)} ${String(
      r.blockH
    ).padEnd(7)} ${String(r.fitsInList).padEnd(5)} ${String(r.ratio).padEnd(6)} ${String(r.listW).padEnd(6)} ${r.bodySW}/${r.bodyCW}`
  );
}
