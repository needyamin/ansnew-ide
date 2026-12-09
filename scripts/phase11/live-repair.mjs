/**
 * Live repair test — the E1027 case, end to end against a running bridge.
 *
 * The candidate is exactly the failure users saw: a call statement missing its
 * semicolon, followed by `if`. The compiler reports "expected ';' after
 * expression, found keyword 'if'" — on the line AFTER the mistake.
 *
 * What is asserted:
 *   1. the reply is a compiling proposal, without any model round-trip
 *      (the deterministic repair must answer before the model even starts),
 *   2. the semicolon landed on the correct line.
 *
 *   node scripts/phase11/live-repair.mjs [http://127.0.0.1:5178]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASE = process.argv[2] || 'http://127.0.0.1:5178';
const WS_URL = BASE.replace(/^http/, 'ws') + '/ai';
const WORKSPACE = path.join(ROOT, 'workspace');

const filePath = '_repair_semi.matrix';
// Baseline compiles. The candidate is the model's answer with the semicolon
// dropped from the `println` line — the classic E1027.
const baseline = 'fn main() {\n    let n = 2;\n    println(string(n));\n    return 0;\n}\n';
const candidate =
  'fn main() {\n    let n = 2;\n    println(string(n))\n    if n > 0 {\n        println("pos");\n    }\n    return 0;\n}\n';

fs.writeFileSync(path.join(WORKSPACE, filePath), candidate, 'utf8');
const cleanup = () => {
  try {
    fs.rmSync(path.join(WORKSPACE, filePath), { force: true });
  } catch {
    /* best effort */
  }
};

const ws = new WebSocket(WS_URL);
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
  setTimeout(() => reject(new Error(`cannot reach ${WS_URL}`)), 8000);
});

const id = 'live-repair';
const started = Date.now();
let sawModelStart = false;

const done = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no answer after 120s')), 120000);
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'status' && msg.status) {
      // Model lifecycle frames only appear when inference is involved; their
      // absence is part of what this probe asserts.
      if (msg.status.phase && msg.status.phase !== 'ready') sawModelStart = true;
      console.log(`  … ${msg.status.phase}`);
      return;
    }
    if (String(msg.id) !== id) return;
    if (msg.type === 'token' || msg.type === 'accepted' || msg.type === 'note') return;
    clearTimeout(timer);
    if (msg.type === 'error') reject(new Error(msg.message));
    else resolve(msg);
  });
});

ws.send(
  JSON.stringify({
    type: 'repair',
    id,
    path: filePath,
    text: baseline,
    code: candidate,
    candidate,
    diagnostic: {
      code: 'E1027',
      phase: 'parser',
      message: "expected ';' after expression, found keyword 'if'",
      line: 4,
      col: 5,
    },
    instruction: 'fix the compile error',
  })
);

try {
  const res = await done;
  const ms = Date.now() - started;
  console.log(`  answered in ${ms} ms`);
  const p = res.proposal;
  if (!p) throw new Error('no proposal returned');
  if (!p.valid) throw new Error(`the proposal does not compile: ${p.invalidReason}`);
  if (p.strategy !== 'compiler-fix') {
    throw new Error(`the deterministic repair did not answer — strategy was ${p.strategy}`);
  }
  // The repair runs before the inference engine is asked to start, so a
  // punctuation fix must not boot a multi-gigabyte model.
  if (sawModelStart) throw new Error('the model engine was started for a fix the compiler could make alone');
  console.log(`  ${p.path}: ${p.strategy}, +${p.added}/-${p.removed}, parses, no model round-trip`);
  console.log('--- DIFF ---');
  console.log(p.diff);
  const full = String(res.candidate ?? '');
  if (!full) throw new Error('the done frame carried no candidate to verify');
  if (!/println\(string\(n\)\);/.test(full)) {
    throw new Error(`the semicolon did not land on the println line:\n${full}`);
  }
  if (!/if n > 0 \{/.test(full)) {
    throw new Error('the repaired candidate lost the model\'s own change');
  }
  console.log('  ok    the missing semicolon was repaired deterministically and compiles');
  cleanup();
  ws.close();
  process.exit(0);
} catch (err) {
  console.log(`  FAIL  ${err.message}`);
  cleanup();
  ws.close();
  process.exit(1);
}
