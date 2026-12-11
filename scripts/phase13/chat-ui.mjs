/**
 * Phase 13 — the chat surface, driven in a real browser.
 *
 * Two halves, because they need different things to be trustworthy:
 *
 *   A. the engine, for real. The pane's Start/Retry button must report the
 *      outcome of a real llama-server start (that path used to send a frame
 *      nobody could answer). Asserted against the bundled weights.
 *
 *   B. the editing flow, deterministically. Apply → diff → compiler gate →
 *      Undo/Redo/Revert, Regenerate, Edit prompt, transcript persistence. A
 *      1.5 B model asked for a function will invent `function`/`def`/`end`
 *      sooner or later, and a flow test that goes red because the model wrote
 *      Python is not testing the flow. So this half runs against a fake
 *      OpenAI-compatible endpoint (the same technique as phase12) whose reply
 *      is fixed, while the compiler gate underneath is the real `spid3r check`.
 *
 * Run (the config override is mandatory — the suite writes a provider into it):
 *   SPID3R_AI_CONFIG=.tmp/p13-config.json node scripts/run-verify.mjs scripts/phase13/chat-ui.mjs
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

// ------------------------------------------------------------- fake endpoint

/** What the assistant "writes". Must compile: the real compiler gates the card. */
const REPLY = 'Here it is.\n\n```matrix\nfn twice(n: int) -> int {\n    return n * 2;\n}\n```\n';
const MODEL = 'qa-chat-model';
const KEY = 'sk-qa-p13';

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
      /* tolerate a non-JSON body rather than failing the suite */
    }
    if (!parsed.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'qa-probe',
          object: 'chat.completion',
          model: parsed.model ?? MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: 'p' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    // Split the reply into a few deltas so streaming is observable.
    const parts = REPLY.match(/[\s\S]{1,24}/g) ?? [REPLY];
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
        setTimeout(tick, 40);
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
    setTimeout(tick, 30);
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const FAKE = `http://127.0.0.1:${fake.address().port}`;

// ------------------------------------------------------------- harness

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

/**
 * Polls a predicate from Node, not with page.waitForFunction.
 *
 * Measured in this environment: `waitForFunction` never resolved for a
 * predicate that `page.evaluate` returned true for half a second later, so the
 * suite's own wait is the only reliable clock here.
 */
async function waitFor(label, fn, ms = 30000, arg = undefined) {
  const deadline = Date.now() + ms;
  let last = undefined;
  while (Date.now() < deadline) {
    last = await page.evaluate(fn, arg).catch(() => undefined);
    if (last) return true;
    await page.waitForTimeout(150);
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

/**
 * The visible editor text. Monaco renders runs of whitespace as `&nbsp;`, so its
 * textContent holds U+00A0 where the source has a space — normalised here so an
 * assertion about a line with a space in it is honest rather than tolerant.
 */
const bufferText = () =>
  page.evaluate(() => (document.querySelector('.view-lines')?.textContent ?? '').replace(/\u00a0/g, ' '));

/** Waits for the visible buffer to contain (`needle`) or lose (`!needle`) text. */
const bufferHas = (needle) => {
  const want = !needle.startsWith('!');
  const text = needle.replace(/^!/, '');
  return waitFor(
    `the buffer to ${want ? 'gain' : 'lose'} "${text}"`,
    ({ text: t, want: w }) =>
      (document.querySelector('.view-lines')?.textContent ?? '').replace(/\u00a0/g, ' ').includes(t) === w,
    30000,
    { text, want }
  );
};

const assistantCount = () => page.locator('.aipane__msg--assistant').count();
const phaseText = () => page.locator('.aipane__phase').first().innerText();
const idle = () => waitFor('the reply to finish', () => !document.querySelector('.aipane__send--stop'), 120000);

async function waitPhase(predicate, ms = 120000) {
  const deadline = Date.now() + ms;
  let last = '';
  while (Date.now() < deadline) {
    last = await phaseText().catch(() => '');
    if (predicate(last)) return last;
    await page.waitForTimeout(250);
  }
  throw new Error(`phase never matched; last was "${last}"`);
}

/** Registers the fake endpoint as a chat model through the bridge's own API. */
function saveProvider() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
    const timer = setTimeout(() => reject(new Error('providerSave timed out')), 20000);
    ws.on('open', () =>
      ws.send(
        JSON.stringify({
          type: 'providerSave',
          id: 'p13-save',
          label: 'QA endpoint',
          baseUrl: `${FAKE}/v1`,
          apiKey: KEY,
          model: MODEL,
        })
      )
    );
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'done' && msg.id === 'p13-save') {
        clearTimeout(timer);
        ws.close();
        resolve(msg.provider);
      }
      if (msg.type === 'error' && msg.id === 'p13-save') {
        clearTimeout(timer);
        ws.close();
        reject(new Error(msg.message));
      }
    });
    ws.on('error', reject);
  });
}

