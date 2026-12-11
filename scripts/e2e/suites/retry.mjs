/**
 * Scenario 7 — Regenerate.
 *
 * The pane replays a stored request descriptor (`retry`) for every assistant
 * turn, which is what makes "ask again" possible without retyping. The rules
 * this suite pins down:
 *
 *   - Regenerate REPLACES the answer; it must not append a second one, or the
 *     transcript drifts out of sync with what the model was told;
 *   - the replayed question is the original one, byte for byte;
 *   - the descriptor survives a regenerate, so the new answer can be asked
 *     again in turn (a turn that can only be retried once is a dead end).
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
  section,
  selectChatModel,
  sendAndWait,
  userCount,
  waitIdle,
} from '../lib/common.mjs';

const QUESTION = 'What does the triple function do?';
const { browser, page, pageErrors } = await launch();
const fake = await makeFake({
  plan: ({ index }) => ({ reply: `ANSWER-${index}` }),
});

const regenerate = () => page.locator('.aipane__msg-actions button', { hasText: 'Regenerate' });

try {
  await openApp(page);
  await saveProvider({ label: 'e2e retry', baseUrl: fake.baseUrl, model: 'e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'e2e retry');

  section('[1] a settled answer offers Regenerate');
  await sendAndWait(page, QUESTION);
  check('the first answer arrived', (await lastAssistantText(page)).includes('ANSWER-1'), await lastAssistantText(page));
  check('the turn offers Regenerate', (await regenerate().count()) === 1, `count=${await regenerate().count()}`);

  section('[2] Regenerate replaces the answer instead of appending one');
  await regenerate().first().click();
  await waitIdle(page, 120000);
  await poll(
    page,
    () => {
      const nodes = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
      return (nodes[nodes.length - 1]?.textContent ?? '').includes('ANSWER-2') && !document.querySelector('.aipane__send--stop');
    },
    120000,
    'the regenerated answer'
  );
  check('the answer was regenerated', (await lastAssistantText(page)).includes('ANSWER-2'), await lastAssistantText(page));
  check('exactly one answer remains', (await assistantCount(page)) === 1, `assistants=${await assistantCount(page)}`);
  check('the question was not duplicated', (await userCount(page)) === 1, `users=${await userCount(page)}`);

  section('[3] the replayed request is the original question');
  const body = fake.state.bodies[fake.state.bodies.length - 1];
  const messages = body?.messages ?? [];
  const lastUser = [...messages].reverse().find((m) => m?.role === 'user');
  check('the same question was replayed', String(lastUser?.content ?? '').includes(QUESTION), String(lastUser?.content ?? '').slice(0, 80));
  const roles = messages.map((m) => m.role);
  check('the replayed history alternates', roles.every((r, i) => i === 0 || r !== roles[i - 1]), JSON.stringify(roles));
  check('the replaced answer is not replayed as context', !JSON.stringify(messages).includes('ANSWER-1'), JSON.stringify(messages).slice(0, 160));

  section('[4] the new answer can be regenerated too');
  check('Regenerate is offered again', (await regenerate().count()) === 1, `count=${await regenerate().count()}`);
  await regenerate().first().click();
  await waitIdle(page, 120000);
  await poll(
    page,
    () => {
      const nodes = [...document.querySelectorAll('.aipane__msg--assistant .aipane__msg-text')];
      return (nodes[nodes.length - 1]?.textContent ?? '').includes('ANSWER-3');
    },
    120000,
    'the third answer'
  );
  check('a third answer replaced the second', (await lastAssistantText(page)).includes('ANSWER-3'), await lastAssistantText(page));
  check('the transcript still holds one question and one answer', (await userCount(page)) === 1 && (await assistantCount(page)) === 1);

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} catch (err) {
  check(`the suite ran to completion (${err.message})`, false);
} finally {
  await fake.close();
  await browser.close();
  report();
}
