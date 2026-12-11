/**
 * Scenario 6 — Stop, then Continue.
 *
 * Stopping used to throw the partial answer away: the cancel handler reset the
 * bubble, so a long reply that was 90 % right had to be paid for again from the
 * start. The contract now is:
 *
 *   - the text that arrived is kept and marked `[stopped]`, so nothing claims
 *     the answer finished;
 *   - the request is really aborted at the endpoint (not merely ignored by the
 *     client, which would keep the engine busy);
 *   - the composer is usable immediately;
 *   - Continue appends to the same bubble instead of starting a new turn.
 *
 * The endpoint streams forever on the first request, so Stop is the only thing
 * that can end it — no timing luck involved.
 */
import {
  assistantCount,
  check,
  lastAssistantText,
  launch,
  makeFake,
  openApp,
  poll,
  refreshModels,
  report,
  saveProvider,
  screenshot,
  section,
  selectChatModel,
  sendChat,
  sleep,
  waitIdle,
} from '../lib/common.mjs';

const { browser, page, pageErrors } = await launch();
const fake = await makeFake({
  plan: ({ index }) =>
    index === 1
      ? { hold: true, chunk: 'tick ', delay: 45 }
      : { reply: 'RESUMED-TAIL', chunkSize: 6, delay: 20 },
});

const stopBtn = () => page.locator('.aipane__send--stop');

try {
  await openApp(page);
  await saveProvider({ label: 'e2e stop', baseUrl: fake.baseUrl, model: 'e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'e2e stop');

  section('[1] a reply can be stopped mid-stream');
  await sendChat(page, 'Count slowly, one tick per word.');
  await page.waitForSelector('.aipane__send--stop', { timeout: 30000 });
  check('the stop button replaces Send while streaming', (await stopBtn().count()) === 1);
  await poll(
    page,
    () => (document.querySelector('.aipane__msg--assistant .aipane__msg-text')?.textContent ?? '').length > 24,
    30000,
    'text to stream in'
  );

  await stopBtn().click();
  await poll(page, () => !document.querySelector('.aipane__send--stop'), 20000, 'streaming to stop');

  const stopped = await lastAssistantText(page);
  check('the partial answer is kept', stopped.length > 10, `len=${stopped.length}`);
  check('the answer is marked as stopped rather than complete', stopped.includes('[stopped]'), stopped.slice(-60));
  await screenshot(page, 'stop');

  section('[2] the stream really stopped');
  const before = await lastAssistantText(page);
  await sleep(900);
  const after = await lastAssistantText(page);
  check('no further tokens arrive after Stop', before === after, `${before.length} -> ${after.length}`);
  check('the endpoint saw the request aborted', fake.state.aborted >= 1, `aborted=${fake.state.aborted}`);
  check('the abort reached the bridge', (await page.locator('.aipane__send--stop').count()) === 0);

  section('[3] the pane is usable again');
  const composer = page.locator('.aipane__input textarea');
  check('the composer is enabled', !(await composer.isDisabled()));
  check('the composer still holds no leftover question', (await composer.inputValue()) === '');

  section('[4] Continue finishes the same answer');
  const turns = await assistantCount(page);
  const cont = page.locator('.aipane__msg-actions button', { hasText: 'Continue' });
  check('the stopped turn offers Continue', (await cont.count()) === 1, `count=${await cont.count()}`);
  if ((await cont.count()) === 0) throw new Error('no Continue affordance');

  await cont.first().click();
  await waitIdle(page, 120000);
  await poll(
    page,
    () => (document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text').length ?? 0) > 0 &&
      [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')].pop().textContent.includes('RESUMED-TAIL'),
    120000,
    'the continued tail'
  );
  const joined = await lastAssistantText(page);
  check('the continuation landed in the same bubble', (await assistantCount(page)) === turns, `${turns} -> ${await assistantCount(page)}`);
  check('the continuation appended to the stopped text', joined.includes('tick') && joined.includes('RESUMED-TAIL'), joined.slice(-80));
  check('the marker no longer claims the answer is unfinished', !joined.endsWith('[stopped]'), joined.slice(-40));
  check('Continue asked the model again', fake.state.streams >= 2, `streams=${fake.state.streams}`);
  await screenshot(page, 'stop-continued');

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} catch (err) {
  check(`the suite ran to completion (${err.message})`, false);
} finally {
  await fake.close();
  await browser.close();
  report();
}
