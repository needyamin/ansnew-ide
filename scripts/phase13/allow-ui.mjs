/**
 * Phase 13 — the AI chat permission card ("Allow" / "Deny") flow, in a real browser.
 *
 * Regression guard for the bug where clicking Allow on a proposed
 * `spid3r run hello.matrix` did execute the command but left no visible trace:
 * the output went to the Output buffer while the panel stayed on Problems, so
 * the button looked like a no-op. Allow must open the Terminal tab, echo the
 * command there, show the real stdout/stderr + exit code, and update the card.
 *
 * Run:
 *   SPID3R_AI_CONFIG=.tmp/p13-allow-config.json node scripts/run-verify.mjs scripts/phase13/allow-ui.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import WebSocket from 'ws';

const PORT = process.env.PORT ?? '5178';
const ROOT = process.cwd();
const SHOTS = path.join(ROOT, 'shots');
const CONFIG_PATH = process.env.SPID3R_AI_CONFIG;
const REAL_CONFIG = path.join(ROOT, 'server', 'ai', 'config.local.json');
fs.mkdirSync(SHOTS, { recursive: true });

if (!CONFIG_PATH || path.resolve(CONFIG_PATH) === path.resolve(REAL_CONFIG)) {
  console.error('BLOCKED: set SPID3R_AI_CONFIG to a throwaway file — this suite writes a provider into it.');
  process.exit(2);
}
fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
if (!fs.existsSync(CONFIG_PATH)) fs.writeFileSync(CONFIG_PATH, '{}');

const MODEL = 'qa-chat-model';
const KEY = 'sk-qa-p13-allow';
const REPLIES = [
  [
    'To run this code, you would use the following command:',
    '',
    '```bash',
    'spid3r run hello.matrix',
    '```',
    '',
    'This will compile and execute the hello.matrix file.',
  ].join('\n'),
  ['Run it with:', '', '```bash', 'spid3r run lists.matrix', '```'].join('\n'),
];
let replyIdx = 0;

const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (!req.url.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    let parsed = {};
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      /* tolerate a non-JSON body */
    }
    if (!parsed.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'qa-probe',
          object: 'chat.completion',
          model: MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: 'p' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      );
      return;
    }
    const reply = REPLIES[Math.min(replyIdx, REPLIES.length - 1)];
    replyIdx += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const parts = reply.match(/[\s\S]{1,24}/g) ?? [reply];
    let i = 0;
    let closed = false;
    res.on('close', () => {
      closed = true;
    });
    const tick = () => {
      if (closed) return;
      if (i < parts.length) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: parts[i] } }] })}\n\n`);
        i += 1;
        setTimeout(tick, 25);
      } else {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }
    };
    setTimeout(tick, 20);
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const FAKE = `http://127.0.0.1:${fake.address().port}`;

const results = [];
const pageErrors = [];
const consoleErrors = [];
let passed = 0;
let failed = 0;

function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    results.push(`  PASS  ${name}`);
  } else {
    failed += 1;
    results.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 940 } });
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(msg.text());
});

async function waitFor(label, fn, ms = 30000, arg = undefined) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await page.evaluate(fn, arg).catch(() => undefined);
    if (last) return last;
    await page.waitForTimeout(150);
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

const idle = () => waitFor('the reply to finish', () => !document.querySelector('.aipane__send--stop'), 60000);

const terminalBuffer = () =>
  page.evaluate(() => {
    const host = document.querySelector('.terminal');
    const term = host && host.__xterm;
    if (!term) return '';
    const buf = term.buffer.active;
    let all = '';
    for (let i = 0; i < buf.length; i++) all += (buf.getLine(i)?.translateToString(true) ?? '') + '\n';
    return all;
  });

function saveProvider() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
    const timer = setTimeout(() => reject(new Error('providerSave timed out')), 20000);
    ws.on('open', () =>
      ws.send(
        JSON.stringify({
          type: 'providerSave',
          id: 'p13-allow-save',
          label: 'QA endpoint',
          baseUrl: `${FAKE}/v1`,
          apiKey: KEY,
          model: MODEL,
        })
      )
    );
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'done' && msg.id === 'p13-allow-save') {
        clearTimeout(timer);
        ws.close();
        resolve(msg.provider);
      }
      if (msg.type === 'error' && msg.id === 'p13-allow-save') {
        clearTimeout(timer);
        ws.close();
        reject(new Error(msg.message));
      }
    });
    ws.on('error', reject);
  });
}

function deleteProvider(providerId) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve();
    }, 10000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'providerDelete', id: 'p13-allow-del', providerId })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id === 'p13-allow-del') {
        clearTimeout(timer);
        ws.close();
        resolve();
      }
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

