/**
 * Bridge fault-injection harness — deterministic, headless, self-cleaning.
 *
 * Each scenario reproduces one way the IDE used to report
 * "AI request timed out — the bridge is not running" (src/lib/ai.ts) while the
 * bridge was, in fact, running. The point is to prove a root cause and then
 * prove the fix, not to smoke-test the happy path.
 *
 * Design rules:
 *   - every bridge this file starts runs on a DEDICATED port (default 5199), so
 *     a developer's real bridge on 5178 is never touched;
 *   - the model manifest points at a deliberately MISSING weight file, so an
 *     engine start fails fast and no 1.4 GB llama-server is ever spawned
 *     (scenario E, which needs a real crash, is opt-in);
 *   - every child is killed in a `finally`, including its tree on Windows;
 *   - each scenario prints PASS/FAIL with the observed evidence.
 *
 * Run: node scripts/diag/bridge-fault.mjs
 * Opt-in heavy scenario: SPID3R_DIAG_LOAD=1 node scripts/diag/bridge-fault.mjs
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const HOST = '127.0.0.1';
const PORT = Number(process.env.SPID3R_DIAG_PORT || 5199);
const BASE = `http://${HOST}:${PORT}`;
const IS_WIN = process.platform === 'win32';
const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const lines = [];
const check = (name, cond, detail = '') => {
  if (cond) {
    passed += 1;
    lines.push(`  PASS  ${name}`);
  } else {
    failed += 1;
    lines.push(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && detail ? ` — ${detail}` : ''}`);
};

// ---------------------------------------------------------------- fixtures

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-diag-'));
const MODELS = path.join(TMP, 'models');
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(MODELS, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });

/**
 * A manifest whose one model is not on disk. `modelForTask` therefore returns
 * null and `ensureStarted` fails immediately — which is exactly what makes the
 * delivery-ordering test (D) cheap: the request is accepted, then fails, with
 * no engine spawn in between.
 */
const MISSING_MANIFEST = path.join(TMP, 'manifest-missing.json');
fs.writeFileSync(
  MISSING_MANIFEST,
  JSON.stringify({
    $comment: 'bridge-fault fixture — weights are intentionally absent',
    runtime: 'llama-server',
    models: [
      {
        id: 'diag-missing',
        task: 'chat',
        tasks: ['chat', 'code', 'completion'],
        file: 'absent.gguf',
        bytes: 1024,
        sha256: '0'.repeat(64),
        license: 'test',
        contextTokens: 4096,
      },
    ],
  })
);
const CONFIG = path.join(TMP, 'config.json');
fs.writeFileSync(CONFIG, JSON.stringify({ chatModelId: null, startupTimeoutMs: 2500, startupAttempts: 1 }));

// A synthetic workspace for the event-loop test (F): many directories that are
// traversed but contribute no index entry, so `walk` does a lot of async fs work.
{
  for (let d = 0; d < 300; d += 1) {
    const dir = path.join(WORKSPACE, `pkg${d}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a source file\n');
  }
  for (let f = 0; f < 40; f += 1) {
    fs.writeFileSync(path.join(WORKSPACE, `mod${f}.matrix`), `fn f${f}() { return ${f}; }\n`);
  }
}

const baseEnv = {
  ...process.env,
  PORT: String(PORT),
  HOST,
  SPID3R_WORKSPACE: WORKSPACE,
  SPID3R_AI_MODELS: MODELS,
  SPID3R_AI_MANIFEST: MISSING_MANIFEST,
  SPID3R_AI_CONFIG: CONFIG,
  SPID3R_NO_WARM: '1',
};

// ---------------------------------------------------------------- helpers

const children = new Set();

function startBridge(extraEnv = {}) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'bridge.js')], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...baseEnv, ...extraEnv },
  });
  children.add(proc);
  const log = [];
  const onData = (d) => {
    for (const l of d.toString().split(/\r?\n/)) if (l.trim()) log.push(l.trim());
    if (log.length > 400) log.splice(0, log.length - 400);
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  let exited = false;
  proc.on('exit', () => {
    exited = true;
  });
  return {
    proc,
    log: () => log.join('\n'),
    exited: () => exited,
    waitExit: (ms = 15000) =>
      new Promise((resolve) => {
        if (exited) return resolve({ code: proc.exitCode, timedOut: false });
        const t = setTimeout(() => resolve({ code: null, timedOut: true }), ms);
        proc.once('exit', (code) => {
          clearTimeout(t);
          resolve({ code, timedOut: false });
        });
      }),
    stop: () => stopTree(proc),
  };
}

/** Kills a child and, on Windows, its whole tree (so no llama-server survives). */
function stopTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    children.delete(proc);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      children.delete(proc);
      resolve();
    };
    proc.once('exit', done);
    if (IS_WIN) {
      execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* gone */
      }
    }
    setTimeout(done, 4000);
  });
}

/** Waits for /api/info to answer with ok+pid. Resolves the body or throws. */
async function waitHealthy(ms = 20000) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/info`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const body = await res.json();
        if (body?.ok && body?.pid) return body;
        last = `bad body ${JSON.stringify(body).slice(0, 80)}`;
      } else last = `HTTP ${res.status}`;
    } catch (err) {
      last = String(err?.cause?.code || err.message);
    }
    await SLEEP(150);
  }
  throw new Error(`bridge did not become healthy: ${last}`);
}

