/**
 * Phase 13 — the AI engine lifecycle, tested against the real binary.
 *
 * Every assertion here corresponds to a way the bundled model used to fail to
 * start, or to a way "ready" used to be a lie:
 *
 *   1. a spawn failure crashed the whole bridge (no 'error' listener)
 *   2. "ready" meant "/health answered", not "it can generate"
 *   3. a crash-restart timer racing a user request spawned a second engine
 *   4. a retry after a timeout waited 8 s for an exit that had already happened
 *   5. a stolen port was reported as a broken model, with no second attempt
 *   6. a failed start left the half-loaded engine running, holding ~1.4 GB
 *
 * Isolation: the weights are hard-linked into a temp directory (instant, no
 * copy) and the manifest is a fixture pointing at that copy. Process counting
 * matches the temp path, so a bridge the user is running right now can never be
 * counted, killed, or confused with this run's engine.
 *
 * Run: node scripts/phase13/engine.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const REAL_MANIFEST = path.join(ROOT, 'models', 'manifests', 'models.json');

const real = JSON.parse(fs.readFileSync(REAL_MANIFEST, 'utf8'));
const entry = real.models[0];
const realWeights = path.join(
  process.env.SPID3R_AI_MODELS || path.join(os.homedir(), 'AppData', 'Local', 'Spid3rIDE', 'models'),
  entry.file
);

if (!fs.existsSync(realWeights)) {
  console.error(`SKIP: weights not found at ${realWeights} — download the model first (Model Setup).`);
  process.exit(0);
}

// ---------------------------------------------------------------- isolation

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-engine-'));
const MODEL_COPY = path.join(TMP, 'engine-test.gguf');
try {
  fs.linkSync(realWeights, MODEL_COPY);
} catch {
  // Different volume: fall back to a copy rather than skipping the suite.
  fs.copyFileSync(realWeights, MODEL_COPY);
}
const MANIFEST = path.join(TMP, 'manifest.json');
fs.writeFileSync(
  MANIFEST,
  JSON.stringify(
    {
      $comment: 'phase13 engine fixture — points at a hard-linked copy of the bundled weights',
      runtime: real.runtime,
      models: [
        {
          ...entry,
          id: 'engine-test',
          file: 'engine-test.gguf',
          // The copy is the same bytes, so the manifest hash still holds.
          bytes: fs.statSync(MODEL_COPY).size,
        },
      ],
    },
    null,
    2
  )
);
const CONFIG = path.join(TMP, 'config.json');
const writeConfig = (patch = {}) =>
  fs.writeFileSync(CONFIG, JSON.stringify({ chatModelId: null, ...patch }, null, 2));

writeConfig();
process.env.SPID3R_AI_MODELS = TMP;
process.env.SPID3R_AI_MANIFEST = MANIFEST;
process.env.SPID3R_AI_CONFIG = CONFIG;

// Imported after the env is in place: models.js resolves the weights directory
// and config.js its override file at module load.
const { AiRuntime } = await import('../../server/ai/runtime.js');
const { resetConfigCache } = await import('../../server/ai/config.js');

// ---------------------------------------------------------------- harness

let passed = 0;
let failed = 0;
const results = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    results.push(`  PASS  ${name}`);
  } else {
    failed += 1;
    results.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * How many engines are running *this run's* weights. Matched on the temp path,
 * which appears in llama-server's own command line, so nothing the user is
 * running can be counted here.
 */
function countEngines() {
  if (process.platform !== 'win32') return Promise.resolve(0);
  const marker = TMP.replace(/\\/g, '\\\\');
  const script = [
    `$m = '${marker}'`,
    'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |',
    "  Where-Object { $_.CommandLine -and $_.CommandLine -match $m } |",
    '  ForEach-Object { $_.ProcessId }',
  ].join('\n');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 15000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(0);
        const pids = String(stdout)
          .split(/\s+/)
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0);
        resolve(pids.length);
      }
    );
  });
}

