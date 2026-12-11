/**
 * Design probe (not part of npm test): serves the built UI from dist on a
 * throwaway port, seeds the persisted transcript with pathological content
 * (unbreakable strings, a 500-line code block, a 5000-char composer draft),
 * and measures the layout. No bridge, no model — pure CSS/DOM evidence.
 *
 *   node scripts/design/measure-chat.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = path.join(ROOT, 'dist');
const PORT = 5199;

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/ai/status')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        status: { phase: 'ready', modelId: 'probe-model', startupMs: 1200, enabled: true },
        models: [
          { id: 'probe-model', present: true, usable: true, backend: 'local', kind: 'chat' },
        ],
      })
    );
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, entries: [], items: [], workspace: 'C:/probe' }));
    return;
  }
  let file = path.join(DIST, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const IDENT = 'x' + 'A1b2C3d4'.repeat(45); // ~360 chars, no break opportunity
const URL_LONG =
  'https://example.com/' + 'segment-with-no-spaces/'.repeat(18) + '?q=' + 'Z'.repeat(120);
const B64 = 'data:image/png;base64,' + 'iVBORw0KGgoAAAANSUhEUg'.repeat(24);

const longLine = Array.from({ length: 500 }, (_, i) => `  let value_${i} = compute(${i}); // line ${i}`).join('\n');
const oneHugeLine = 'const blob = "' + 'Q'.repeat(2000) + '";';

const prose = [
  'Here is the identifier you asked about: ' + IDENT,
  '',
  'It appears in ' + URL_LONG,
  '',
  'Inline code: `' + B64 + '`',
  '',
  'A short paragraph to keep the flow readable.',
].join('\n');

const codeReply = 'Long block follows.\n\n```spid3r\n' + longLine + '\n' + oneHugeLine + '\n```\n\nDone.';
const userLong = Array.from({ length: 60 }, (_, i) => `Sentence ${i} of a long pasted request.`).join(' ') + ' ' + IDENT;

const seed = {
  version: 1,
  savedAt: Date.now(),
  draft: '',
  messages: [
    { role: 'user', content: userLong },
    { role: 'assistant', content: prose },
    { role: 'user', content: 'show me the whole file' },
    { role: 'assistant', content: codeReply },
    { role: 'user', content: 'and the same again' },
    { role: 'assistant', content: codeReply },
    { role: 'user', content: 'one more' },
    { role: 'assistant', content: codeReply },
  ],
};

const browser = await chromium.launch();
const out = {};
for (const [theme, width, height] of [
  ['light', 1440, 900],
  ['dark', 1440, 900],
  ['light', 1100, 620],
]) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.addInitScript((s) => {
    window.localStorage.setItem('spid3r.chat.v1', JSON.stringify(s));
  }, seed);
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
  await page.waitForSelector('.aipane__msg', { timeout: 15000 });
  await page.waitForTimeout(1200);

  const m = await page.evaluate(() => {
    const px = (n) => Math.round(n);
    const list = document.querySelector('.aipane__list');
    const pane = document.querySelector('.aipane');
    const composer = document.querySelector('.aipane__composer');
    const blocks = [...document.querySelectorAll('.aipane__codeblock-body')];
    const msgText = [...document.querySelectorAll('.aipane__msg-text')];
    return {
      docScroll: { w: px(document.documentElement.scrollWidth), cw: px(document.documentElement.clientWidth) },
      bodyScroll: { w: px(document.body.scrollWidth), cw: px(document.body.clientWidth) },
      pane: { w: px(pane.getBoundingClientRect().width), sw: px(pane.scrollWidth) },
      list: {
        h: px(list.clientHeight),
        sw: px(list.scrollWidth),
        cw: px(list.clientWidth),
        sh: px(list.scrollHeight),
      },
      composerH: px(composer.getBoundingClientRect().height),
      paneH: px(pane.getBoundingClientRect().height),
      blocks: blocks.map((b) => ({
        sw: px(b.scrollWidth),
        cw: px(b.clientWidth),
        h: px(b.getBoundingClientRect().height),
        lines: b.textContent.split('\n').length,
        overflowX: getComputedStyle(b).overflowX,
        maxH: getComputedStyle(b).maxHeight,
      })),
      widestMsg: Math.max(...msgText.map((e) => px(e.scrollWidth))),
      actionsWhiteSpace: getComputedStyle(document.querySelector('.aipane__msg-actions .mini')).whiteSpace,
      actionBtnHeights: [...document.querySelectorAll('.aipane__msg-actions .mini')].map((b) =>
        px(b.getBoundingClientRect().height)
      ),
    };
  });

  // Composer stress: 5000 chars, single paragraph (no newlines).
  const ta = page.locator('.aipane__input textarea');
  await ta.click();
  await ta.fill('word '.repeat(1000));
  await page.waitForTimeout(400);
  m.composerStress = await page.evaluate(() => {
    const px = (n) => Math.round(n);
    const ta = document.querySelector('.aipane__input textarea');
    const pane = document.querySelector('.aipane');
    const list = document.querySelector('.aipane__list');
    return {
      taH: px(ta.getBoundingClientRect().height),
      composerH: px(document.querySelector('.aipane__composer').getBoundingClientRect().height),
      paneH: px(pane.getBoundingClientRect().height),
      listH: px(list.getBoundingClientRect().height),
      taScrollX: px(ta.scrollWidth - ta.clientWidth),
    };
  });

  // Jump-to-latest overlap: scroll to top, measure chip vs composer top.
  await ta.fill('');
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const l = document.querySelector('.aipane__list');
    l.scrollTop = 0;
    l.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(300);
  m.jump = await page.evaluate(() => {
    const chip = document.querySelector('.aipane__jump');
    if (!chip) return { present: false };
    const c = chip.getBoundingClientRect();
    const comp = document.querySelector('.aipane__composer').getBoundingClientRect();
    return {
      present: true,
      chipTop: Math.round(c.top),
      chipBottom: Math.round(c.bottom),
      composerTop: Math.round(comp.top),
      overlapsComposer: c.bottom > comp.top,
    };
  });

  m.pageErrors = errs;
  out[`${theme}-${width}x${height}`] = m;
  await page.screenshot({
    path: path.join(ROOT, `shots/design-chat-${theme}-${width}x${height}.png`),
    fullPage: false,
  });
  await page.close();
}

await browser.close();
server.close();
console.log(JSON.stringify(out, null, 2));