async function portFree(ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const free = await new Promise((resolve) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(PORT, HOST, () => s.close(() => resolve(true)));
    });
    if (free) return true;
    await SLEEP(150);
  }
  return false;
}

function openAi(ms = 10000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`);
    const frames = [];
    const waiters = [];
    let closed = false;
    const timer = setTimeout(() => reject(new Error('ws open timeout')), ms);
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      frames.push(msg);
      for (const w of [...waiters]) {
        if (w.match(msg)) {
          waiters.splice(waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });
    ws.on('close', () => {
      closed = true;
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error('ws closed'));
      }
    });
    ws.on('error', () => {});
    ws.on('open', () => {
      clearTimeout(timer);
      resolve({
        send: (o) => {
          try {
            ws.send(JSON.stringify(o));
          } catch {
            /* closing */
          }
        },
        wait: (match, waitMs = 20000) =>
          new Promise((res, rej) => {
            const seen = frames.find(match);
            if (seen) return res(seen);
            if (closed) return rej(new Error('ws already closed'));
            const w = { match, resolve: res, reject: rej, timer: setTimeout(() => rej(new Error('frame timeout')), waitMs) };
            waiters.push(w);
          }),
        closed: () => closed,
        close: () => {
          try {
            ws.close();
          } catch {
            /* gone */
          }
        },
      });
    });
  });
}

const cleanup = async () => {
  for (const c of [...children]) await stopTree(c);
  try {
    await fsp.rm(TMP, { recursive: true, force: true });
  } catch {
    /* a lingering handle on Windows is not a test failure */
  }
};

// ---------------------------------------------------------------- scenarios

async function scenarioA() {
  console.log('\n[A] bridge hard-killed while a request is in flight');
  const bridge = startBridge();
  await waitHealthy();
  const ai = await openAi();
  ai.send({ type: 'chat', id: 'a1', message: 'hello' });
  const acked = await ai.wait((m) => m.type === 'accepted' && m.id === 'a1', 8000).catch(() => null);
  check('the request was acknowledged before the kill', Boolean(acked));

  // TerminateProcess: no exit handlers, no WS close frame from the server.
  await new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(bridge.proc.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
  });

  const closed = await (async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (ai.closed()) return true;
      await SLEEP(100);
    }
    return false;
  })();
  check('the client socket observes the death (no hang)', closed);
  ai.close();

  const freed = await portFree(8000);
  check('the port is released after the kill', freed);

  // Recovery: a fresh bridge on the same port must come up.
  const again = startBridge();
  let recovered = false;
  try {
    const info = await waitHealthy(20000);
    recovered = Boolean(info?.ok && info?.pid);
  } catch {
    recovered = false;
  }
  check('a replacement bridge starts on the same port', recovered);
  await again.stop();
  await SLEEP(300);
}

async function scenarioB() {
  console.log('\n[B] a second bridge is started while the first holds the port');
  const first = startBridge();
  const info = await waitHealthy();
  check('the first bridge owns the port', Boolean(info.pid));

  const second = startBridge();
  const exit = await second.waitExit(20000);
  check('the second instance exits instead of hanging', !exit.timedOut, `timedOut=${exit.timedOut}`);
  // The fixed contract: a duplicate defers to the healthy instance and exits 0.
  check('the second instance exits 0 (defers, does not fail)', exit.code === 0, `code=${exit.code}`);
  check(
    'the second instance says another bridge is already running',
    /already running|already served|another Spid3r|will exit/i.test(second.log()),
    second.log().split('\n').slice(-3).join(' | ')
  );

  // The first instance must be untouched — otherwise the IDE silently talks to
  // a stale build (the "old bridge serves the new renderer" failure).
  let still = null;
  try {
    still = await waitHealthy(5000);
  } catch {
    still = null;
  }
  check('the first bridge is still serving after the duplicate exits', still?.pid === info.pid, `${info.pid} → ${still?.pid}`);
  await second.stop();
  await first.stop();
  await SLEEP(300);
}

async function scenarioC() {
  console.log('\n[C] a wedged listener accepts TCP but never answers HTTP');
  // A listener that accepts and then goes silent — the shape of a hung bridge.
  const sockets = new Set();
  const wedged = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => {});
    // Never write a response.
  });
  await new Promise((resolve, reject) => {
    wedged.once('error', reject);
    wedged.listen(PORT, HOST, resolve);
  });

  // A wedged listener must not masquerade as a healthy bridge.
  let masquerade = false;
  try {
    const res = await fetch(`${BASE}/api/info`, { signal: AbortSignal.timeout(1500) });
    const body = await res.json().catch(() => null);
    masquerade = Boolean(res.ok && body?.ok && body?.pid);
  } catch {
    masquerade = false;
  }
  check('the wedged listener cannot answer /api/info as healthy', !masquerade);

  const bridge = startBridge();
  const exit = await bridge.waitExit(25000);
  check('the bridge refuses to start and exits (no silent wedge)', !exit.timedOut, `timedOut=${exit.timedOut}`);
  check('the exit is a failure (non-zero)', exit.code !== 0, `code=${exit.code}`);
  check(
    'the message names the held port / foreign occupant',
    /held by another process|already served|port .*in use|EADDRINUSE|cannot listen/i.test(bridge.log()),
    bridge.log().split('\n').slice(-3).join(' | ')
  );
  await bridge.stop();
  for (const s of sockets) {
    try {
      s.destroy();
    } catch {
      /* gone */
    }
  }
  await new Promise((resolve) => wedged.close(resolve));
  await SLEEP(300);
}

async function scenarioD() {
  console.log('\n[D] accepted is sent before the engine is ready (cold-start window)');
  const bridge = startBridge();
  await waitHealthy();
  const ai = await openAi();
  const t0 = Date.now();
  ai.send({ type: 'chat', id: 'd1', message: 'hello' });
  const acked = await ai.wait((m) => m.type === 'accepted' && m.id === 'd1', 8000).catch(() => null);
  const ackMs = Date.now() - t0;
  check('accepted arrives well inside the 8 s delivery window', Boolean(acked) && ackMs < 2000, `${ackMs} ms`);
  // The weights are absent, so the engine cannot start; the request must still
  // resolve with a named error rather than hanging. This proves `accepted` was
  // emitted before readiness, not after it.
  const terminal = await ai
    .wait((m) => (m.type === 'error' || m.type === 'done') && m.id === 'd1', 15000)
    .catch(() => null);
  check('the request resolves after being accepted (no silence)', Boolean(terminal), 'no terminal frame');
  check('the failure names the missing model', /no chat model|model found on disk|not running/i.test(terminal?.message ?? terminal?.text ?? ''), terminal?.message);
  ai.close();
  await bridge.stop();
  await SLEEP(300);
}

async function scenarioE() {
  console.log('\n[E] llama-server crash mid-generation (opt-in)');
  if (process.env.SPID3R_DIAG_LOAD !== '1') {
    lines.push('  SKIP  [E] set SPID3R_DIAG_LOAD=1 to run the real-engine crash test');
    console.log('SKIP  [E] set SPID3R_DIAG_LOAD=1 to run the real-engine crash test');
    return;
  }
  // This scenario needs the real weights; fall back to SKIP when absent.
  const realManifest = path.join(ROOT, 'models', 'manifests', 'models.json');
  const real = JSON.parse(fs.readFileSync(realManifest, 'utf8'));
  const realModels = process.env.SPID3R_AI_MODELS || path.join(os.homedir(), 'AppData', 'Local', 'Spid3rIDE', 'models');
  if (!fs.existsSync(path.join(realModels, real.models[0].file))) {
    lines.push('  SKIP  [E] real weights not found');
    console.log('SKIP  [E] real weights not found');
    return;
  }
  const bridge = startBridge({ SPID3R_AI_MANIFEST: realManifest, SPID3R_AI_MODELS: realModels });
  const info = await waitHealthy();
  const ai = await openAi();
  ai.send({ type: 'chat', id: 'e1', message: 'Count slowly from one to one hundred.' });
  await ai.wait((m) => m.type === 'accepted' && m.id === 'e1', 8000).catch(() => null);
  const firstToken = await ai.wait((m) => m.type === 'token' && m.id === 'e1', 90000).catch(() => null);
  check('the engine produced a first token before the crash', Boolean(firstToken));

  // Kill the llama-server child (parent = bridge pid), not the bridge.
  await new Promise((resolve) => {
    const ps = [
      `Get-CimInstance Win32_Process -Filter "name='llama-server.exe'" |`,
      `  Where-Object { $_.ParentProcessId -eq ${info.pid} } |`,
      `  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ].join('\n');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }, () => resolve());
  });

  const terminal = await ai
    .wait((m) => (m.type === 'error' || m.type === 'done') && m.id === 'e1', 90000)
    .catch(() => null);
  check('the in-flight request resolves after the engine dies (no hang)', Boolean(terminal), 'no terminal frame');
  // The bridge must survive and bring the engine back.
  let back = false;
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    try {
      const s = await (await fetch(`${BASE}/api/ai/status`, { signal: AbortSignal.timeout(2000) })).json();
      if (s?.status?.phase === 'ready') {
        back = true;
        break;
      }
    } catch {
      /* still recovering */
    }
    await SLEEP(500);
  }
  check('the bridge survives and the engine recovers', back);
  const alive = await fetch(`${BASE}/api/info`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
  check('the bridge is still alive', alive);
  ai.close();
  await bridge.stop();
  await SLEEP(300);
}

