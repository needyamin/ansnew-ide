/**
 * Live agent test — one instruction, a verified multi-file change.
 *
 * Sets up a project where a file imports a symbol that is not exported, then
 * asks for the import to be made to compile. A correct agent turn edits the
 * *module* (adding `public`), not the importer. The result is checked by the
 * compiler before it is offered, exactly as the pane does it.
 *
 *   node scripts/phase11/live-agent.mjs [http://127.0.0.1:5178]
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

const libPath = '_agent_lib.matrix';
const mainPath = '_agent_main.matrix';
const libSource = 'fn add(a: int, b: int) -> int {\n    return a + b;\n}\n';
const mainSource = 'import { add } from "_agent_lib";\n\nfn main() {\n    println(string(add(2, 3)));\n    return 0;\n}\n';

fs.writeFileSync(path.join(WORKSPACE, libPath), libSource, 'utf8');
fs.writeFileSync(path.join(WORKSPACE, mainPath), mainSource, 'utf8');
const cleanup = () => {
  for (const p of [libPath, mainPath]) {
    try {
      fs.rmSync(path.join(WORKSPACE, p), { force: true });
    } catch {
      /* best effort */
    }
  }
};

const ws = new WebSocket(WS_URL);
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
  setTimeout(() => reject(new Error(`cannot reach ${WS_URL}`)), 8000);
});

const id = 'live-agent';
const started = Date.now();
let lastStatus = '';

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
    type: 'agent',
    id,
    instruction: `The program in ${mainPath} does not compile because it imports "add" from ${libPath}, which is not exported. Make the import compile by changing the module, not the importer.`,
    path: mainPath,
    text: mainSource,
  })
);

try {
  const res = await done;
  console.log(`  answered in ${Math.round((Date.now() - started) / 1000)}s`);
  const proposals = res.proposals ?? [];
  if (!proposals.length) {
    console.log('--- RAW REPLY ---');
    console.log(String(res.text ?? '').slice(0, 1200));
    throw new Error('the agent proposed no file changes');
  }
  for (const p of proposals) {
    const verdict = p.error
      ? `skipped — ${p.error}`
      : `${p.strategy}, +${p.added}/-${p.removed}, ${p.valid ? 'parses' : 'FAILED'}${
          p.semantic ? `, check: ${p.semantic.code}` : ''
        }`;
    console.log(`  ${p.path}: ${verdict}`);
  }

  // What the mechanism guarantees: every section was patched and compiled.
  const patched = proposals.filter((p) => !p.error);
  if (!patched.length) throw new Error('no proposal could be patched');
  const unchecked = patched.find((p) => typeof p.valid !== 'boolean' || !p.strategy);
  if (unchecked) throw new Error(`${unchecked.path} was never compiler-checked`);
  console.log('  ok    every proposed file was patched and compiler-checked');

  // What the compiler guarantees: the fix it asked for is on offer. This is
  // the part that no longer depends on the model choosing the right file.
  const fix = proposals.find((p) => p.strategy === 'compiler-fix' && p.path === libPath);
  if (!fix) {
    throw new Error(`no compiler-directed fix for ${libPath} — the module case is not guaranteed`);
  }
  if (!fix.valid) throw new Error(`the compiler-directed fix does not compile: ${fix.invalidReason}`);
  if (!/public\s+fn\s+add/.test(fix.proposed)) {
    throw new Error(`the compiler-directed fix did not export add: ${JSON.stringify(fix.proposed)}`);
  }
  console.log('  ok    a compiler-directed fix exports add in the module it named');

  // What the model chose is reported, not asserted: at 1.5 B parameters the
  // file-selection step is the weakest link, and a probe that hides that would
  // be worse than one that says so.
  const modelFiles = proposals.filter((p) => p.strategy !== 'compiler-fix').map((p) => p.path);
  const lib = proposals.find((p) => p.strategy !== 'compiler-fix' && p.path === libPath);
  if (lib && lib.valid && /public\s+fn\s+add/.test(lib.proposed)) {
    console.log('  ok    the model edited the module, as the task asked');
  } else {
    console.log(`  note  the model edited ${modelFiles.join(', ') || 'nothing'} instead of ${libPath}`);
    console.log('        (its card is still compiler-checked and still needs approval)');
  }
  cleanup();
  ws.close();
  process.exit(0);
} catch (err) {
  console.log(`  FAIL  ${err.message}`);
  cleanup();
  ws.close();
  process.exit(1);
}
