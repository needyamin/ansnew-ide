/**
 * Live bridge test — the same-file edit path, over the real WebSocket.
 *
 * Needs a running bridge (`npm start`). It exercises exactly what the pane
 * sends when a chat reply is turned into an approval card: a fragment, a
 * baseline, and `locate: true`. No model is involved — `propose` is the trust
 * boundary and runs no inference — so this passes in a second and proves the
 * socket wiring, not just the pure functions.
 *
 *   node scripts/phase11/live-propose.mjs [http://127.0.0.1:5178]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASE = process.argv[2] || 'http://127.0.0.1:5178';
const WS_URL = BASE.replace(/^http/, 'ws') + '/ai';

const baseline = fs.readFileSync(path.join(ROOT, 'workspace', 'main.matrix'), 'utf8');

const cases = [
  {
    name: 'interface fragment',
    proposed: 'interface Greetable {\n    public fn greet(self) -> string { return "Hey, " + self.name; }\n}',
  },
  {
    name: 'nested method fragment',
    proposed: [
      '    public fn rank(self) -> string {',
      '        return match(self.score) {',
      '            92 => "gold",',
      '            _ => "bronze",',
      '        };',
      '    }',
    ].join('\n'),
  },
  {
    name: 'SEARCH/REPLACE',
    proposed: [
      '<<<<<<< SEARCH',
      '    println("fib sum: " + string(total));',
      '=======',
      '    println("fibonacci sum: " + string(total));',
      '>>>>>>> REPLACE',
    ].join('\n'),
  },
];

function propose(ws, id, proposed) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout for ${id}`)), 20000);
    const onMessage = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (String(msg.id) !== String(id)) return;
      // `accepted` only proves delivery — the answer is `done` or `error`.
      if (msg.type === 'token' || msg.type === 'accepted' || msg.type === 'note') return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      if (msg.type === 'error') reject(new Error(msg.message));
      else resolve(msg);
    };
    ws.on('message', onMessage);
    ws.send(
      JSON.stringify({
        type: 'propose',
        id,
        text: baseline,
        path: 'main.matrix',
        proposed,
        locate: true,
      })
    );
  });
}

const ws = new WebSocket(WS_URL);
let failed = 0;

await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
  setTimeout(() => reject(new Error(`cannot reach ${WS_URL}`)), 8000);
});

console.log(`live propose against ${WS_URL}`);
for (const [i, testCase] of cases.entries()) {
  try {
    const res = await propose(ws, `live-${i}`, testCase.proposed);
    const p = res.proposal;
    if (!p) throw new Error('no proposal returned');
    if (!p.valid) throw new Error(`compiler rejected it: ${p.invalidReason}`);
    if (p.regionEnd - p.regionStart >= baseline.length) throw new Error('region spans the whole file');
    const rebuilt = baseline.slice(0, p.regionStart) + p.proposed + baseline.slice(p.regionEnd);
    if (rebuilt !== baseline && p.proposed.trim() === '') throw new Error('empty replacement');
    console.log(`  ok    ${testCase.name} — ${p.strategy}, +${p.added}/-${p.removed}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL  ${testCase.name}: ${err.message}`);
  }
}

ws.close();
process.exit(failed ? 1 : 0);
