/**
 * Phase 12 — custom (BYO) OpenAI-compatible endpoints: BROWSER verification.
 *
 * The backend suite (custom-api.test.mjs) proves the runtime. This proves the
 * thing the user actually touches: the `+ API` button, the providers modal, the
 * chat picker tag, the honesty footnote, and the failure/delete surfaces — all
 * against a real bridge and a real browser.
 *
 * The endpoint is a fake one started in THIS process (plain node:http on
 * 127.0.0.1) so the run has no network dependency and no chance of hitting the
 * user's real provider:
 *   /ok/v1/…    SSE chat completions, 160 ms between deltas (so streaming is
 *               observable), plus /models advertising MODEL
 *   /auth/v1/…  always 401 "Invalid or missing API key."
 *
 * ISOLATION: run through `node scripts/run-verify.mjs scripts/phase12/ui.mjs`
 * with SPID3R_AI_CONFIG pointing at a throwaway file. The driver forwards env
 * to the bridge; without the override this script would rewrite the
 * developer's real server/ai/config.local.json (including their API keys).
 * The script refuses to run if the override is missing, and re-hashes the real
 * config before/after as a second, independent check.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';

const PORT = process.env.PORT ?? '5178';
const ROOT = process.cwd();
const SHOTS = path.join(ROOT, 'shots');
const CONFIG_PATH = process.env.SPID3R_AI_CONFIG;
const REAL_CONFIG = path.join(ROOT, 'server', 'ai', 'config.local.json');

const MODEL = 'qa-fake-model';
const EXPECTED = 'Hello from the QA endpoint';
const KEY = 'sk-qa-0123456789abcdef';

fs.mkdirSync(SHOTS, { recursive: true });

// --------------------------------------------------------------- isolation

const sha = (file) => {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return 'absent';
  }
};
const realBefore = sha(REAL_CONFIG);

if (!CONFIG_PATH) {
  console.error('BLOCKED: SPID3R_AI_CONFIG is not set — refusing to touch the real config.');
  process.exit(2);
}
if (path.resolve(CONFIG_PATH) === path.resolve(REAL_CONFIG)) {
  console.error(`BLOCKED: SPID3R_AI_CONFIG points at the real config (${CONFIG_PATH}).`);
  process.exit(2);
}
fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
if (!fs.existsSync(CONFIG_PATH)) fs.writeFileSync(CONFIG_PATH, '{}');

const readConfig = () => {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
};

// ------------------------------------------------------------- fake server

const seen = [];
const CHUNKS = ['Hello', ' from', ' the', ' QA', ' endpoint'];

const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      /* probe/auth bodies may not be JSON */
    }
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization ?? null, body: parsed });

    if (req.url.startsWith('/auth/')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid or missing API key.', type: 'authentication_error' } }));
      return;
    }
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL }] }));
      return;
    }
    if (!req.url.endsWith('/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    if (!parsed.stream) {
      // The one-token probe: a real, non-streaming completion.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-probe',
          object: 'chat.completion',
          model: parsed.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'p' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let i = 0;
    let closed = false;
    res.on('close', () => {
      closed = true;
    });
    const tick = () => {
      if (closed) return;
      if (i < CHUNKS.length) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: CHUNKS[i] } }] })}\n\n`);
        i += 1;
        setTimeout(tick, 160);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    };
    setTimeout(tick, 120);
  });
});

await new Promise((r) => fake.listen(Number(process.env.QA_FAKE_PORT || 0), '127.0.0.1', r));
const fakePort = fake.address().port;
const FAKE = `http://127.0.0.1:${fakePort}`;

// ----------------------------------------------------------------- results

const results = [];
const pageErrors = [];
const consoleNoise = [];
const unhandled = [];

