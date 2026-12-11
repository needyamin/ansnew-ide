/**
 * Scenario 9 — long content does not break the pane.
 *
 * Three separate defects used to show up together on a long reply:
 *   - a 300-line code block pushed the composer off the bottom of the pane
 *     because the block had no internal scroll;
 *   - the transcript could scroll sideways, so prose was clipped on the right;
 *   - a pasted 5000-character draft grew the composer until only a line or two
 *     of transcript was left, and the "Latest" chip (then absolutely
 *     positioned at `bottom: 118px`) was cut off entirely.
 *
 * Everything here is measured, not eyeballed: the block is capped, it scrolls
 * inside itself, the page never scrolls sideways, and the transcript keeps a
 * readable height whatever the draft.
 */
import {
  check,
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
  sendAndWait,
  sleep,
} from '../lib/common.mjs';

const LINES = Array.from({ length: 300 }, (_, i) => `    let value${i} = ${i};`).join('\n');
const LONG_REPLY = `Here is the long answer you asked for.\n\n\`\`\`matrix\nfn main() {\n${LINES}\n    println("done");\n}\n\`\`\`\n\nThat is all of it.\n`;

const { browser, page, pageErrors } = await launch();
const fake = await makeFake({ reply: LONG_REPLY, chunkSize: 220, delay: 8 });

/** Geometry of the pane, the transcript and every code block. */
const geometry = () =>
  page.evaluate(() => {
    const pane = document.querySelector('.aipane');
    const list = document.querySelector('.aipane__list');
    const blocks = [...document.querySelectorAll('.aipane__codeblock')];
    const bodies = blocks.map((b) => b.querySelector('.aipane__codeblock-body'));
    const ta = document.querySelector('.aipane__input textarea');
    const cs = ta ? getComputedStyle(ta) : null;
    return {
      paneH: pane?.clientHeight ?? 0,
      listH: list?.clientHeight ?? 0,
      listScrollW: list?.scrollWidth ?? 0,
      listClientW: list?.clientWidth ?? 0,
      docScrollW: document.documentElement.scrollWidth,
      docClientW: document.documentElement.clientWidth,
      blocks: blocks.map((b, i) => ({
        h: b.getBoundingClientRect().height,
        bodyScrollH: bodies[i]?.scrollHeight ?? 0,
        bodyClientH: bodies[i]?.clientHeight ?? 0,
        overflow: bodies[i] ? getComputedStyle(bodies[i]).overflowY : '',
        w: b.getBoundingClientRect().width,
      })),
      taH: ta?.getBoundingClientRect().height ?? 0,
      taMaxH: cs?.maxHeight ?? '',
    };
  });

try {
  await openApp(page);
  await saveProvider({ label: 'e2e long', baseUrl: fake.baseUrl, model: 'e2e-model', apiKey: 'sk-e2e' });
  await refreshModels(page);
  await selectChatModel(page, 'e2e long');

  section('[1] a 300-line code block is clamped and scrolls inside itself');
  await sendAndWait(page, 'Show me three hundred lines.', 240000);
  await poll(page, () => document.querySelectorAll('.aipane__codeblock').length === 1, 20000, 'the code block');
  const g1 = await geometry();
  const block = g1.blocks[0];
  check('the block is rendered', Boolean(block));
  check('the block is clamped to a readable height', block.h <= 440, `h=${Math.round(block.h)}`);
  check('the block scrolls internally', block.bodyScrollH > block.bodyClientH + 40, `scrollH=${block.bodyScrollH} clientH=${block.bodyClientH}`);
  check('the block body actually has a scroll container', /auto|scroll/.test(block.overflow), block.overflow);
  await screenshot(page, 'long-reply');

  section('[2] nothing scrolls sideways');
  check('the transcript does not overflow horizontally', g1.listScrollW <= g1.listClientW + 2, `${g1.listScrollW} > ${g1.listClientW}`);
  check('the page does not overflow horizontally', g1.docScrollW <= g1.docClientW + 2, `${g1.docScrollW} > ${g1.docClientW}`);
  check('the block fits the pane width', block.w <= g1.listClientW + 2, `${Math.round(block.w)} > ${g1.listClientW}`);

  section('[3] the transcript keeps a readable height');
  check('the transcript is taller than a third of the pane', g1.listH > g1.paneH * 0.33, `listH=${g1.listH} paneH=${g1.paneH}`);

  section('[4] a pasted 5000-character draft cannot swallow the transcript');
  const draft = 'Please refactor this and explain every step. '.repeat(115).slice(0, 5000);
  const composer = page.locator('.aipane__input textarea');
  await composer.fill(draft);
  await sleep(400);
  const g2 = await geometry();
  const ceiling = Math.max(110, Math.min(240, Math.round(g2.paneH * 0.32)));
  check('the composer is capped at its ceiling', g2.taH <= ceiling + 2, `taH=${Math.round(g2.taH)} ceiling=${ceiling}`);
  check('the composer scrolls its own overflow', g2.taH < 500, `taH=${Math.round(g2.taH)}`);
  check('the transcript still has room', g2.listH > 250, `listH=${g2.listH}`);
  check('the draft is intact', (await composer.inputValue()).length === draft.length);
  await screenshot(page, 'long-draft');

  section('[5] the "Latest" chip lives inside the scroll container');
  await page.evaluate(() => {
    const el = document.querySelector('.aipane__list');
    if (el) el.scrollTop = 0;
  });
  await poll(page, () => Boolean(document.querySelector('.aipane__jump')), 15000, 'the jump chip');
  const chip = await page.evaluate(() => {
    const el = document.querySelector('.aipane__jump');
    if (!el) return null;
    const cs = getComputedStyle(el);
    const list = document.querySelector('.aipane__list');
    return {
      inList: Boolean(list && list.contains(el)),
      position: cs.position,
      visible: el.getBoundingClientRect().height > 0,
    };
  });
  check('the chip is rendered', Boolean(chip));
  check('the chip is inside the transcript scroll container', chip.inList);
  check('the chip is sticky rather than absolutely placed', chip.position === 'sticky', chip.position);
  check('the chip has a real box', chip.visible);

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} catch (err) {
  check(`the suite ran to completion (${err.message})`, false);
} finally {
  await fake.close();
  await browser.close();
  report();
}
