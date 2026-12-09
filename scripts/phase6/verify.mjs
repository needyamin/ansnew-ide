/**
 * Phase 6 verification — AI development assistant (plan §14 Phase 6).
 * Driver: scripts/run-verify.mjs (bridge as child, one shell lifetime).
 *
 * Proves, against the real local models:
 *   1. project index returns the real workspace files (grounding input)
 *   2. generate (Feature B) returns a proposal with a diff and a parse verdict
 *   3. refactor (Feature E) returns a parse-valid proposal for a real region
 *   4. explain (Feature C) streams tokens and finishes with prose
 *   5. diagnose (Feature D) accepts structured diagnostics verbatim and answers
 *   6. browser: Refactor produces a diff card, Apply edits the buffer, Ctrl+Z
 *      takes it back (proves the approval is an undoable edit, not a file write)
 *   7. browser: a Problems row's AI button routes a real diagnostic into the
 *      assistant pane
 */
import { chromium } from 'playwright';
import WebSocket from 'ws';

const OUT = 'shots';
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---------- socket helper ----------
function aiSocket() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`, { origin: `http://${HOST}:${PORT}` });
    const frames = [];
    const waiters = [];
    let tokenCount = 0;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'token') tokenCount++;
      else {
        frames.push(`${msg.type}#${msg.id ?? ''}`);
        if (frames.length > 12) frames.shift();
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          clearTimeout(waiters[i].timer);
          waiters.splice(i, 1)[0].resolve(msg);
        }
      }
    });
    ws.on('open', () =>
      resolve({
        frames,
        tokens: () => tokenCount,
        resetTokens: () => (tokenCount = 0),
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitFor: (pred, timeoutMs, label) =>
          new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error(`timeout waiting for ${label}; last frames: ${frames.join(', ')}`)),
              timeoutMs
            );
            waiters.push({ pred, resolve: res, timer });
          }),
        close: () => ws.close(),
      })
    );
    ws.on('error', reject);
  });
}

const START_TIMEOUT = 120000;
const GEN_TIMEOUT = 180000;
const CODE_TIMEOUT = 180000;

const wsRes = await aiSocket();

// ---------- 1. project index ----------
try {
  wsRes.send({ type: 'project' });
  const p = await wsRes.waitFor((m) => m.type === 'project' || m.type === 'error', 20000, 'project');
  if (p.type === 'error') throw new Error(p.message);
  const paths = p.files.map((f) => f.path);
  const mainOk = paths.includes('main.matrix');
  const demoOk = paths.includes('ai_demo.matrix');
  record(
    'project index lists the real workspace sources',
    mainOk && demoOk,
    `${p.files.length} files: ${paths.join(', ')}`
  );
} catch (err) {
  record('project index lists the real workspace sources', false, err.message);
}

// ---------- 2. generate (Feature B) ----------
const STUB = 'fn triple(n: int) -> int {\n    \n}\n';
let generateOk = false;
try {
  for (let attempt = 1; attempt <= 2 && !generateOk; attempt++) {
    wsRes.send({
      type: 'generate',
      id: `g${attempt}`,
      instruction: 'Return n multiplied by three. Keep the signature.',
      text: STUB,
      path: 'ai_demo.matrix',
      regionStart: 0,
      regionEnd: STUB.length,
      maxTokens: 220,
    });
    const done = await wsRes.waitFor(
      (m) => (m.type === 'done' || m.type === 'error') && m.id === `g${attempt}`,
      GEN_TIMEOUT,
      `generate(g${attempt})`
    );
    if (done.type === 'error') throw new Error(done.message);
    const prop = done.proposal;
    const ok = Boolean(prop && prop.diff && prop.diff.includes('+') && prop.valid && prop.proposed.includes('return'));
    record(
      `generate returns an approvable proposal (attempt ${attempt})`,
      ok,
      prop
        ? `valid=${prop.valid} +${prop.added}/-${prop.removed} ttfb=${done.ttfbMs}ms total=${done.totalMs}ms proposed=${JSON.stringify(prop.proposed.slice(0, 70))}`
        : `no proposal; note=${done.note ?? '-'} text=${JSON.stringify(String(done.text).slice(0, 80))}`
    );
    generateOk = ok;
  }
} catch (err) {
  record('generate returns an approvable proposal', false, err.message);
}

