import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST = path.join(ROOT, 'dist');
const PORT = 5198;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/ai/status')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: { phase: 'ready', modelId: 'probe', enabled: true }, models: [{ id: 'probe', present: true, usable: true, backend: 'local' }] }));
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, items: [], entries: [] }));
    return;
  }
  let file = path.join(DIST, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const lines = Array.from({ length: 40 }, (_, i) => `  let value_${i} = compute(${i}); // line ${i}`).join('\n');
const code = '```spid3r\n' + lines + '\n```';
const seed = {
  version: 1, savedAt: Date.now(), draft: '',
  messages: [
    { role: 'user', content: 'Write a function that does the thing.' },
    { role: 'assistant', content: 'Sure — here you go.\n\n' + code + '\n\nThis version is O(n).' },
    { role: 'user', content: 'Now do it again but with a much longer identifier: ' + 'z'.repeat(300) },
    { role: 'assistant', content: 'Noted.\n\n```spid3r\nconst x = "' + 'Q'.repeat(300) + '";\n```' },
  ],
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.addInitScript((s) => window.localStorage.setItem('spid3r.chat.v1', JSON.stringify(s)), seed);
await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.aipane__codeblock');
await page.waitForTimeout(1500);
await page.locator('.aipane__codeblock').first().scrollIntoViewIfNeeded();
await page.waitForTimeout(400);
await page.locator('.aipane').screenshot({ path: path.join(ROOT, 'shots/design-codeblock.png') });
const info = await page.evaluate(() => {
  const b = document.querySelector('.aipane__codeblock');
  const body = document.querySelector('.aipane__codeblock-body');
  const head = document.querySelector('.aipane__codeblock-head');
  const cs = getComputedStyle(body);
  return {
    blockW: Math.round(b.getBoundingClientRect().width),
    bodySW: Math.round(body.scrollWidth), bodyCW: Math.round(body.clientWidth),
    hasHScroll: body.scrollWidth > body.clientWidth,
    tabSize: cs.tabSize, whiteSpace: cs.whiteSpace, overflowX: cs.overflowX,
    headH: Math.round(head.getBoundingClientRect().height),
    msgActionsTop: Math.round(document.querySelector('.aipane__msg-actions').getBoundingClientRect().top),
  };
});
console.log(JSON.stringify(info, null, 2));
await browser.close();
server.close();
