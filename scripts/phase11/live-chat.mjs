/**
 * Live chat test — the colibri (ternary-bonsai) path with module grounding.
 *
 * Asks a question that cannot be answered without the new module context:
 * a file imports a symbol that the imported module does not export. The answer
 * is only right if the model was told that imported symbols must be `public`.
 *
 * Slow by nature (colibri cold start can pass 100 s, then ~16 tok/s), so this is
 * a manual check, not part of the gating suite:
 *
 *   node scripts/phase11/live-chat.mjs [http://127.0.0.1:5178]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BASE = process.argv[2] || 'http://127.0.0.1:5178';
const WS_URL = BASE.replace(/^http/, 'ws') + '/ai';

const filePath = '_live_main.matrix';
const libPath = '_live_lib.matrix';
const WORKSPACE = path.join(ROOT, 'workspace');
const libSource = '// fixture for the live chat test\nfn helper() -> int {\n    return 7;\n}\n';
const mainSource = 'import { helper } from "_live_lib";\n\nfn main() {\n    println(string(helper()));\n    return 0;\n}\n';

// The fixture is written here and removed at the end, so the workspace is left
// exactly as it was found.
fs.writeFileSync(path.join(WORKSPACE, libPath), libSource, 'utf8');
fs.writeFileSync(path.join(WORKSPACE, filePath), mainSource, 'utf8');
const cleanup = () => {
  for (const p of [filePath, libPath]) {
    try {
      fs.rmSync(path.join(WORKSPACE, p), { force: true });
    } catch {
      /* best effort */
    }
  }
};

const text = mainSource;

const ws = new WebSocket(WS_URL);
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
  setTimeout(() => reject(new Error(`cannot reach ${WS_URL}`)), 8000);
});

const id = 'live-chat';
const started = Date.now();
let lastStatus = '';
let answer = '';

const done = new Promise((resolve, reject) => {
  const timer = setTimeout(
    () => reject(new Error(`no answer after ${Math.round((Date.now() - started) / 1000)}s`)),
    600000
  );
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
    if (msg.type === 'token') {
      answer += msg.data ?? '';
      return;
    }
    if (msg.type === 'accepted' || msg.type === 'note') return;
    clearTimeout(timer);
    if (msg.type === 'error') reject(new Error(msg.message));
    else resolve(msg);
  });
});

ws.send(
  JSON.stringify({
    type: 'chat',
    id,
    message: `This file does not compile. In one sentence, what is wrong and what is the fix?`,
    path: filePath,
    text,
    project: true,
  })
);

try {
  const res = await done;
  const final = String(res.text ?? answer);
  console.log(`  answered in ${Math.round((Date.now() - started) / 1000)}s`);
  console.log(`  model: ${res.genTokens ?? '?'} tokens`);
  console.log('--- ANSWER ---');
  console.log(final.slice(0, 800));
  const lower = final.toLowerCase();
  if (!lower.includes('public')) {
    console.log('  FAIL  the answer did not mention `public` — module grounding did not reach the model');
    cleanup();
    ws.close();
    process.exit(1);
  }
  console.log('  ok    the answer names the public-export rule');
  cleanup();
  ws.close();
  process.exit(0);
} catch (err) {
  console.log(`  FAIL  ${err.message}`);
  cleanup();
  ws.close();
  process.exit(1);
}