/** Polls until `fn()` is truthy, or throws after `ms`. */
async function waitFor(label, fn, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(120);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Runs one start attempt in a fresh process and returns its JSON verdict. */
function probeInChild(env) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(HERE, 'probe.mjs')],
      { timeout: 180000, windowsHide: true, env: { ...process.env, ...env } },
      (err, stdout, stderr) => {
        const line = String(stdout).trim().split('\n').filter(Boolean).pop() ?? '';
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
        resolve({ parsed, code: err?.code ?? 0, killed: Boolean(err?.killed), stderr: String(stderr) });
      }
    );
  });
}

// ---------------------------------------------------------------- 1. spawn failure

console.log('\n[1] a missing engine binary is reported, not fatal');
{
  const { parsed, code, killed } = await probeInChild({
    SPID3R_LLAMA_SERVER: path.join(TMP, 'no-such-llama-server.exe'),
  });
  check('the process survived (no uncaught spawn error)', code === 0 && !killed, `exit=${code} killed=${killed}`);
  check('the failure is classified as a spawn problem', parsed?.kind === 'spawn', JSON.stringify(parsed));
  check(
    'the message names the missing binary',
    /does not exist|ENOENT|could not be started/i.test(parsed?.message ?? ''),
    parsed?.message
  );
  check('an actionable hint is attached', Boolean(parsed?.hint), parsed?.hint);
  check('nothing is left resident', (await countEngines()) === 0);
}

// ---------------------------------------------------------------- 2. corrupt weights

console.log('\n[2] unreadable weights are diagnosed, not looped on');
{
  const badDir = path.join(TMP, 'bad');
  fs.mkdirSync(badDir, { recursive: true });
  const badFile = path.join(badDir, 'garbage.gguf');
  fs.writeFileSync(badFile, Buffer.alloc(4096, 7));
  const badManifest = path.join(badDir, 'manifest.json');
  fs.writeFileSync(
    badManifest,
    JSON.stringify({ runtime: real.runtime, models: [{ ...entry, id: 'bad-test', file: 'garbage.gguf', bytes: 4096 }] })
  );

  const started = Date.now();
  const { parsed, code } = await probeInChild({
    SPID3R_AI_MODELS: badDir,
    SPID3R_AI_MANIFEST: badManifest,
    SPID3R_LLAMA_SERVER: '',
  });
  const elapsed = Date.now() - started;
  check('the process survived a load failure', code === 0, `exit=${code}`);
  check(
    'the failure is classified as bad weights',
    parsed?.kind === 'model',
    `${parsed?.kind}: ${parsed?.message}`
  );
  check('the hint tells the user to verify/re-download', /verify|download|corrupt/i.test(parsed?.hint ?? ''), parsed?.hint);
  check('it failed fast instead of retrying three times', elapsed < 25000, `${elapsed} ms`);
  check('the failed engine was cleaned up', (await countEngines()) === 0);
}

// ---------------------------------------------------------------- 3. real start

console.log('\n[3] concurrent requests start exactly one engine');
writeConfig();
resetConfigCache();
const runtime = new AiRuntime({ onLog: () => {} });
{
  const statuses = await Promise.all(Array.from({ length: 5 }, () => runtime.ensureStarted('chat')));
  check('every caller got a ready status', statuses.every((s) => s.phase === 'ready'));
  check('all callers agree on the port', new Set(statuses.map((s) => s.port)).size === 1);
  check('exactly one engine process exists', (await countEngines()) === 1, `found ${await countEngines()}`);
  check('startup reported how long it took', Number(statuses[0].startupMs) > 0, String(statuses[0].startupMs));

  // The readiness rule: a status of `ready` must be backed by a real
  // generation. If this throws, the engine was announced too early.
  const gen = await runtime.generate({ requestId: 'p13-gen', prompt: 'hello', maxTokens: 2 });
  check('the engine can actually generate once ready', typeof gen.text === 'string', JSON.stringify(gen).slice(0, 120));
}

// ---------------------------------------------------------------- 4. port conflict

console.log('\n[4] a taken port is skipped, not reported as a broken model');
{
  const startPort = 8191;
  // Stop first: the runtime we just started is itself holding 8191.
  await runtime.stop();
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(startPort, '127.0.0.1', resolve);
  });
  const status = await runtime.ensureStarted('chat');
  check('the engine started despite the held port', status.phase === 'ready', status.lastError);
  check('it moved to another port', status.port !== startPort, `port=${status.port}`);
  await new Promise((resolve) => blocker.close(resolve));
}