async function scenarioF() {
  console.log('\n[F] /api/info stays responsive while a project index runs');
  const bridge = startBridge();
  await waitHealthy();
  const ai = await openAi();

  // Warm the index cache, then time status probes while a fresh index runs.
  ai.send({ type: 'project' });
  await ai.wait((m) => m.type === 'project', 30000).catch(() => null);

  const latencies = [];
  ai.send({ type: 'project' }); // fresh walk (cache is 10 s; this is immediate, still exercises the path)
  for (let i = 0; i < 12; i += 1) {
    const t = Date.now();
    try {
      await fetch(`${BASE}/api/info`, { signal: AbortSignal.timeout(3000) });
    } catch {
      /* recorded below as a slow/failed probe */
    }
    latencies.push(Date.now() - t);
    await SLEEP(30);
  }
  const max = Math.max(...latencies);
  const p95 = latencies.slice().sort((a, b) => a - b)[Math.floor(latencies.length * 0.95)] ?? max;
  check('every status probe answered inside 1 s', max < 1000, `max=${max} ms, all=${latencies.join(',')}`);
  check('the p95 latency is low', p95 < 500, `p95=${p95} ms`);
  ai.close();
  await bridge.stop();
  await SLEEP(300);
}

// ---------------------------------------------------------------- run

const only = process.env.SPID3R_DIAG_ONLY; // e.g. "B" to run one scenario
const run = async (name, fn) => {
  if (only && !only.split(',').map((s) => s.trim().toUpperCase()).includes(name)) return;
  try {
    await fn();
  } catch (err) {
    failed += 1;
    lines.push(`  FAIL  [${name}] scenario threw — ${err.message}`);
    console.log(`FAIL  [${name}] scenario threw — ${err.message}`);
  }
};

try {
  console.log(`bridge-fault harness — port ${PORT}, tmp ${TMP}`);
  await run('A', scenarioA);
  await run('B', scenarioB);
  await run('C', scenarioC);
  await run('D', scenarioD);
  await run('E', scenarioE);
  await run('F', scenarioF);
} finally {
  await cleanup();
}

console.log(`\n${lines.join('\n')}`);
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
