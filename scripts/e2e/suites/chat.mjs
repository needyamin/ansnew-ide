/**
 * Scenario 2 — Qwen chat against the real built UI.
 *
 * One case runs the real bundled model (slow is fine): tokens must stream, the
 * final message must be non-empty, and the `done` frame must carry a real
 * genTokens count. A second deterministic case runs a fake OpenAI-compatible
 * endpoint so the same assertions can be made without depending on what a
 * 1.5 B model decides to write.
 */
import {
  check,
  installFrameRecorder,
  lastAssistantText,
  launch,
  openApp,
  poll,
  readFrames,
  refreshModels,
  report,
  resetFrames,
  saveProvider,
  section,
  selectChatModel,
  sendChat,
  waitIdle,
  waitPhaseReady,
  waitReply,
  screenshot,
} from '../lib/common.mjs';
import { makeFake } from '../lib/common.mjs';

const { browser, page, pageErrors } = await launch();
let fake = null;

try {
  await installFrameRecorder(page);
  await openApp(page);

  section('[1] the real bundled model streams a real answer');
  // Wait for the model inventory to reach the picker, then use the default
  // local chat model. Sending starts the engine on demand (the driver sets
  // SPID3R_NO_WARM=1 so this run owns its own start).
  await page.waitForSelector('.aipane__model-select', { timeout: 30000 });
  await poll(
    page,
    () => Array.from(document.querySelectorAll('.aipane__model-select option')).some((o) => /qwen/i.test(o.textContent ?? '')),
    30000,
    'the bundled model in the picker'
  );
  await resetFrames(page);
  await sendChat(page, 'Write a Spid3r function named sumTo that returns the sum of 1 to n. Reply with the code only.');

  let streamed = false;
  try {
    await poll(page, () => (window.__aiTokens ?? 0) > 0, 120000, 'the first token');
    streamed = true;
  } catch {
    streamed = false;
  }
  check('the real model streams tokens', streamed);
  await waitIdle(page, 240000);
  const realText = await lastAssistantText(page);
  check('the real reply is non-empty', realText.length > 0 && realText !== '…', realText.slice(0, 100));

  const realFrames = await readFrames(page);
  const realDone = [...realFrames.frames].reverse().find((f) => f.type === 'done' && typeof f.genTokens === 'number');
  check('the real reply produced a done frame with genTokens > 0', Boolean(realDone) && realDone.genTokens > 0, JSON.stringify(realDone && { genTokens: realDone.genTokens, text: String(realDone.text ?? '').slice(0, 40) }));
  check('the real done frame carries the answer text', Boolean(realDone) && String(realDone.text ?? '').trim().length > 0);
  check('the real answer looks like code', /fn\s+\w+|return|->/.test(realText), realText.slice(0, 120));
  await screenshot(page, 'chat-real');

  section('[2] a deterministic endpoint streams and reports usage');
  fake = await makeFake({
    reply: 'Here it is.\n\n```matrix\nfn qaTwice(n: int) -> int {\n    return n * 2;\n}\n```\n',
    delay: 20,
    genTokens: 12,
  });
  await saveProvider({ label: 'QA Chat', baseUrl: fake.baseUrl, model: 'qa-e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'QA Chat');
  await waitPhaseReady(page, 60000);
  // The switch must actually land: a refused selectModel (e.g. a background
  // request holding the engine) leaves the previous model active, and every
  // later assertion would then be measuring the wrong model.
  await poll(
    page,
    () => /QA Chat/.test(document.querySelector('.aipane__phase')?.textContent ?? ''),
    30000,
    'the QA Chat model to be active'
  );

  await resetFrames(page);
  await sendChat(page, 'Write a Spid3r function named qaTwice that doubles n.');
  let fakeStreamed = false;
  try {
    await poll(page, () => (window.__aiTokens ?? 0) > 0, 30000, 'the first fake token');
    fakeStreamed = true;
  } catch {
    fakeStreamed = false;
  }
  check('the deterministic endpoint streams tokens', fakeStreamed);
  await waitIdle(page, 60000);
  const fakeText = await lastAssistantText(page);
  check('the deterministic reply is non-empty', fakeText.includes('qaTwice'), fakeText.slice(0, 100));
  check('streaming delivered more than one token frame', (await readFrames(page)).tokens > 1);
  const fakeFrames = await readFrames(page);
  const fakeDone = [...fakeFrames.frames].reverse().find((f) => f.type === 'done' && typeof f.genTokens === 'number');
  check('the deterministic done frame carries genTokens > 0', Boolean(fakeDone) && fakeDone.genTokens > 0, JSON.stringify(fakeDone && { genTokens: fakeDone.genTokens }));
  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
  await screenshot(page, 'chat-fake');
} catch (err) {
  check('the chat suite ran to completion', false, err.message);
  await screenshot(page, 'chat-failure');
} finally {
  await fake?.close();
  await browser.close();
}

report();