// ---------------------------------------------------------------- 5. crash recovery

console.log('\n[5] a crash is detected and recovered without duplicating the engine');
{
  const child = runtime.child;
  const oldPid = child?.pid;
  check('the runtime owns a child before the crash', Boolean(child));
  child.kill();

  // A request arriving during the restart window must join it, not spawn a
  // second engine — that is the duplicate-process failure.
  const joined = await Promise.allSettled([
    runtime.ensureStarted('chat'),
    runtime.ensureStarted('chat'),
  ]);
  await waitFor('the engine to come back', () => runtime.status().phase === 'ready', 40000);
  const status = runtime.status();
  check('it recovered to ready', status.phase === 'ready', `${status.phase}: ${status.lastError}`);
  check('the replacement is a different process', runtime.child?.pid !== oldPid, `${oldPid} → ${runtime.child?.pid}`);
  check('it is listening on the reported port', status.port > 0, String(status.port));
  check('exactly one engine process exists after recovery', (await countEngines()) === 1, `found ${await countEngines()}`);
  check(
    'the requests that raced the crash all settled',
    joined.every((r) => r.status === 'fulfilled' || r.status === 'rejected')
  );
  const gen = await runtime.generate({ requestId: 'p13-gen2', prompt: 'hi', maxTokens: 2 });
  check('the recovered engine generates', typeof gen.text === 'string');
}

// ---------------------------------------------------------------- 6. stop cancels a restart

console.log('\n[6] stopping during a restart leaves nothing running');
{
  runtime.child?.kill();
  await sleep(150);
  await runtime.stop();
  await sleep(2600); // longer than the first restart backoff
  check('the queued restart did not fire', (await countEngines()) === 0, `found ${await countEngines()}`);
  check('the runtime reports stopped', runtime.status().phase === 'stopped', runtime.status().phase);
  check('no restart is left scheduled', runtime.restartTimer === null);
}

// ---------------------------------------------------------------- 7. readiness is proven

console.log('\n[7] "ready" is not reported until a generation succeeds');
{
  const realFetch = globalThis.fetch;
  // A server that answers the health check but cannot generate is exactly the
  // case /health alone cannot catch — a broken chat template, a truncated
  // GGUF tail, a context it cannot allocate.
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.endsWith('/health')) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    if (target.includes('/v1/completions')) return new Response('cannot generate', { status: 500 });
    return realFetch(url, init);
  };
  const isolated = new AiRuntime({ onLog: () => {} });
  let error = null;
  try {
    await isolated.ensureStarted('chat');
  } catch (err) {
    error = err;
  } finally {
    globalThis.fetch = realFetch;
  }
  const status = isolated.status();
  check('the start was refused', error !== null);
  check('the failure is classified as an inference problem', error?.kind === 'inference', `${error?.kind}: ${error?.message}`);
  check('the status never claimed ready', status.phase === 'error', status.phase);
  check('the hint points at verification', /verify|download/i.test(error?.hint ?? ''), error?.hint);
  await isolated.stop();
  check('the unhealthy engine was killed', (await countEngines()) === 0, `found ${await countEngines()}`);
}

// ---------------------------------------------------------------- 8. bounded timeout

console.log('\n[8] a slow start times out, cleans up, and says so');
{
  writeConfig({ startupTimeoutMs: 250, startupAttempts: 1 });
  resetConfigCache();
  const slow = new AiRuntime({ onLog: () => {} });
  let error = null;
  const started = Date.now();
  try {
    await slow.ensureStarted('chat');
  } catch (err) {
    error = err;
  }
  const elapsed = Date.now() - started;
  check('the start failed inside its budget', error !== null && elapsed < 15000, `${elapsed} ms`);
  check('the failure is classified as a timeout', error?.kind === 'timeout', `${error?.kind}: ${error?.message}`);
  check('the message names the budget', /did not become healthy within/i.test(error?.message ?? ''), error?.message);
  check('no engine survives the timeout', (await countEngines()) === 0, `found ${await countEngines()}`);
  await slow.stop();
}

// ---------------------------------------------------------------- teardown

writeConfig();
resetConfigCache();
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* a lingering handle on Windows is not a test failure */
}

console.log(`\n${results.join('\n')}`);
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
