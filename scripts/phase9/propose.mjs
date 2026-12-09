/**
 * `propose` checks: code the model already wrote must become a real approval
 * unit — diff + compiler verdict — and never a blind insert.
 *   1 insertion at the cursor        → additions, valid
 *   2 replacement of a selection     → +1/−1, valid
 *   3 invalid snippet                → proposal returned, valid=false, reason set
 *   4 empty snippet                  → error, not a silent no-op
 */
import WebSocket from 'ws';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const url = `ws://127.0.0.1:${process.env.PORT || 5178}/ai`;
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

function propose(payload) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('timeout'));
    }, 60000);
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'propose', id: `p${Math.random().toString(36).slice(2)}`, ...payload }))
    );
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString());
      if (msg.type === 'done') {
        clearTimeout(timer);
        ws.close();
        resolve(msg);
      }
      if (msg.type === 'error') {
        clearTimeout(timer);
        ws.close();
        reject(new Error(msg.message));
      }
    });
    ws.on('error', reject);
  });
}

const text = fs.readFileSync(path.join(ROOT, 'workspace/hello.matrix'), 'utf8');
const end = text.length;

try {
  // 1 — insert at the end of the buffer.
  const ins = await propose({
    text,
    path: 'workspace/hello.matrix',
    regionStart: end,
    regionEnd: end,
    proposed: '\nfn square(n: int) -> int {\n    return n * n;\n}\n',
  });
  check(
    'insertion yields a valid proposal',
    ins.proposal?.valid === true && ins.proposal.added >= 3 && ins.proposal.removed <= 1 && ins.proposal.proposed.includes('fn square'),
    `+${ins.proposal?.added}/-${ins.proposal?.removed} valid=${ins.proposal?.valid}`
  );

  // 2 — replace the `let unused = 42;` line.
  const start = text.indexOf('    let unused = 42;');
  const rep = await propose({
    text,
    path: 'workspace/hello.matrix',
    regionStart: start,
    regionEnd: start + '    let unused = 42;'.length,
    proposed: '    let used = 42;',
  });
  check(
    'replacement is a one-line diff',
    rep.proposal?.valid === true && rep.proposal.added === 1 && rep.proposal.removed === 1,
    `+${rep.proposal?.added}/-${rep.proposal?.removed}`
  );
  check('proposal carries the diff body', typeof rep.proposal?.diff === 'string' && rep.proposal.diff.includes('@@'), JSON.stringify(rep.proposal?.diff?.slice(0, 40)));

  // 3 — broken code must still be described, with a reason and valid=false.
  const bad = await propose({
    text,
    path: 'workspace/hello.matrix',
    regionStart: end,
    regionEnd: end,
    proposed: '\nfn broken( {\n',
  });
  check(
    'invalid snippet is reported, not applied',
    bad.proposal?.valid === false && Boolean(bad.proposal?.invalidReason),
    `valid=${bad.proposal?.valid} reason=${String(bad.proposal?.invalidReason).slice(0, 40)}`
  );

  // 4 — nothing to apply is an error.
  let emptyErr = null;
  try {
    await propose({ text, path: 'workspace/hello.matrix', regionStart: end, regionEnd: end, proposed: '   ' });
  } catch (err) {
    emptyErr = err.message;
  }
  check('empty snippet is refused', Boolean(emptyErr), emptyErr?.slice(0, 50) ?? 'no error');
} catch (err) {
  check('probe completed', false, err.message);
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
