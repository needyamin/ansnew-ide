/**
 * Scenario 1 — bridge lifecycle.
 *
 * Open the built UI, answer a message, kill the bridge underneath the page,
 * and require two things a user would notice: a clear, visible error (not a
 * spinner), and a recovery that needs no reload once the bridge is back.
 */
import {
  assistantCount,
  check,
  control,
  installFrameRecorder,
  launch,
  lastAssistantText,
  openApp,
  poll,
  refreshModels,
  report,
  saveProvider,
  section,
  selectChatModel,
  sendChat,
  waitIdle,
  waitReply,
  screenshot,
} from '../lib/common.mjs';
import { makeFake } from '../lib/common.mjs';

const { browser, page, pageErrors } = await launch();
let fake = null;

try {
  fake = await makeFake({ reply: 'lifecycle-ok' });
  await installFrameRecorder(page);
  await openApp(page);

  // Marker: a reload would wipe it. This is how "no reload" is proven.
  await page.evaluate(() => {
    window.__e2eMarker = 'alive';
  });

  await saveProvider({ label: 'QA Lifecycle', baseUrl: fake.baseUrl, model: 'qa-e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'QA Lifecycle');

  section('[1] a healthy bridge answers');
  await sendChat(page, 'lifecycle baseline');
  const first = await waitReply(page, 60000);
  check('the healthy bridge answers a chat', first.includes('lifecycle-ok'), first.slice(0, 80));

  section('[2] the bridge dies under the open page');
  await control('/bridge/kill', { graceful: false });

  let sawError = false;
  try {
    await poll(
      page,
      () => {
        const alert = document.querySelector('[data-testid="ai-engine-error"]');
        const phase = document.querySelector('.aipane__phase')?.textContent ?? '';
        return Boolean(alert) || /error|offline|closed|reconnect/i.test(phase);
      },
      20000,
      'a visible bridge error'
    );
    sawError = true;
  } catch {
    sawError = false;
  }
  const errorText = await page.evaluate(() => {
    const alert = document.querySelector('[data-testid="ai-engine-error"]');
    return (alert?.innerText ?? document.querySelector('.aipane__phase')?.textContent ?? '').replace(/\s+/g, ' ').trim();
  });
  check('the UI shows a clear error when the bridge dies', sawError, errorText.slice(0, 140));
  check(
    'the error names the connection/bridge rather than a model',
    /bridge|connection|reconnect|closed|offline/i.test(errorText),
    errorText.slice(0, 140)
  );
  check('the composer is still on screen during the outage', (await page.locator('.aipane__input textarea').count()) === 1);
  await screenshot(page, 'lifecycle-down');

  section('[3] the bridge comes back and the same page recovers');
  // `control()` sends GET when no body is given, and this route is POST-only —
  // without the `{}` the runner answers 404 and the suite fails on its own
  // plumbing instead of on the behaviour it is meant to test.
  await control('/bridge/start', {});
  let recovered = false;
  try {
    await poll(
      page,
      () => {
        const alert = document.querySelector('[data-testid="ai-engine-error"]');
        const phase = document.querySelector('.aipane__phase')?.textContent ?? '';
        return !alert && !/error|offline|closed/i.test(phase) && window.__e2eMarker === 'alive';
      },
      45000,
      'the pane to recover'
    );
    recovered = true;
  } catch {
    recovered = false;
  }
  check('the pane recovers by itself when the bridge returns', recovered);
  check('the page was never reloaded', (await page.evaluate(() => window.__e2eMarker)) === 'alive');
  check('the pane still shows the earlier transcript', (await assistantCount(page)) >= 1);

  section('[4] the next request works without a reload');
  await sendChat(page, 'lifecycle after restart');
  let second = '';
  try {
    second = await waitReply(page, 90000);
  } catch (err) {
    second = `(no reply: ${err.message})`;
  }
  check('a request after recovery is answered', second.includes('lifecycle-ok'), second.slice(0, 100));
  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
  await screenshot(page, 'lifecycle-recovered');
} catch (err) {
  check('the lifecycle suite ran to completion', false, err.message);
  await screenshot(page, 'lifecycle-failure');
} finally {
  await fake?.close();
  await browser.close();
}

report();