try {
  // Remove stale providers left by earlier runs of this suite so the picker
  // cannot auto-select a dead endpoint and stall the chat phase.
  try {
    const existing = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    for (const p of existing.customProviders ?? []) {
      if (p?.id) await deleteProvider(p.id);
    }
  } catch {
    /* fresh or unreadable config */
  }

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aipane', { timeout: 30000 });
  await page.evaluate(() => window.localStorage.removeItem('spid3r.chat.v1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aipane', { timeout: 30000 });
  await page.waitForSelector('.tree__row', { timeout: 30000 });

  // Point chat at the deterministic endpoint.
  const provider = await saveProvider();
  await page.evaluate(() => window.dispatchEvent(new Event('spid3r:ai-models-changed')));
  const providerId = provider?.id;
  await waitFor(
    'the endpoint to appear in the picker',
    (id) => {
      const sel = document.querySelector('.aipane__model-select');
      if (!sel) return false;
      const opts = Array.from(sel.options);
      return id ? opts.some((o) => o.value === id) : opts.some((o) => o.textContent.includes('QA endpoint'));
    },
    15000,
    providerId
  );
  const value =
    providerId && (await page.locator(`.aipane__model-select option[value="${providerId}"]`).count()) > 0
      ? providerId
      : await page.locator('.aipane__model-select option', { hasText: 'QA endpoint' }).last().getAttribute('value');
  await page.selectOption('.aipane__model-select', value);
  await waitFor('chat ready', () => /ready/.test(document.querySelector('.aipane__phase')?.textContent ?? ''), 60000);

  // ---------------------------------------------------- Allow runs in terminal
  console.log('\n[A] allowing a proposed `spid3r run` command executes it visibly in the terminal');
  await page.locator('.aipane textarea').fill('how do I run this code?');
  await page.locator('.aipane textarea').press('Enter');
  await idle();
  await page.waitForSelector('[data-testid="ai-permission"]', { timeout: 15000 });

  const before = await page.locator('[data-testid="ai-permission"]').first().innerText();
  check('the card offers Allow for the parsed command', /Allow/.test(before) && !/Allowed —/.test(before), before);
  check(
    'nothing has run before Allow is clicked',
    !(await terminalBuffer()).includes('Hello from Spid3r Studio'),
    (await terminalBuffer()).slice(0, 120)
  );

  const allowBtn = page.locator('[data-testid="ai-permission"] .mini--primary').first();
  check('Allow is enabled', !(await allowBtn.isDisabled()));
  await allowBtn.click();

  await waitFor(
    'the card to report the real run',
    () => {
      const card = document.querySelector('[data-testid="ai-permission"]');
      return Boolean(card && /Allowed — command completed\./.test(card.textContent ?? '') && /Hello from Spid3r Studio/.test(card.textContent ?? ''));
    },
    20000
  );

  const cardText = await page.locator('[data-testid="ai-permission"]').first().innerText();
  check('the card shows the real program output', /Hello from Spid3r Studio/.test(cardText), cardText);
  check('the card shows a real exit code', /exit 0/.test(cardText), cardText);

  const tab = await page.locator('.panel__tab--active').innerText();
  check('the panel switched to the Terminal tab', /terminal/i.test(tab), tab);

  const term = await waitFor(
    'the terminal to show the command output',
    () => {
      const host = document.querySelector('.terminal');
      const t = host && host.__xterm;
      if (!t) return false;
      const buf = t.buffer.active;
      let all = '';
      for (let i = 0; i < buf.length; i++) all += (buf.getLine(i)?.translateToString(true) ?? '') + '\n';
      return all.includes('Hello from Spid3r Studio') ? all : false;
    },
    15000
  );
  check('the terminal echoed the command', /\$ spid3r run hello\.matrix/.test(term), term.slice(0, 200));
  check('the terminal shows the real stdout', /Hello from Spid3r Studio/.test(term), term.slice(0, 200));
  check('the terminal shows the exit status', /\[exit 0/.test(term), term.slice(0, 200));
  check('the terminal is visible on screen', await page.locator('.xterm').first().isVisible());
  await page.screenshot({ path: path.join(SHOTS, 'p13-allow-terminal.png') });

  // Output panel keeps the same run lines under the run channel.
  await page.locator('.panel__tab', { hasText: 'Output' }).click();
  const outText = await page.locator('.output').innerText();
  check('the Output panel also has the run output', /Hello from Spid3r Studio/.test(outText), outText.slice(0, 200));
  check('the Output panel has the command line', /spid3r run hello\.matrix/.test(outText), outText.slice(0, 200));

  // ---------------------------------------------------------- Deny runs nothing
  console.log('\n[B] denying a proposed command executes nothing');
  await page.locator('.aipane textarea').fill('and lists.matrix?');
  await page.locator('.aipane textarea').press('Enter');
  await idle();
  await page.waitForSelector('[data-testid="ai-permission"]', { timeout: 15000 });
  const secondCard = page.locator('[data-testid="ai-permission"]').last();
  check('a second permission card is offered', /spid3r run lists\.matrix/.test(await secondCard.innerText()));
  await secondCard.locator('button', { hasText: /^Deny$/ }).click();
  await page.waitForTimeout(1200);
  const deniedText = await secondCard.innerText();
  check('the card says it was denied', /Denied — no changes were made\./.test(deniedText), deniedText);
  check(
    'the denied command never reached the terminal',
    !(await terminalBuffer()).includes('spid3r run lists.matrix'),
    (await terminalBuffer()).slice(-200)
  );

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
  const realConsoleErrors = consoleErrors.filter((t) => !/favicon|Failed to load resource/i.test(t));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.slice(0, 2).join(' | '));
} catch (err) {
  failed += 1;
  results.push(`  FAIL  the suite threw — ${err.message}`);
  await page.screenshot({ path: path.join(SHOTS, 'p13-allow-failure.png') }).catch(() => {});
} finally {
  await browser.close();
  fake.close();
}

console.log(`\n${results.join('\n')}`);
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
