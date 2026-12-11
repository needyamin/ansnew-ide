/**
 * Scenario 10 — `@file` context, the context meter, and timestamps.
 *
 * Three pieces of the VS Code chat anatomy this pane was missing:
 *
 *   `@`      attaches a workspace file to the next question. The contents are
 *            read at SEND time, bounded twice, and every cut is marked, so the
 *            model is never handed half a file that looks whole.
 *   meter    an estimate of the conversation against the model's window. It
 *            must say `≈` — a precise-looking number that is 30 % off is worse
 *            than an honest approximation.
 *   clock    when each turn was sent, quiet enough not to compete with the role
 *            row, and still there after a reload.
 *
 * The attachment assertions go all the way to the endpoint: what matters is not
 * that a chip appeared, but that the file's bytes reached the model.
 */
import {
  assistantCount,
  check,
  launch,
  lastAssistantText,
  makeFake,
  openApp,
  poll,
  refreshModels,
  report,
  saveProvider,
  screenshot,
  section,
  selectChatModel,
  sendAndWait,
  userCount,
  waitIdle,
  deleteWorkspaceFile,
  writeWorkspaceFile,
} from '../lib/common.mjs';

const ALPHA = 'ctx-alpha.matrix';
const BETA = 'ctx-beta.matrix';
const ALPHA_BODY = 'fn alpha() -> int {\n    // ALPHA-MARKER\n    return 1;\n}\n';
const BETA_BODY = 'fn beta() -> int {\n    // BETA-MARKER\n    return 2;\n}\n';

const { browser, page, pageErrors } = await launch();
const fake = await makeFake({ plan: ({ index }) => ({ reply: `ANSWER-${index}` }) });

const composer = () => page.locator('.aipane__input textarea');
const picker = () => page.locator('[data-testid="ai-at-picker"]');
const chips = () => page.locator('[data-testid="ai-chips"] .aipane__chip-label');
const meter = () => page.locator('[data-testid="ai-token-meter"]');
const lastBody = () => fake.state.bodies[fake.state.bodies.length - 1] ?? {};
const bodyText = (body) => JSON.stringify(body.messages ?? []) + String(body.message ?? '');

