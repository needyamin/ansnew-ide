/**
 * Scenario 3 — conversation management.
 *
 * The pane used to keep ONE transcript under one key: no second thread, no
 * title, no rename, no delete, and "New chat" was an unconfirmed wipe of the
 * only copy. This suite drives the replacement through the real UI and asserts
 * the behaviour a user can see, including across a reload.
 */
import {
  check,
  launch,
  openApp,
  poll,
  refreshModels,
  report,
  saveProvider,
  section,
  selectChatModel,
  sendChat,
  sleep,
  waitIdle,
  waitReply,
  makeFake,
} from '../lib/common.mjs';

const { browser, page, pageErrors } = await launch();
const fake = await makeFake({
  reply: 'Here it is.\n\n```matrix\nfn triple(n: int) -> int {\n    return n * 3;\n}\n```\n',
});
let provider = null;

const titles = () =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="chat-convo-select"] option')).map((o) => o.textContent ?? '')
  );
const msgCount = () => page.evaluate(() => document.querySelectorAll('.aipane__msg').length);

try {
  await openApp(page);
  provider = await saveProvider({ label: 'e2e convos', baseUrl: fake.baseUrl, model: 'e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'e2e convos');
  check('chat runs on the deterministic endpoint', true);

  section('[1] a conversation is created and titled by its first question');
  await sendChat(page, 'What does triple do?');
  await waitIdle(page);
  await waitReply(page);
  check('the reply arrived', (await msgCount()) >= 2, `messages=${await msgCount()}`);
  await poll(page, () => document.querySelectorAll('[data-testid="chat-convo-select"] option').length === 1, 10000, 'one conversation');
  const first = await titles();
  check('the thread is titled from the question', first.some((t) => /triple|What does/i.test(t)), JSON.stringify(first));

  section('[2] New chat creates a second conversation instead of wiping the first');
  await page.locator('[data-testid="chat-new"]').click();
  await poll(page, () => document.querySelectorAll('.aipane__msg').length === 0, 10000, 'an empty transcript');
  const afterNew = await titles();
  check('a second conversation exists', afterNew.length === 2, JSON.stringify(afterNew));
  check('the first conversation is still listed', afterNew.some((t) => /triple|What does/i.test(t)), JSON.stringify(afterNew));

  section('[3] switching back restores the earlier transcript');
  await page.selectOption('[data-testid="chat-convo-select"]', { index: 1 });
  await poll(page, () => document.querySelectorAll('.aipane__msg').length >= 2, 10000, 'the old messages');
  check('the earlier messages came back', (await msgCount()) >= 2, `messages=${await msgCount()}`);

  section('[4] rename, then reload');
  await page.locator('.aipane__convos .iconbtn').first().click();
  const box = page.locator('.aipane__convos-rename');
  await box.waitFor({ state: 'visible', timeout: 5000 });
  await box.fill('Rename probe');
  await box.press('Enter');
  await poll(
    page,
    () => Array.from(document.querySelectorAll('[data-testid="chat-convo-select"] option')).some((o) => (o.textContent ?? '').startsWith('Rename probe')),
    8000,
    'the renamed title'
  );
  check('the title changed', (await titles()).some((t) => t.startsWith('Rename probe')), JSON.stringify(await titles()));

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aipane', { timeout: 30000 });
  await poll(page, () => document.querySelectorAll('[data-testid="chat-convo-select"] option').length === 2, 15000, 'both threads after reload');
  const reloaded = await titles();
  check('both conversations survived the reload', reloaded.length === 2, JSON.stringify(reloaded));
  check('the renamed title survived', reloaded.some((t) => t.startsWith('Rename probe')), JSON.stringify(reloaded));
  check('the active transcript survived the reload', (await msgCount()) >= 2, `messages=${await msgCount()}`);

  section('[5] delete, then undo');
  await page.locator('.aipane__convos .iconbtn').nth(1).click();
  // Delete is two-step on purpose: the first click arms the red "Confirm delete"
  // button (so a misclick cannot lose a thread), the second click removes it.
  const confirmDelete = page.locator('.aipane__convos button', { hasText: 'Confirm delete' });
  await confirmDelete.waitFor({ state: 'visible', timeout: 5000 });
  check('delete asks for confirmation first', (await titles()).length === 2, JSON.stringify(await titles()));
  await confirmDelete.click();
  await poll(page, () => document.querySelectorAll('[data-testid="chat-convo-select"] option').length === 1, 8000, 'one thread left');
  check('the conversation was deleted', (await titles()).length === 1, JSON.stringify(await titles()));
  const undo = page.locator('.aipane__convos .mini', { hasText: 'Undo delete' });
  check('an undo affordance is offered', (await undo.count()) === 1);
  if ((await undo.count()) === 1) {
    await undo.click();
    await poll(page, () => document.querySelectorAll('[data-testid="chat-convo-select"] option').length === 2, 8000, 'two threads again');
    check('undo restored the conversation', (await titles()).length === 2, JSON.stringify(await titles()));
  }

  section('[6] a draft survives switching away and back');
  await page.locator('.aipane__input textarea').fill('a draft I have not sent');
  await sleep(900); // the store debounces writes by 700 ms
  await page.locator('[data-testid="chat-new"]').click();
  await poll(page, () => document.querySelectorAll('.aipane__msg').length === 0, 8000, 'a fresh thread');
  const emptyDraft = await page.locator('.aipane__input textarea').inputValue();
  check('the new thread starts with an empty composer', emptyDraft === '', JSON.stringify(emptyDraft));
  await page.selectOption('[data-testid="chat-convo-select"]', { index: 1 });
  await sleep(300);
  const back = await page.locator('.aipane__input textarea').inputValue();
  check('the draft came back with the thread', back === 'a draft I have not sent', JSON.stringify(back));

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} catch (err) {
  check(`the suite ran to completion (${err.message})`, false);
} finally {
  await fake.close();
  await browser.close();
  report();
}