try {
  // ---------------------------------------------------------------- boot
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aipane', { timeout: 30000 });
  await page.evaluate(() => window.localStorage.removeItem('spid3r.chat.v1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aipane', { timeout: 30000 });
  await page.waitForSelector('.tree__row', { timeout: 30000 });

  // ------------------------------------------------- A. start the real engine
  console.log('\n[A] the engine can be started from the pane, and the outcome is reported');
  {
    const phase = await phaseText();
    check('the engine starts out not resident', !/ready/.test(phase), phase);
    const startBtn = page.locator('.aipane__header button', { hasText: /^(Start AI|Retry)$/ });
    check('the pane offers a way to start it', (await startBtn.count()) > 0);
    await startBtn.first().click();
    await waitPhase((t) => /ready/.test(t));
    check('the pane reaches ready', /ready/.test(await phaseText()), await phaseText());
    check('no failure banner is shown', (await page.locator('[data-testid="ai-engine-error"]').count()) === 0);
    check('the load time is reported', (await page.locator('.aipane__startup').count()) > 0);
    await page.screenshot({ path: path.join(SHOTS, 'p13-chat-ready.png') });
  }

  // --------------------------------------------- B. deterministic chat engine
  console.log('\n[B] switching chat to a custom endpoint');
  {
    await saveProvider();
    await page.evaluate(() => window.dispatchEvent(new Event('spid3r:ai-models-changed')));
    await waitFor('the endpoint to appear in the picker', () => {
      const sel = document.querySelector('.aipane__model-select');
      return Boolean(sel && Array.from(sel.options).some((o) => o.textContent.includes('QA endpoint')));
    });
    const value = await page
      .locator('.aipane__model-select option', { hasText: 'QA endpoint' })
      .first()
      .getAttribute('value');
    check('the picker lists the endpoint', Boolean(value), String(value));
    await page.selectOption('.aipane__model-select', value);
    await waitPhase((t) => /ready/.test(t), 60000);
    check('the switch reached ready', /ready/.test(await phaseText()), await phaseText());
  }

  // ------------------------------------------------- open the file to edit
  await page.locator('.tree__row', { hasText: 'hello.matrix' }).first().click();
  await bufferHas('Hello from Spid3r');
  const originalText = await bufferText();
  check('the file is open in the editor', originalText.includes('Hello from Spid3r'), originalText.slice(0, 60));

  // ------------------------------------------------- ask, diff, apply
  console.log('\n[C] a reply becomes a diff, and the diff lands in the buffer');
  await page.locator('.aipane textarea').fill('Add a function named twice that returns n * 2.');
  await page.locator('.aipane textarea').press('Enter');
  await idle();
  check('the reply produced an assistant turn', (await assistantCount()) === 1);

  const applyAsDiff = page.locator('.aipane__msg-actions button', { hasText: 'Apply as diff' });
  await applyAsDiff.first().waitFor({ timeout: 30000 });
  await applyAsDiff.first().click();
  await page.locator('[data-testid="ai-diff"]').first().waitFor({ timeout: 30000 });
  check('the reply was turned into a diff card', (await page.locator('[data-testid="ai-diff"]').count()) === 1);
  await page.screenshot({ path: path.join(SHOTS, 'p13-chat-diff.png') });

  // The card has to be readable in both themes — every colour it uses is a
  // token, so a theme that has not defined one shows up as invisible text here.
  {
    const contrast = await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      const card = document.querySelector('[data-testid="ai-diff"]');
      const note = card?.querySelector('.diff__note');
      const btn = card?.querySelector('.mini--primary');
      const read = (el) => {
        if (!el) return null;
        const cs = getComputedStyle(el);
        return { color: cs.color, background: cs.backgroundColor, opacity: cs.opacity, visibility: cs.visibility };
      };
      return { note: read(note), button: read(btn) };
    });
    await page.screenshot({ path: path.join(SHOTS, 'p13-chat-diff-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    check('the diff card is visible in the light theme', contrast.note?.visibility === 'visible' && contrast.note?.opacity === '1', JSON.stringify(contrast.note));
    check('the light theme gives the card real colours', Boolean(contrast.note?.color) && contrast.note.color !== contrast.note.background, JSON.stringify(contrast.note));
  }

  const applyBtn = page.locator('[data-testid="ai-diff"] .diff__foot button', { hasText: 'Apply' });
  check('the compiler accepted the change (Apply is enabled)', !(await applyBtn.first().isDisabled()));
  await applyBtn.first().click();
  await page.locator('[data-testid="ai-diff"] .diff__note--ok').first().waitFor({ timeout: 20000 });
  await bufferHas('twice');
  check('the buffer now contains the generated function', (await bufferText()).includes('twice'));

  // ------------------------------------------------- undo / redo / revert
  console.log('\n[D] the applied change can be taken back from the card');
  {
    const undo = page.locator('[data-testid="ai-diff"] .diff__foot button', { hasText: 'Undo' });
    check('the applied card offers Undo', (await undo.count()) === 1);
    await undo.first().click();
    await bufferHas('!twice');
    check('Undo restored the buffer', !(await bufferText()).includes('twice'), (await bufferText()).slice(0, 120));
    check(
      'the card says it was undone',
      /Undone/.test(await page.locator('[data-testid="ai-diff"] .diff__foot').first().innerText())
    );

    const redo = page.locator('[data-testid="ai-diff"] .diff__foot button', { hasText: 'Redo' });
    check('the undone card offers Redo', (await redo.count()) === 1);
    await redo.first().click();
    await bufferHas('twice');
    check('Redo re-applied the change', (await bufferText()).includes('twice'));

    const revert = page.locator('[data-testid="ai-diff"] .diff__foot button', { hasText: 'Revert' });
    check('the card offers Revert', (await revert.count()) === 1);
    await revert.first().click();
    await bufferHas('!twice');
    check('Revert put the file back to its pre-assistant state', !(await bufferText()).includes('twice'));
    await page.screenshot({ path: path.join(SHOTS, 'p13-chat-undone.png') });
  }

  // ------------------------------------------------- regenerate
  console.log('\n[E] the turn can be asked again');
  {
    const before = await assistantCount();
    const regen = page.locator('.aipane__msg-actions button', { hasText: 'Regenerate' });
    check('the reply offers Regenerate', (await regen.count()) > 0);
    await regen.last().click();
    await page.waitForSelector('.aipane__send--stop', { timeout: 20000 });
    await idle();
    const after = await assistantCount();
    check('the answer was replaced, not appended', after === before, `${before} → ${after}`);
  }

  // ------------------------------------------------- edit prompt
  console.log('\n[F] an earlier question can be edited in place');
  {
    const edit = page.locator('.aipane__msg-actions--user button', { hasText: 'Edit' });
    check('the user turn offers Edit', (await edit.count()) > 0);
    await edit.last().click();
    await page.locator('[data-testid="ai-editing-banner"]').waitFor({ timeout: 10000 });
    const draft = await page.locator('.aipane textarea').inputValue();
    check('the question is back in the composer', draft.includes('twice'), draft.slice(0, 60));
    check(
      'the pane says sending will replace the turn',
      /replace/.test(await page.locator('[data-testid="ai-editing-banner"]').innerText())
    );
    await page.locator('[data-testid="ai-editing-banner"] button', { hasText: 'Cancel' }).click();
    check('cancel leaves edit mode', (await page.locator('[data-testid="ai-editing-banner"]').count()) === 0);
    check('cancel clears the composer', (await page.locator('.aipane textarea').inputValue()) === '');
  }

  // ------------------------------------------------- history survives reload
  console.log('\n[G] the transcript survives a reload');
  {
    const before = await assistantCount();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.aipane__msg--assistant', { timeout: 30000 });
    const after = await assistantCount();
    check('the turns were restored', after === before, `${before} → ${after}`);
    const restored = await page.locator('.aipane__msg--assistant').last().innerText();
    check('the restored turn still has its content', restored.length > 0);

    await page.locator('.aipane__header button[title^="New chat"]').click();
    check('New chat empties the pane', (await assistantCount()) === 0);
    const stored = await page.evaluate(() => window.localStorage.getItem('spid3r.chat.v1'));
    check(
      'New chat clears the stored transcript',
      !stored || !JSON.parse(stored).messages?.length,
      String(stored).slice(0, 80)
    );
  }

  // ------------------------------------------------- no crashes
  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
  const realConsoleErrors = consoleErrors.filter((t) => !/favicon|Failed to load resource/i.test(t));
  check('no console errors', realConsoleErrors.length === 0, realConsoleErrors.slice(0, 2).join(' | '));
} catch (err) {
  failed += 1;
  results.push(`  FAIL  the suite threw — ${err.message}`);
  await page.screenshot({ path: path.join(SHOTS, 'p13-chat-failure.png') }).catch(() => {});
} finally {
  await browser.close();
  fake.close();
}

console.log(`\n${results.join('\n')}`);
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
