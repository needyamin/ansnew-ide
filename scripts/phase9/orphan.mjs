/**
 * Phase 9, scenario 5 helper — the exact code path `process.on('exit')` runs,
 * exercised in a process that is still alive so the result is observable.
 *
 * Why a separate script: the test driver kills bridges with TerminateProcess,
 * and Windows does not run 'exit' handlers for that (recorded as a residual in
 * plan §14 Phase 9). What CAN be verified end to end is that the shutdown code
 * — the same function every graceful exit path calls — takes the inference
 * server with it. bridge.js's signal wiring (SIGINT/SIGHUP/SIGBREAK → this
 * same function) is asserted statically by the parent test.
 */
import { execFileSync } from 'node:child_process';
import { AiRuntime } from '../../server/ai/runtime.js';

// The persisted chat preference decides WHICH engine starts, so the count has
// to track that backend — counting llama-server.exe while the preference
// resolved to the colibri entry measured a process that was never spawned and
// "during > before" could never become true.
const ENGINE_IMAGE = { 'llama-server': 'llama-server.exe', colibri: 'qwen36.exe' };

function processCount(image) {
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return out.split('\n').filter((l) => new RegExp(image.replace('.', '\\.'), 'i').test(l)).length;
  } catch {
    return -1;
  }
}

const beforeByImage = { 'llama-server.exe': processCount('llama-server.exe'), 'qwen36.exe': processCount('qwen36.exe') };
const runtime = new AiRuntime({ onLog: (msg) => process.stderr.write(`[orphan] ${msg}\n`) });
let before = 0;
let during = 0;
let ok = false;
let detail = '';
let image = 'llama-server.exe';

try {
  await runtime.ensureStarted('chat');
  image = ENGINE_IMAGE[runtime.status().backend] ?? 'llama-server.exe';
  before = beforeByImage[image];
  // Wait for the OS to actually show the child before judging the count.
  const deadline = Date.now() + 60000;
  let ticks = 0;
  while (Date.now() < deadline) {
    during = processCount(image);
    ticks++;
    if (during > before) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  process.stderr.write(`[orphan] growth loop: image=${image} ticks=${ticks} during=${during}\n`);

  // The same call every graceful exit path makes.
  runtime.shutdown();

  const deadline2 = Date.now() + 10000;
  let after = during;
  while (Date.now() < deadline2) {
    after = processCount(image);
    if (after <= before) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  ok = during > before && after <= before;
  detail = `backend=${runtime.status().backend} image=${image} before=${before} during=${during} after=${after}`;
} catch (err) {
  detail = err.message;
  runtime.shutdown();
}

console.log(JSON.stringify({ ok, detail, before, during }));
process.exit(ok ? 0 : 1);
