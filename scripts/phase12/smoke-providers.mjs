/**
 * Browser smoke for custom endpoints — the integration path the backend suite
 * cannot cover: modal → test → save → picker → real chat round-trip.
 *
 * Run through the driver so the bridge owns one shell lifetime and no engine
 * leaks:
 *
 *   SPID3R_AI_CONFIG=<temp file> node scripts/run-verify.mjs scripts/phase12/smoke-providers.mjs
 *
 * The endpoint is a loopback fake: the real one is somebody else's server and
 * a smoke test must not depend on its uptime.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const PORT = process.env.PORT ?? '5178';
const OUT = 'shots';
fs.mkdirSync(OUT, { recursive: true });

const failures = [];
const check = (name, ok, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
};

// ------------------------------------------------------------ fake endpoint

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const parsed = (() => {
      try {
        return JSON.parse(body || '{}');
      } catch {
        return {};
      }
    })();
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'smoke-model' }] }));
      return;
    }
    if (parsed.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const c of [
        { choices: [{ index: 0, delta: { content: 'Hello' } }] },
        { choices: [{ index: 0, delta: { content: ' from the endpoint' } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]) {
        res.write(`data: ${JSON.stringify(c)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'p' }, finish_reason: 'length' }] }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const apiPort = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console: ${m.text()}`);
});

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForSelector('.aipane', { timeout: 20000 });
await page.waitForTimeout(1200);

// -------------------------------------------------------------- the flow

const addBtn = page.locator('.aipane__header button', { hasText: 'API' }).first();
check('header offers the + API entry', (await addBtn.count()) > 0);
await addBtn.click();
await page.waitForSelector('[data-testid="providers-setup"]', { timeout: 5000 });
check('providers modal opens', true);

await page.fill('[aria-label="Endpoint name"]', 'Smoke API');
await page.fill('[aria-label="Model id"]', 'smoke-model');
// The full endpoint on purpose: normalization is the friction this test exists for.
await page.fill('[aria-label="Base URL"]', `http://127.0.0.1:${apiPort}/v1/chat/completions`);
await page.fill('[aria-label="API key"]', 'smoke-key-1234567890');

await page.click('.provider-form__actions button:has-text("Test")');
await page.waitForSelector('.provider-form__verdict', { timeout: 25000 });
const verdict = (await page.locator('.provider-form__verdict').textContent()) ?? '';
check('test reports a live endpoint', /Connected in \d+ ms/.test(verdict), verdict.trim());

await page.screenshot({ path: path.join(OUT, 'providers-modal.png') });

await page.click('.provider-form__actions button:has-text("Save")');
await page.waitForSelector('.model-row:has-text("Smoke API")', { timeout: 25000 });
check('endpoint row appears after save', true);
check('key is shown masked only', !(await page.content()).includes('smoke-key-1234567890'));

await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(OUT, 'providers-saved.png') });
await page.click('.modal__head button:has-text("Close")');

// Picker should list the endpoint tagged with its host.
const options = await page.locator('.aipane__model-select option').allTextContents();
const remoteOption = options.find((o) => o.includes('Smoke API'));
check('picker lists the endpoint by host', Boolean(remoteOption && remoteOption.includes(`127.0.0.1:${apiPort}`)), remoteOption);
const selected = await page.locator('.aipane__model-select').inputValue();
check('picker selected the new endpoint', selected.startsWith('custom:'), selected);

// Honesty: the footnote must no longer claim everything is local.
const footnote = (await page.locator('.aipane__footnote').textContent()) ?? '';
check('footnote names the host and warns', footnote.includes(`127.0.0.1:${apiPort}`) && /leave this machine/.test(footnote), footnote.trim());

// Chat round-trip through the real bridge.
await page.fill('.aipane__input textarea', 'hello there');
await page.keyboard.press('Enter');
await page.waitForFunction(
  () => {
    const nodes = [...document.querySelectorAll('.aipane__msg--assistant')];
    const last = nodes[nodes.length - 1];
    return Boolean(last?.querySelector('.aipane__msg-actions'));
  },
  { timeout: 60000 }
);
const reply = await page.evaluate(() => {
  const nodes = [...document.querySelectorAll('.aipane__msg--assistant')];
  return (nodes[nodes.length - 1]?.querySelector('.aipane__msg-text')?.textContent ?? '').trim();
});
check('chat reply arrived from the endpoint', reply.includes('Hello from the endpoint'), reply.slice(0, 120));
await page.screenshot({ path: path.join(OUT, 'providers-chat.png') });

check('no page or console errors', errors.length === 0, errors.slice(0, 3).join(' | '));

await browser.close();
server.close();

console.log(failures.length ? `\n${failures.length} FAILED` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
