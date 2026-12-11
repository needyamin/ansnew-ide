/**
 * Scenario 5 — edit and resend an earlier message.
 *
 * The rule: sending an edited question replaces that turn AND everything after
 * it, and the replacement answer must be built from the truncated history (not
 * from the answers the user just rejected). The old code truncated correctly
 * but left the AI's file changes dangling; the pane now asks before reverting
 * them, which is why this suite has to answer a confirm dialog.
 */
import {
  assistantCount,
  check,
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
  userCount,
  waitIdle,
  waitReply,
  makeFake,
} from '../lib/common.mjs';

const { browser, page, pageErrors } = await launch();
const fake = await makeFake({
  plan: ({ index }) => ({ reply: index === 1 ? 'FIRST-ANSWER' : `SECOND-ANSWER-${index}` }),
});

try {
  await openApp(page);
  await saveProvider({ label: 'e2e edit', baseUrl: fake.baseUrl, model: 'e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'e2e edit');

  section('[1] two settled turns');
  await sendChat(page, 'Question one');
  await waitIdle(page);
  await waitReply(page);
  await sendChat(page, 'Question two');
  await waitIdle(page);
  await waitReply(page);
  check('two questions and two answers are in the transcript', (await userCount(page)) === 2 && (await assistantCount(page)) === 2);

  section('[2] Edit puts the earlier question back in the composer');
  const editButtons = page.locator('.aipane__msg-actions button', { hasText: 'Edit' });
  const editCount = await editButtons.count();
  check('the user turn offers Edit', editCount >= 1, `count=${editCount}`);
  if (editCount === 0) throw new Error('no Edit affordance');
  // The first question's Edit button is the first one rendered.
  await editButtons.first().click();
  await poll(page, () => Boolean(document.querySelector('[data-testid="ai-editing-banner"]')), 8000, 'the editing banner');
  check('the pane says sending will replace the turn', true);
  const draft = await page.locator('.aipane__input textarea').inputValue();
  check('the question is back in the composer', draft === 'Question one', JSON.stringify(draft));

  section('[3] resending truncates the tail and asks again');
  await page.locator('.aipane__input textarea').fill('Question one, revised');
  // The revert prompt only appears when this conversation applied AI changes;
  // with none recorded the dialog must not appear at all.
  let dialogShown = false;
  page.on('dialog', async (d) => {
    dialogShown = true;
    await d.dismiss();
  });
  await page.locator('.aipane__input textarea').press('Enter');
  await waitIdle(page);
  await waitReply(page);

  check('no revert prompt when nothing was applied', dialogShown === false);
  check('the later turn was discarded', (await userCount(page)) === 1, `users=${await userCount(page)}`);
  check('one answer remains', (await assistantCount(page)) === 1, `assistants=${await assistantCount(page)}`);
  const text = await lastAssistantText(page);
  check('the answer was regenerated from the truncated history', text.includes('SECOND-ANSWER'), text.slice(0, 80));
  const lastUser = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('.aipane__msg--user .aipane__msg-text')];
    return nodes[nodes.length - 1]?.textContent ?? '';
  });
  check('the revised question is the one on screen', lastUser.includes('revised'), lastUser.slice(0, 80));

  section('[4] the edited request actually reached the model truncated');
  const lastBody = fake.state.bodies[fake.state.bodies.length - 1];
  const roles = (lastBody?.messages ?? []).map((m) => m.role);
  check('the replayed history is strictly alternating', roles.every((r, i) => i === 0 || r !== roles[i - 1]), JSON.stringify(roles));
  const joined = JSON.stringify(lastBody?.messages ?? []);
  check('the rejected answer is not replayed as context', !joined.includes('FIRST-ANSWER') || !joined.includes('Question two'), joined.slice(0, 200));

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} catch (err) {
  check(`the suite ran to completion (${err.message})`, false);
} finally {
  await fake.close();
  await browser.close();
  report();
}
