/**
 * Live model test — the full edit chain with a real inference server.
 *
 *   instruction → model → SEARCH/REPLACE → patch engine → spid3r check
 *
 * Not part of the gating suite (it needs weights, RAM and a few minutes), but
 * it is the only test that proves the chain end to end. Run it with a bridge
 * up:
 *
 *   node scripts/phase11/live-generate.mjs [http://127.0.0.1:5178]
 *
 * Exit code 0 means the model produced a change the compiler accepted.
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

const ws = new WebSocket(WS_URL);
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
  setTimeout(() => reject(new Error(`cannot reach ${WS_URL}`)), 8000);
});

const id = 'live-generate';
const started = Date.now();
let lastStatus = '';

const done = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no answer after ${Math.round((Date.now() - started) / 1000)}s`)), 600000);
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'status' && msg.status) {
      const line = `${msg.status.phase}${msg.status.model ? ` · ${msg.status.model.id}` : ''}`;
      if (line !== lastStatus) {
        lastStatus = line;
        console.log(`  … ${line}`);
      }
      return;
    }
    if (String(msg.id) !== id) return;
    if (msg.type === 'token' || msg.type === 'accepted' || msg.type === 'note') {
      if (msg.type === 'note') console.log(`  note: ${msg.message}`);
      return;
    }
    clearTimeout(timer);
    if (msg.type === 'error') reject(new Error(msg.message));
    else resolve(msg);
  });
});

ws.send(
  JSON.stringify({
    type: 'generate',
    id,
    text: baseline,
    path: 'main.matrix',
    instruction: 'In fn main, change the line that prints "fib sum:" so it prints "fibonacci sum:" instead. Change nothing else.',
    project: true,
  })
);

try {
  const res = await done;
  const p = res.proposal;
  console.log(`  answered in ${Math.round((Date.now() - started) / 1000)}s`);
  // Keep the last reply for offline analysis — model behaviour is the variable.
  try {
    fs.writeFileSync(path.join(HERE, '.last-reply.txt'), String(res.text ?? ''), 'utf8');
  } catch {
    /* best effort */
  }
  if (!p) {
    console.log('--- RAW REPLY ---');
    console.log(String(res.text ?? '').slice(0, 1500));
    throw new Error(res.note || 'no proposal returned');
  }
  console.log(`  strategy: ${p.strategy}${p.repaired ? ' (repaired)' : ''}`);
  console.log(`  diff: +${p.added}/-${p.removed}`);
  console.log(`  compiler: ${p.valid ? 'parses' : `FAILED ${p.invalidReason}`}`);
  if (!p.valid) throw new Error('the compiler rejected the change');
  if (p.regionEnd - p.regionStart >= baseline.length) {
    console.log(`  span: [${p.regionStart},${p.regionEnd}] of ${baseline.length}`);
    console.log('--- RAW REPLY ---');
    console.log(String(res.text ?? '').slice(0, 1200));
    console.log('--- DIFF HEAD ---');
    console.log(String(p.diff ?? '').slice(0, 600));
    throw new Error('the proposal spans the whole file');
  }
  const rebuilt = baseline.slice(0, p.regionStart) + p.proposed + baseline.slice(p.regionEnd);
  if (rebuilt === baseline) {
    console.log('--- RAW REPLY ---');
    console.log(String(res.text ?? '').slice(0, 1500));
    throw new Error('the proposal changed nothing');
  }
  console.log('  ok    live generate produced an applicable, compiling edit');
  console.log('--- DIFF ---');
  console.log(String(p.diff ?? '').slice(0, 2000));
  ws.close();
  process.exit(0);
} catch (err) {
  console.log(`  FAIL  ${err.message}`);
  ws.close();
  process.exit(1);
}
