/**
 * Scenario 8 — Apply, then Undo / Redo / Revert.
 *
 * The journal is the only thing standing between the model and a user's file,
 * so this drives it end to end in a real editor: a chat reply becomes a diff,
 * the real compiler gates the Apply button, and the applied change can be taken
 * back three different ways.
 *
 *   Undo   — put the buffer back, keep the change redoable.
 *   Redo   — put it back again.
 *   Revert — put the file back to its pre-assistant state and forget the change.
 *
 * The reply is fixed and must compile, because a flow test that goes red
 * because the model wrote Python is not testing the flow. The compiler gate
 * underneath is the real `spid3r check`.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  bridgeInfo,
  bufferHas,
  bufferText,
  check,
  deleteWorkspaceFile,
  launch,
  makeFake,
  openApp,
  poll,
  readWorkspaceFile,
  refreshModels,
  report,
  saveProvider,
  screenshot,
  section,
  selectChatModel,
  sendAndWait,
  writeWorkspaceFile,
} from '../lib/common.mjs';

const FIXTURE = 'e2e-apply.matrix';
const BASE = 'fn main() {\n    println("e2e base");\n}\n';
const REPLY = 'Here it is.\n\n```matrix\nfn twice(n: int) -> int {\n    return n * 2;\n}\n```\n';

const { browser, page, pageErrors } = await launch();
const fake = await makeFake({ reply: REPLY });
const card = () => page.locator('[data-testid="ai-diff"]');
const foot = (label) => page.locator('[data-testid="ai-diff"] .diff__foot button', { hasText: label });

try {
  await writeWorkspaceFile(FIXTURE, BASE);
  await openApp(page);
  await saveProvider({ label: 'e2e apply', baseUrl: fake.baseUrl, model: 'e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'e2e apply');

  section('[1] open the file the reply is about');
  const row = page.locator('.tree__row', { hasText: FIXTURE }).first();
  await row.waitFor({ timeout: 20000 });
  await row.click();
  await bufferHas(page, 'e2e base');
  check('the fixture is open in the editor', (await bufferText(page)).includes('e2e base'));

  section('[2] the reply becomes a diff, gated by the compiler');
  await sendAndWait(page, 'Add a function named twice that returns n * 2.');
  check('the reply offers Apply as diff', (await page.locator('.aipane__msg-actions button', { hasText: 'Apply as diff' }).count()) === 1);
  await page.locator('.aipane__msg-actions button', { hasText: 'Apply as diff' }).first().click();
  await card().first().waitFor({ timeout: 30000 });
  check('a diff card was produced', (await card().count()) === 1);
  const badge = await page.locator('[data-testid="ai-diff"] .diff__badge').first().innerText().catch(() => '');
  check('the compiler accepted the proposed code', /parses/.test(badge), badge);
  await screenshot(page, 'apply-diff');

  section('[3] Apply writes the change into the buffer');
  const applyBtn = foot('Apply');
  check('Apply is enabled once the compiler accepts it', !(await applyBtn.first().isDisabled()));
  await applyBtn.first().click();
  await page.locator('[data-testid="ai-diff"] .diff__note--ok').first().waitFor({ timeout: 20000 });
  await bufferHas(page, 'twice');
  check('the buffer contains the generated function', (await bufferText(page)).includes('twice'));

  section('[4] Undo takes it back and keeps it redoable');
  const undo = foot('Undo');
  check('the applied card offers Undo', (await undo.count()) === 1, `count=${await undo.count()}`);
  await undo.first().click();
  await bufferHas(page, '!twice');
  check('Undo restored the buffer', !(await bufferText(page)).includes('twice'), (await bufferText(page)).slice(0, 120));
  check('the card says it was undone', /Undone/.test(await page.locator('[data-testid="ai-diff"] .diff__foot').first().innerText()));

  section('[5] Redo puts it back');
  const redo = foot('Redo');
  check('the undone card offers Redo', (await redo.count()) === 1, `count=${await redo.count()}`);
  await redo.first().click();
  await bufferHas(page, 'twice');
  check('Redo re-applied the change', (await bufferText(page)).includes('twice'));

  section('[6] Revert returns the file to its pre-assistant state');
  const revert = foot('Revert');
  check('the card offers Revert', (await revert.count()) === 1, `count=${await revert.count()}`);
  await revert.first().click();
  await bufferHas(page, '!twice');
  check('Revert put the buffer back', !(await bufferText(page)).includes('twice'));
  const revertedFoot = await page.locator('[data-testid="ai-diff"] .diff__foot').first().innerText();
  check('the card says it was reverted, not merely undone', /Reverted/.test(revertedFoot), revertedFoot.replace(/\s+/g, ' '));
  // Revert throws the journal entry away in both directions, so a Redo here
  // would be a button that can only ever do nothing.
  check('a reverted change cannot be redone', (await foot('Redo').count()) === 0);
  await screenshot(page, 'apply-reverted');

  section('[7] the file on disk was never touched behind the user');
  // Approval is an editor edit, not a privileged file write; without a save the
  // bytes on disk must be exactly what the fixture started with. The workspace
  // root is the bridge's, not the repo's — ask it rather than assuming.
  const onDisk = await readWorkspaceFile(FIXTURE);
  check('disk still holds the original content', onDisk.replace(/\r\n/g, '\n') === BASE, JSON.stringify(onDisk.slice(0, 60)));
  const { workspace } = await bridgeInfo();
  check('the fixture is still a real file in the workspace', fs.existsSync(path.join(workspace, FIXTURE)), workspace);

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} catch (err) {
  check(`the suite ran to completion (${err.message})`, false);
} finally {
  await deleteWorkspaceFile(FIXTURE).catch(() => {});
  await fake.close();
  await browser.close();
  report();
}