// ---------- 3. refactor (Feature E) ----------
const REGION = 'fn add(a: int, b: int) -> int {\n    let result = a + b;\n    return result;\n}\n';
try {
  wsRes.send({
    type: 'refactor',
    id: 'r1',
    instruction: 'Add a doc comment above the function and return the sum directly.',
    text: REGION,
    path: 'ai_demo.matrix',
    regionStart: 0,
    regionEnd: REGION.length,
    maxTokens: 240,
  });
  const done = await wsRes.waitFor(
    (m) => (m.type === 'done' || m.type === 'error') && m.id === 'r1',
    CODE_TIMEOUT,
    'refactor(r1)'
  );
  if (done.type === 'error') throw new Error(done.message);
  const prop = done.proposal;
  record(
    'refactor returns a parse-valid diff proposal',
    Boolean(prop && prop.valid && prop.diff.includes('@@') && prop.added > 0),
    prop
      ? `valid=${prop.valid} +${prop.added}/-${prop.removed} hunks=${(prop.diff.match(/@@/g) || []).length / 2} total=${done.totalMs}ms`
      : `no proposal; note=${done.note ?? '-'}`
  );
} catch (err) {
  record('refactor returns a parse-valid diff proposal', false, err.message);
}

// ---------- 3b. grounding actually reaches the prompt ----------
try {
  wsRes.send({
    type: 'generate',
    id: 'gproj',
    instruction: 'Return n multiplied by three.',
    text: STUB,
    path: 'ai_demo.matrix',
    regionStart: 0,
    regionEnd: STUB.length,
    project: true,
    maxTokens: 120,
  });
  const done = await wsRes.waitFor(
    (m) => (m.type === 'done' || m.type === 'error') && m.id === 'gproj',
    GEN_TIMEOUT,
    'generate(gproj)'
  );
  if (done.type === 'error') throw new Error(done.message);
  const g = done.grounding ?? {};
  record(
    'project context reaches the prompt when permitted',
    g.primerChars > 0 && g.projectChars > 0,
    `primer=${g.primerChars} chars, project=${g.projectChars} chars`
  );
} catch (err) {
  record('project context reaches the prompt when permitted', false, err.message);
}

// ---------- 4. explain (Feature C) ----------
try {
  wsRes.resetTokens();
  wsRes.send({
    type: 'explain',
    id: 'e1',
    question: 'What does this function do?',
    selection: REGION,
    path: 'ai_demo.matrix',
    maxTokens: 96,
  });
  const done = await wsRes.waitFor(
    (m) => (m.type === 'done' || m.type === 'error') && m.id === 'e1',
    GEN_TIMEOUT,
    'explain(e1)'
  );
  if (done.type === 'error') throw new Error(done.message);
  record(
    'explain streams tokens and returns prose',
    wsRes.tokens() > 0 && String(done.text).trim().length > 20,
    `tokens=${wsRes.tokens()} ttfb=${done.ttfbMs}ms total=${done.totalMs}ms text=${JSON.stringify(String(done.text).slice(0, 90))}`
  );
} catch (err) {
  record('explain streams tokens and returns prose', false, err.message);
}

// ---------- 5. diagnose (Feature D) ----------
try {
  const diag = {
    severity: 'warning',
    code: 'E1391',
    phase: 'semantic',
    message: "unused variable 'unused'",
    line: 3,
    col: 5,
    help: null,
    source: 'check',
  };
  wsRes.send({
    type: 'diagnose',
    id: 'd1',
    diagnostics: [diag],
    path: 'hello.matrix',
    text: 'fn main() {\n    println("hi");\n    let unused = 42;\n    return 0;\n}\n',
    maxTokens: 96,
  });
  const done = await wsRes.waitFor(
    (m) => (m.type === 'done' || m.type === 'error') && m.id === 'd1',
    GEN_TIMEOUT,
    'diagnose(d1)'
  );
  if (done.type === 'error') throw new Error(done.message);
  const text = String(done.text);
  record(
    'diagnose answers from verbatim diagnostics',
    text.trim().length > 20,
    `total=${done.totalMs}ms mentionsUnused=${/unused/i.test(text)} text=${JSON.stringify(text.slice(0, 100))}`
  );
} catch (err) {
  record('diagnose answers from verbatim diagnostics', false, err.message);
}