try {
  await writeWorkspaceFile(ALPHA, ALPHA_BODY);
  await writeWorkspaceFile(BETA, BETA_BODY);
  await openApp(page);
  await saveProvider({ label: 'e2e ctx', baseUrl: fake.baseUrl, model: 'e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'e2e ctx');

  section('[1] typing @ offers workspace files');
  await composer().fill('@');
  await poll(page, () => document.querySelectorAll('[data-testid="ai-at-picker"] [role="option"]').length > 0, 20000, 'the file picker');
  const all = await page.$$eval('[data-testid="ai-at-picker"] [role="option"]', (els) => els.map((e) => e.textContent ?? ''));
  check('the picker lists workspace files', all.length > 0, JSON.stringify(all).slice(0, 160));
  check('the picker offers the fixture', all.some((t) => t.includes(ALPHA)), JSON.stringify(all).slice(0, 160));

  section('[2] typing narrows the list');
  await composer().fill('@ctx-b');
  await poll(
    page,
    () => {
      const items = [...document.querySelectorAll('[data-testid="ai-at-picker"] [role="option"]')];
      return items.length > 0 && items.every((e) => (e.textContent ?? '').includes('ctx-b'));
    },
    15000,
    'the filtered picker'
  );
  const filtered = await page.$$eval('[data-testid="ai-at-picker"] [role="option"]', (els) => els.map((e) => e.textContent ?? ''));
  check('the list is narrowed to the query', filtered.length >= 1 && filtered.every((t) => t.includes('ctx-b')), JSON.stringify(filtered));
  await screenshot(page, 'context-picker');

  section('[3] Enter attaches instead of sending');
  const before = await userCount(page);
  await composer().press('Enter');
  await poll(page, () => document.querySelectorAll('[data-testid="ai-chips"] .aipane__chip').length === 1, 10000, 'the attachment chip');
  const chipText = await chips().first().innerText();
  check('a chip records the attachment', chipText.includes(BETA), chipText);
  check('the @query was removed from the composer', (await composer().inputValue()) === '', JSON.stringify(await composer().inputValue()));
  check('nothing was sent', (await userCount(page)) === before && (await assistantCount(page)) === 0);
  check('the picker closed', (await picker().count()) === 0);
  await screenshot(page, 'context-chips');

  section('[4] the attached bytes reach the model');
  await composer().fill('What does beta return?');
  await composer().press('Enter');
  await waitIdle(page, 60000);
  await lastAssistantText(page);
  const sent = bodyText(lastBody());
  check('the request carries the attachment block', sent.includes(`--- ${BETA} ---`), sent.slice(0, 200));
  check('the request carries the file contents', sent.includes('BETA-MARKER'), 'marker missing from the request');
  check('the un-attached fixture was not sent', !sent.includes('ALPHA-MARKER'));
  check('the user turn records the attachment', (await page.locator('[data-testid="ai-msg-attached"] .aipane__chip-label').count()) === 1);
  check('the composer chips clear after sending', (await page.locator('[data-testid="ai-chips"] .aipane__chip').count()) === 0);

  section('[5] a chip can be removed before sending');
  await composer().fill('@ctx-a');
  await poll(page, () => document.querySelectorAll('[data-testid="ai-at-picker"] [role="option"]').length > 0, 15000, 'the picker again');
  await composer().press('Enter');
  await poll(page, () => document.querySelectorAll('[data-testid="ai-chips"] .aipane__chip').length === 1, 10000, 'the chip');
  await page.locator('[data-testid="ai-chips"] .aipane__chip-x').first().click();
  check('the chip is gone', (await page.locator('[data-testid="ai-chips"] .aipane__chip').count()) === 0);
  await composer().fill('');
  section('[6] the context meter is an honest estimate');
  const meterText = await meter().innerText();
  check('the meter is shown', (await meter().count()) === 1);
  check('the meter is marked as an approximation', meterText.includes('≈'), meterText);
  const meterBefore = Number((meterText.match(/(\d+(?:\.\d+)?)/) ?? [])[1] ?? 0);
  check('the meter reports a number', Number.isFinite(meterBefore) && meterBefore > 0, meterText);

  await sendAndWait(page, 'And what does alpha return?', 60000);
  const meterAfter = Number(((await meter().innerText()).match(/(\d+(?:\.\d+)?)/) ?? [])[1] ?? 0);
  check('the meter grows as the conversation does', meterAfter >= meterBefore, `${meterBefore} -> ${meterAfter}`);

  section('[7] every turn carries a clock');
  const times = await page.$$eval('.aipane__msg-time', (els) => els.map((e) => e.textContent ?? ''));
  check('both turns have a timestamp', times.length >= 4, `count=${times.length}`);
  check('the timestamp is a clock time', times.every((t) => /\d{1,2}:\d{2}/.test(t)), JSON.stringify(times.slice(0, 4)));

  section('[8] Regenerate replays the attachment, not just the question');
  // The FIRST turn is the attached one; the later turn has no attachments, so
  // regenerating it would prove nothing either way.
  const regen = page.locator('.aipane__msg-actions button', { hasText: 'Regenerate' });
  await regen.first().click();
  await waitIdle(page, 60000);
  const replayed = bodyText(lastBody());
  check('the regenerated request still carries the attached file', replayed.includes('BETA-MARKER'), 'the attachment was dropped on replay');

  section('[9] the new chrome is readable in both themes');
  // A token that the light theme does not define shows up as invisible text —
  // the exact failure this repo has hit before with diff cards.
  const contrast = await page.evaluate(() => {
    const root = document.documentElement;
    const before = root.getAttribute('data-theme');
    root.setAttribute('data-theme', 'light');
    const read = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { color: cs.color, background: cs.backgroundColor, opacity: cs.opacity, visibility: cs.visibility };
    };
    const out = {
      chip: read('.aipane__chips--sent .aipane__chip'),
      meter: read('[data-testid="ai-token-meter"]'),
      time: read('.aipane__msg-time'),
    };
    if (before) root.setAttribute('data-theme', before);
    else root.removeAttribute('data-theme');
    return out;
  });
  for (const [name, style] of Object.entries(contrast)) {
    check(`the ${name} is visible in the light theme`, Boolean(style) && style.visibility === 'visible' && style.opacity === '1', JSON.stringify(style));
    check(`the ${name} has a real colour in the light theme`, Boolean(style?.color) && style.color !== style.background, JSON.stringify(style));
  }
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await screenshot(page, 'context-light');
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} catch (err) {
  check(`the suite ran to completion (${err.message})`, false);
} finally {
  await deleteWorkspaceFile(ALPHA).catch(() => {});
  await deleteWorkspaceFile(BETA).catch(() => {});
  await fake.close();
  await browser.close();
  report();
}