function record(id, title, ok, assertion, extra = {}) {
  results.push({ id, title, status: ok ? 'PASS' : 'FAIL', assertion, ...extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${id}] ${title}\n        ${assertion}${extra.detail ? `\n        detail: ${extra.detail}` : ''}`);
  return ok;
}

// ----------------------------------------------------------------- browser

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (msg) => {
  const type = msg.type();
  if (type === 'error' || type === 'warning') consoleNoise.push(`${type}: ${msg.text()}`);
});
await page.addInitScript(() => {
  window.__qaUnhandled = [];
  window.addEventListener('unhandledrejection', (e) => {
    window.__qaUnhandled.push(String(e?.reason?.message ?? e?.reason ?? 'unknown rejection'));
  });
});

const shot = async (name, locator) => {
  const file = path.join(SHOTS, name);
  try {
    if (locator) await locator.screenshot({ path: file });
    else await page.screenshot({ path: file });
    return `shots/${name}`;
  } catch (err) {
    console.log(`  (screenshot ${name} failed: ${err.message})`);
    return null;
  }
};

const providersModal = page.locator('[data-testid="providers-setup"]');
const modelModal = page.locator('[data-testid="model-setup"]');
const picker = page.locator('.aipane__model-select');
const textarea = page.locator('.aipane__input textarea');

const openProviders = async () => {
  await page.locator('.aipane__header button').filter({ hasText: '+ API' }).first().click();
  await providersModal.waitFor({ state: 'visible', timeout: 10000 });
};
const closeModal = async (modal) => {
  await modal.locator('.modal__head button').first().click();
  await modal.waitFor({ state: 'detached', timeout: 6000 });
};
const fillProvider = async (name, baseUrl, apiKey, model) => {
  await providersModal.locator('input[aria-label="Endpoint name"]').fill(name);
  await providersModal.locator('input[aria-label="Base URL"]').fill(baseUrl);
  await providersModal.locator('input[aria-label="API key"]').fill(apiKey);
  await providersModal.locator('input[aria-label="Model id"]').fill(model);
};
const rowFor = (label) => providersModal.locator('.model-row').filter({ hasText: label }).first();
/** Rows this suite created. Anything else in the list belongs to someone else. */
const myRows = () => providersModal.locator('.model-row').filter({ hasText: /QA (Fake|Auth)/ });
const myProviders = () => (readConfig().customProviders ?? []).filter((p) => /^QA (Fake|Auth)/.test(p.label));
const optionTexts = () => picker.locator('option').allTextContents();

let fatal = null;
try {
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.aipane', { timeout: 25000 });
  // The real picker replaces the "loading models…" placeholder once the model
  // list arrives; wait for that so option assertions are not racing boot.
  // One option is the normal case now: a single bundled model, plus whatever
  // custom endpoints the user has added.
  await page.waitForFunction(
    () => {
      const el = document.querySelector('select.aipane__model-select');
      return el && !el.disabled && el.options.length >= 1;
    },
    { timeout: 25000 }
  );
  await page.waitForTimeout(500);

  // ------------------------------------------------ 1. discoverability
  try {
    const apiBtn = page.locator('.aipane__header button').filter({ hasText: '+ API' }).first();
    const headerShot = await shot('p12-discover-header.png', page.locator('.aipane'));

    await page.keyboard.press('Control+Shift+P');
    await page.waitForSelector('.palette__input', { timeout: 8000 });
    await page.locator('.palette__input').fill('Custom API');
    await page.waitForTimeout(400);
    const paletteTitles = await page.locator('.palette__title').allTextContents();
    const paletteShot = await shot('p12-discover-palette.png', page.locator('.palette'));
    await page.keyboard.press('Escape');
    await page.waitForSelector('.palette', { state: 'detached', timeout: 5000 });

    await page.keyboard.press('Control+Shift+P');
    await page.waitForSelector('.palette__input', { timeout: 8000 });
    await page.locator('.palette__input').fill('Model Setup');
    await page.waitForTimeout(400);
    await page.locator('.palette__row').filter({ hasText: 'AI: Model Setup' }).first().click();
    await modelModal.waitFor({ state: 'visible', timeout: 10000 });
    const note = (await modelModal.locator('.provider-note').textContent()) ?? '';
    const managerShot = await shot('p12-discover-model-manager.png', modelModal);
    const managerRows = await modelModal.locator('.model-row').count();
    const managerIds = await modelModal.locator('.model-row__title').allTextContents();

    // 7 lives here on purpose: this is the only moment the temp config really
    // has zero custom endpoints.
    const pickerOpts = await optionTexts();
    const locals = pickerOpts.filter((t) => !/custom:/i.test(t) && /·\s*llama/i.test(t));
    record(
      '7',
      'Regression: local path unchanged with an empty custom-provider config',
      locals.length > 0 && managerRows >= 1 && /qwen2\.5-coder-1\.5b-q4km/.test(managerIds.join(' ')),
      `picker lists ${locals.length} local option(s) [${pickerOpts.join(' | ')}]; model manager lists ${managerRows} manifest row(s)`,
      { shot: 'shots/p12-discover-model-manager.png' }
    );
    await closeModal(modelModal);

    record(
      '1',
      'Discoverability: + API button, palette command, model-manager pointer',
      (await apiBtn.count()) === 1 &&
        (await apiBtn.isVisible()) &&
        paletteTitles.some((t) => /AI: Custom API Providers/i.test(t)) &&
        /AI providers/i.test(note) &&
        /OpenAI-compatible/i.test(note),
      `header button "${(await apiBtn.textContent())?.trim()}" visible=${await apiBtn.isVisible()}; palette hit "${paletteTitles.find((t) => /Custom API Providers/i.test(t)) ?? 'NONE'}"; model-manager pointer "${note.replace(/\s+/g, ' ').trim()}"`,
      { shots: [headerShot, paletteShot, managerShot].filter(Boolean).join(', ') }
    );
  } catch (err) {
    record('1', 'Discoverability', false, `threw: ${err.message}`);
  }

  // --------------------------------------------------- 2. add flow
  let okId = null;
  try {
    await openProviders();
    const emptyShot = await shot('p12-add-modal-empty.png', providersModal);

    // Deliberately paste the FULL endpoint URL — the #1 friction point.
    await fillProvider('QA Fake API', `${FAKE}/ok/v1/chat/completions`, KEY, MODEL);

    await providersModal.locator('.provider-form__actions button').filter({ hasText: /^Test$/ }).click();
    await providersModal.locator('.provider-form__verdict').waitFor({ state: 'visible', timeout: 25000 });
    const verdictClass = (await providersModal.locator('.provider-form__verdict').getAttribute('class')) ?? '';
    const verdictText = ((await providersModal.locator('.provider-form__verdict').textContent()) ?? '').trim();
    const testShot = await shot('p12-add-test-ok.png', providersModal);

    await providersModal.locator('.provider-form__actions button').filter({ hasText: /^Save$/ }).click();
    await rowFor('QA Fake API').waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForTimeout(1200);
    const rowMeta = ((await rowFor('QA Fake API').locator('.model-row__meta').textContent()) ?? '').replace(/\s+/g, ' ').trim();
    const savedShot = await shot('p12-add-saved-row.png', providersModal);

    const cfg = readConfig();
    const stored = (cfg.customProviders ?? []).find((p) => p.label === 'QA Fake API') ?? null;
    okId = stored?.id ?? null;

    await closeModal(providersModal);
    // The picker refreshes on the 'spid3r:ai-models-changed' event; give the
    // status round trip a moment, then read the options.
    await page.waitForTimeout(1500);
    const opts = await optionTexts();
    const remoteOpt = opts.find((t) => /QA Fake API/.test(t)) ?? '';
    const paneShot = await shot('p12-picker-remote-host.png', page.locator('.aipane'));
    const selected = await picker.inputValue();

    record(
      '2',
      'Add flow: Test verdict, Save, normalized URL, picker tagged with the host',
      /provider-form__verdict--ok/.test(verdictClass) &&
        /Connected in \d+ ms/.test(verdictText) &&
        /127\.0\.0\.1:\d+ · qa-fake-model/.test(rowMeta) &&
        stored?.baseUrl === `${FAKE}/ok/v1` &&
        /QA Fake API · 127\.0\.0\.1:\d+/.test(remoteOpt) &&
        !/·\s*api\b/.test(remoteOpt) &&
        selected === okId,
      `Test verdict "${verdictText}"; row meta "${rowMeta}"; stored baseUrl "${stored?.baseUrl ?? 'MISSING'}" (pasted ${FAKE}/ok/v1/chat/completions); picker option "${remoteOpt}"; selected value ${selected}`,
      { shots: [emptyShot, testShot, savedShot, paneShot].filter(Boolean).join(', ') }
    );
  } catch (err) {
    record('2', 'Add flow', false, `threw: ${err.message}`);
  }

  // ------------------------------------------------------ 4. honesty
  try {
    const footnote = ((await page.locator('.aipane__footnote').textContent()) ?? '').replace(/\s+/g, ' ').trim();
    const footnoteShot = await shot('p12-footnote-remote.png', page.locator('.aipane__composer'));
    const emptyState = ((await page.locator('.aipane__list .empty').first().textContent().catch(() => '')) ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    record(
      '4',
      'Honesty: composer footnote names the host and admits messages leave the machine',
      /127\.0\.0\.1:\d+/.test(footnote) && /leave this machine/i.test(footnote) && !/^Runs locally/i.test(footnote),
      `footnote "${footnote}"; empty-state line still says "${emptyState}"`,
      { shot: footnoteShot }
    );
  } catch (err) {
    record('4', 'Honesty', false, `threw: ${err.message}`);
  }

  // ------------------------------------------------ 3. chat round-trip
  try {
    await textarea.fill('Say hello from the endpoint.');
    await textarea.press('Enter');

    const snapshots = [];
    let finalText = '';
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      const texts = await page.locator('.aipane__msg--assistant .aipane__msg-text').allTextContents();
      const last = (texts.at(-1) ?? '').replace(/\s+/g, ' ').trim();
      if (last && snapshots[snapshots.length - 1] !== last) snapshots.push(last);
      if (last === EXPECTED) {
        finalText = last;
        break;
      }
      await page.waitForTimeout(50);
    }
    await page.waitForTimeout(400);
    const chatShot = await shot('p12-chat-roundtrip.png', page.locator('.aipane'));
    const statusbar = ((await page.locator('.statusbar').textContent()) ?? '').replace(/\s+/g, ' ');
    const phase = ((await page.locator('.aipane__phase').textContent()) ?? '').trim();
    const streamed = snapshots.some((s) => s !== finalText && finalText.startsWith(s) && s.length > 0);
    const chatReq = [...seen].reverse().find((r) => r.body?.stream === true);

    record(
      '3',
      'Chat round-trip: tokens stream in, reply complete, no raw custom: id',
      finalText === EXPECTED &&
        streamed &&
        !/custom:/.test(statusbar) &&
        !/custom:/.test(phase) &&
        chatReq?.url === '/ok/v1/chat/completions' &&
        chatReq?.body?.model === MODEL,
      `final reply "${finalText}"; ${snapshots.length} distinct frames, first partial "${snapshots[0] ?? ''}" (streamed=${streamed}); statusbar "${statusbar.trim().slice(-60)}"; phase "${phase}"; request ${chatReq?.url} model=${chatReq?.body?.model}`,
      { shot: chatShot }
    );
  } catch (err) {
    record('3', 'Chat round-trip', false, `threw: ${err.message}`);
  }

  // --------------------------------------------- 5. failure surface
  let authId = null;
  try {
    await openProviders();
    await fillProvider('QA Auth Fail', `${FAKE}/auth/v1/chat/completions`, 'wrong-key-1234', MODEL);
    await providersModal.locator('.provider-form__actions button').filter({ hasText: /^Save$/ }).click();
    await rowFor('QA Auth Fail').waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForTimeout(800);
    authId = (readConfig().customProviders ?? []).find((p) => p.label === 'QA Auth Fail')?.id ?? null;
    await closeModal(providersModal);
    await page.waitForTimeout(1200);

    // Let the "saved." toast expire (4.6 s) so the first toast seen after the
    // switch is caused by the switch.
    for (let i = 0; i < 20 && (await page.locator('.toast').count()) > 0; i += 1) await page.waitForTimeout(500);

    // Select it from the picker, like a user would.
    const t0 = Date.now();
    await picker.selectOption(authId);
    await page.waitForTimeout(1500);
    const pickerStuckDisabled = await picker.isDisabled();
    const pickerValueAfter = await picker.inputValue();

    // Wait for the FIRST toast after the switch, up to 2 minutes: the silence
    // watchdog is 90 s, so "no message at all" and "a message at 90 s" are both
    // distinguishable from "a message immediately".
    let firstToast = null;
    const toastDeadline = Date.now() + 120000;
    while (Date.now() < toastDeadline) {
      const texts = await page
        .locator('.toast')
        .evaluateAll((els) => els.map((e) => ({ cls: String(e.className), text: String(e.textContent ?? '') })))
        .catch(() => []);
      if (texts.length) {
        firstToast = { atMs: Date.now() - t0, ...texts[0], text: texts.map((t) => t.text).join(' | ').replace(/\s+/g, ' ').trim() };
        break;
      }
      await page.waitForTimeout(500);
    }
    const toastText = firstToast ? `${firstToast.text} [${firstToast.cls}]` : '(no toast within 120 s)';
    const failShot = await shot('p12-auth-fail-toast.png');
    await page.waitForTimeout(2500);
    const rolledBack = await picker.inputValue();
    const phaseAfter = ((await page.locator('.aipane__phase').textContent()) ?? '').trim();

    record(
      '5',
      'Failure surface: 401 names the API key, not "HTTP 401" alone',
      Boolean(firstToast) && /API key/i.test(firstToast.text) && firstToast.atMs < 20000,
      `first message shown to the user after the failed switch: ${firstToast ? `${firstToast.atMs} ms` : 'none within 120 s'} → "${toastText}"; picker disabled 1.5 s after the switch=${pickerStuckDisabled}; picker value ${pickerValueAfter} (server-side rollback target ${okId}); picker after settle=${rolledBack}; header phase "${phaseAfter}"`,
      { shot: failShot }
    );

    // Delete it again from the modal.
    await openProviders();
    await rowFor('QA Auth Fail').locator('button', { hasText: /^Delete$/ }).click();
    await rowFor('QA Auth Fail').locator('button', { hasText: /confirm delete/i }).click();
    await page.waitForTimeout(1200);
    const remaining = await myRows().count();
    const stillListed = myProviders().some((p) => p.id === authId);
    await closeModal(providersModal);
    record(
      '5b',
      'Failure surface: the bad endpoint is removed again',
      !stillListed && remaining === 1,
      `config still lists it=${stillListed}; provider rows left=${remaining}`,
      {}
    );
  } catch (err) {
    record('5', 'Failure surface', false, `threw: ${err.message}`);
  }

  // ------------------------------------------------ 6. delete in use
  try {
    const beforeDelete = await picker.inputValue();
    await openProviders();
    await rowFor('QA Fake API').locator('button', { hasText: /^Delete$/ }).click();
    await rowFor('QA Fake API').locator('button', { hasText: /confirm delete/i }).click();
    await page.waitForTimeout(1500);
    const rowsLeft = await myRows().count();
    await closeModal(providersModal);

    // Watch the phase for a while: "starting…" forever is the wedge.
    const phases = [];
    for (let i = 0; i < 24; i += 1) {
      phases.push(((await page.locator('.aipane__phase').textContent().catch(() => '')) ?? '').trim());
      await page.waitForTimeout(250);
    }
    const settled = phases[phases.length - 1];
    const opts = await optionTexts();
    const anyCustom = opts.some((t) => /QA Fake API/.test(t)) || opts.some((t) => /QA Auth Fail/.test(t));
    const recoverShot = await shot('p12-delete-recovered.png', page.locator('.aipane'));
    const stillEnabled = await textarea.isEnabled();
    const cfgLeft = myProviders().length;

    record(
      '6',
      'Delete: removing the in-use endpoint stops it cleanly, no wedge',
      beforeDelete === okId &&
        rowsLeft === 0 &&
        cfgLeft === 0 &&
        !/starting/i.test(settled) &&
        !anyCustom &&
        stillEnabled,
      `deleted the in-use ${beforeDelete}; my rows left=${rowsLeft}; my config providers=${cfgLeft}; phase over 6 s: ${[...new Set(phases)].join(' → ')} (final "${settled}"); picker still lists a custom entry=${anyCustom}; textarea enabled=${stillEnabled}`,
      { shot: recoverShot }
    );
  } catch (err) {
    record('6', 'Delete', false, `threw: ${err.message}`);
  }
} catch (err) {
  fatal = err;
}

// -------------------------------------------------------- 8. console hygiene

const unhandledInPage = await page.evaluate(() => window.__qaUnhandled ?? []).catch(() => []);
unhandled.push(...unhandledInPage);
const keyWarnings = consoleNoise.filter((m) => /unique "key"|Each child in a list|React key/i.test(m));
record(
  '8',
  'Console hygiene: no pageerror, no key warnings, no unhandled rejections',
  pageErrors.length === 0 && keyWarnings.length === 0 && unhandled.length === 0,
  `pageerrors=${pageErrors.length} [${pageErrors.slice(0, 3).join(' | ')}]; key warnings=${keyWarnings.length}; unhandled rejections=${unhandled.length} [${unhandled.slice(0, 3).join(' | ')}]; other console error/warning lines=${consoleNoise.length - keyWarnings.length}`,
  {}
);

// ---------------------------------------------------------------- teardown

const realAfter = sha(REAL_CONFIG);
const isolationHeld = realBefore === realAfter;

console.log('\n--- environment ---');
console.log(`fake endpoint mode: SSE (160 ms/delta) + non-streaming probe, MODEL=${MODEL}, port ${fakePort}`);
console.log(`config override: ${CONFIG_PATH}`);
console.log(`real config sha256 before=${realBefore.slice(0, 12)} after=${realAfter.slice(0, 12)} → unchanged=${isolationHeld}`);
console.log(`customProviders in temp config: ${JSON.stringify(readConfig().customProviders ?? [])}`);
const foreign = (readConfig().customProviders ?? []).filter((p) => !/^QA (Fake|Auth)/.test(p.label));
if (foreign.length) console.log(`WARNING: ${foreign.length} provider(s) not created by this suite appeared mid-run: ${JSON.stringify(foreign.map((p) => p.label))}`);
if (consoleNoise.length) console.log(`console error/warning lines:\n  ${consoleNoise.join('\n  ')}`);
if (fatal) console.log(`FATAL: ${fatal.message}\n${fatal.stack ?? ''}`);

const failed = results.filter((r) => r.status === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) for (const f of failed) console.log(`  FAIL [${f.id}] ${f.title} — ${f.assertion}`);

await browser.close();
fake.close();
process.exit(failed.length || fatal || !isolationHeld ? 1 : 0);