wsRes.close();

// ---------- 6-7. browser ----------
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://${HOST}:${PORT}` });
const page = await context.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto(`http://${HOST}:${PORT}/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);

/**
 * Reads the whole buffer exactly, through the clipboard.
 * Counting rendered `.view-line` text was wrong: Monaco only renders visible
 * lines, so the number changes when the view scrolls — not when the text does.
 */
const readBuffer = async () => {
  const ed = page.locator('.monaco-editor').first();
  await ed.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Control+C');
  await page.waitForTimeout(150);
  return page.evaluate(() => navigator.clipboard.readText());
};

// open the small demo file and select everything
await page.locator('.tree__row', { hasText: 'ai_demo.matrix' }).first().click();
await page.waitForTimeout(1800);
await page.locator('.panel__tab', { hasText: 'AI CHAT' }).first().click();
await page.waitForTimeout(400);

const editor = page.locator('.monaco-editor').first();
await editor.click();
await page.keyboard.press('Control+A');
await page.waitForTimeout(200);

const before = await readBuffer();
await page.locator('.aipane__input textarea').fill('Add a doc comment above each function.');
await page.locator('.aipane__actions button', { hasText: 'Refactor' }).click();

let diffShown = false;
let badge = '';
try {
  await page.waitForSelector('[data-testid="ai-diff"]', { timeout: CODE_TIMEOUT });
  diffShown = true;
  badge = (await page.locator('.diff__badge').first().innerText()).trim();
} catch {
  /* recorded below */
}
record('Refactor shows a diff card in the pane', diffShown, diffShown ? `badge=${JSON.stringify(badge)}` : 'no diff card');

let applied = false;
let afterApply = before;
if (diffShown) {
  const applyBtn = page.locator('.diff__foot button', { hasText: 'Apply' }).first();
  const disabled = await applyBtn.isDisabled().catch(() => true);
  if (!disabled) {
    await applyBtn.click();
    await page.waitForTimeout(900);
    afterApply = await readBuffer();
    applied = afterApply !== before && afterApply.length > before.length;
  }
  record(
    'Apply edits the buffer',
    applied,
    `chars ${before.length} → ${afterApply.length} (apply ${disabled ? 'disabled' : 'enabled'})`
  );
}

if (applied) {
  await editor.click();
  await page.keyboard.press('Control+Z');
  await page.waitForTimeout(700);
  const undone = await readBuffer();
  record('Ctrl+Z reverts the applied proposal', undone === before, `chars ${afterApply.length} → ${undone.length} (expected ${before.length})`);
} else {
  record('Ctrl+Z reverts the applied proposal', false, 'skipped — nothing was applied');
}

await page.screenshot({ path: `${OUT}/phase6-diff-approval.png` });

// 7. Problems row → assistant
let problemRouted = false;
let problemAnswered = false;
try {
  // hello.matrix has a real unused-variable warning; saving runs the compiler check.
  await page.locator('.tree__row', { hasText: 'hello.matrix' }).first().click();
  await page.waitForTimeout(1200);
  await editor.click();
  await page.keyboard.press('Control+S');
  await page.locator('.panel__tab', { hasText: 'Problems' }).first().click();
  await page.waitForSelector('.problem__ai', { timeout: 20000 });
  await page.locator('.problem__ai').first().click();
  await page.waitForTimeout(600);

  const activeTab = await page.locator('.panel__tab--active').first().innerText();
  problemRouted = /AI CHAT/i.test(activeTab);
  await page.waitForFunction(
    () => {
      const msgs = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
      const last = msgs[msgs.length - 1];
      return Boolean(last && (last.textContent || '').trim().length > 25);
    },
    null,
    { timeout: 180000 }
  );
  problemAnswered = true;
} catch {
  /* recorded below */
}
record('Problems row AI button routes a real diagnostic to the assistant', problemRouted && problemAnswered, `routed=${problemRouted} answered=${problemAnswered}`);

await page.screenshot({ path: `${OUT}/phase6-problems-explain.png` });
console.log('ERRORS:', errs.slice(0, 4).join(' ;; ') || 'none');

const failed = results.filter((r) => !r.ok).length;
console.log(`=== ${results.length - failed}/${results.length} passed ===`);
await browser.close();
process.exit(failed ? 1 : 0);
