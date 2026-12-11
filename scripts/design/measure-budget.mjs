/**
 * Design probe #2 (not part of npm test): pane vertical budget. Measures how
 * the AI pane's height is divided between header, alert, transcript, composer
 * and footnote — at rest and with a long pasted draft — so a code-block
 * max-height fix can be checked against the composer instead of guessed.
 *
 *   node scripts/design/measure-budget.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = path.join(ROOT, 'dist');
const PORT = 5196;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/ai/status')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        status: { phase: 'ready', modelId: 'probe', enabled: true, startupMs: 900 },
        models: [{ id: 'probe', present: true, usable: true, backend: 'local' }],
      })
    );
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, items: [], entries: [] }));
    return;
  }
  let file = path.join(DIST, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
  const mime = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html';
  res.writeHead(200, { 'content-type': mime });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const code = '```spid3r\n' + Array.from({ length: 60 }, (_, i) => `  let v${i} = f(${i});`).join('\n') + '\n```';
const seed = {
  version: 1,
  savedAt: 1,
  draft: '',
  messages: [
    { role: 'user', content: 'write it' },
    { role: 'assistant', content: 'Here:\n\n' + code + '\n\nDone.' },
    { role: 'user', content: 'again' },
    { role: 'assistant', content: 'Here:\n\n' + code + '\n\nDone.' },
  ],
};

const probe = (page) =>
  page.evaluate(() => {
    const px = (n) => Math.round(n);
    const h = (sel) => {
      const e = document.querySelector(sel);
      return e ? px(e.getBoundingClientRect().height) : 0;
    };
    const pane = document.querySelector('.aipane');
    const list = document.querySelector('.aipane__list');
    const composer = document.querySelector('.aipane__composer');
    const parts = {
      header: h('.aipane__header'),
      alert: h('.aipane__alert'),
      list: h('.aipane__list'),
      composer: h('.aipane__composer'),
      resizer: h('.aipane__resizer'),
      input: h('.aipane__input'),
      textarea: h('.aipane__input textarea'),
      actions: h('.aipane__actions'),
      footnote: h('.aipane__footnote'),
      editing: h('.aipane__editing'),
    };
    return {
      viewport: { w: innerWidth, h: innerHeight },
      pane: { h: px(pane.getBoundingClientRect().height), w: px(pane.getBoundingClientRect().width) },
      parts,
      budget: parts.header + parts.alert + parts.list + parts.composer,
      composerChrome: parts.composer - parts.textarea,
      listScroll: { h: px(list.clientHeight), sh: px(list.scrollHeight) },
      footnoteClipped: (() => {
        const f = document.querySelector('.aipane__footnote');
        return f ? f.scrollWidth > f.clientWidth + 1 : false;
      })(),
    };
  });

const browser = await chromium.launch();
const results = {};
for (const [w, hh] of [
  [1440, 900],
  [1280, 720],
  [1100, 620],
]) {
  const page = await browser.newPage({ viewport: { width: w, height: hh } });
  await page.addInitScript((s) => localStorage.setItem('spid3r.chat.v1', JSON.stringify(s)), seed);
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aipane__msg');
  await page.waitForTimeout(1200);

  const rest = await probe(page);

  const ta = page.locator('.aipane__input textarea');
  await ta.click();
  await ta.fill('word '.repeat(1000)); // 5000 chars, one paragraph
  await page.waitForTimeout(400);
  const filled = await probe(page);

  // Worst case: long draft + edit-prompt banner + 60-line blocks above.
  await page.evaluate(() => {
    const first = document.querySelector('.aipane__msg-actions--user .mini');
    first?.click();
  });
  await page.waitForTimeout(400);
  const editing = await probe(page);

  results[`${w}x${hh}`] = { rest, filled, editing };
  await page.screenshot({ path: path.join(ROOT, `shots/design-budget-${w}x${hh}.png`) });
  await page.close();
}
await browser.close();
server.close();

for (const [k, v] of Object.entries(results)) {
  const row = (label, m) =>
    `${k} ${label.padEnd(8)} pane ${m.pane.h} | header ${m.parts.header} alert ${m.parts.alert} list ${m.parts.list} composer ${m.parts.composer} = ${m.budget}` +
    ` | ta ${m.parts.textarea} chrome ${m.composerChrome} | listScroll ${m.listScroll.h}/${m.listScroll.sh}` +
    ` | footnote clipped: ${m.footnoteClipped}`;
  console.log(row('rest', v.rest));
  console.log(row('draft', v.filled));
  console.log(row('editing', v.editing));
  console.log('');
}
