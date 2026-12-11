/**
 * E2E driver — the single entry point for the browser acceptance suite.
 *
 *   node scripts/e2e/run.mjs all
 *   node scripts/e2e/run.mjs chat stop retry
 *
 * Why a driver instead of eight standalone scripts: this environment revokes
 * subprocess-spawn rights from a process whose parent shell has exited, and
 * the bridge owns the inference child. One driver, one bridge lifetime, proven
 * by a run token — the same rule scripts/run-verify.mjs follows.
 *
 * The driver also owns a tiny control server so a suite can kill and restart
 * the bridge it did not spawn. That is what makes the lifecycle test honest:
 * the bridge really dies, and the same page has to recover without a reload.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import WebSocket from 'ws';

const ROOT = process.cwd();
const HOST = '127.0.0.1';
const LOG = path.join(ROOT, 'shots', 'e2e-bridge.log');
const CONFIG = path.join(ROOT, '.tmp', 'e2e-config.json');
const SUITES = {
  'bridge-lifecycle': 'bridge-lifecycle.mjs',
  chat: 'chat.mjs',
  conversations: 'conversations.mjs',
  'edit-resend': 'edit-resend.mjs',
  stop: 'stop.mjs',
  retry: 'retry.mjs',
  'apply-undo-redo': 'apply-undo-redo.mjs',
  'long-content': 'long-content.mjs',
  'context-chips': 'context-chips.mjs',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const requested = process.argv.slice(2);
if (!requested.length) {
  console.error('usage: node scripts/e2e/run.mjs <suite|all> [...suite]');
  console.error(`suites: all, ${Object.keys(SUITES).join(', ')}`);
  process.exit(2);
}
const names = requested.includes('all') ? Object.keys(SUITES) : requested;
const unknown = names.filter((n) => !SUITES[n]);
if (unknown.length) {
  console.error(`unknown suite(s): ${unknown.join(', ')}`);
  process.exit(2);
}

// -------------------------------------------------------------------- port

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, HOST, () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function assertFree(port) {
  const answered = await fetch(`http://${HOST}:${port}/api/info`, { signal: AbortSignal.timeout(1200) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (answered) {
    throw new Error(
      `a bridge already answers on ${HOST}:${port}${answered.pid ? ` (pid ${answered.pid})` : ''} — ` +
        `stop it or pass E2E_PORT=<free port>`
    );
  }
}

const PORT = process.env.E2E_PORT ? Number(process.env.E2E_PORT) : await freePort();
if (process.env.E2E_PORT) {
  try {
    await assertFree(PORT);
  } catch (err) {
    console.error('DRIVER ERROR:', err.message);
    process.exit(1);
  }
}

fs.mkdirSync(path.dirname(LOG), { recursive: true });
fs.mkdirSync(path.dirname(CONFIG), { recursive: true });

/** Identifies the bridge this run started. */
const RUN_TOKEN = randomUUID();

// ------------------------------------------------------------------ bridge

let child = null;
let logStream = null;

function spawnBridge() {
  if (!logStream) logStream = fs.createWriteStream(LOG, { flags: 'a' });
  logStream.write(`\n===== bridge start ${new Date().toISOString()} port=${PORT} =====\n`);
  child = spawn(process.execPath, ['server/bridge.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(PORT),
      SPID3R_RUN_TOKEN: RUN_TOKEN,
      SPID3R_NO_WARM: '1',
      SPID3R_AI_CONFIG: CONFIG,
      SPID3R_NO_BROWSER: '1',
    },
  });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  const proc = child;
  proc.on('exit', () => {
    if (child === proc) child = null;
  });
}

async function fetchInfo(timeoutMs = 800) {
  try {
    const res = await fetch(`http://${HOST}:${PORT}/api/info`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const info = await res.json();
    return info?.runToken === RUN_TOKEN ? info : null;
  } catch {
    return null;
  }
}

async function waitInfo(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await fetchInfo();
    if (info) return info;
    await sleep(250);
  }
  throw new Error('bridge did not become ready within timeout');
}

/** Sends the graceful `stop` frame so a resident engine is not leaked. */
async function stopEngine() {
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    let ws;
    try {
      ws = new WebSocket(`ws://${HOST}:${PORT}/ai`);
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      finish();
    }, 3000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'stop' })));
    ws.on('message', (raw) => {
      try {
        if (JSON.parse(raw.toString()).type === 'status') {
          clearTimeout(timer);
          ws.close();
          finish();
        }
      } catch {
        /* ignore */
      }
    });
    ws.on('error', () => {
      clearTimeout(timer);
      finish();
    });
  });
}

async function killTree(pid) {
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('exit', resolve);
      killer.on('error', resolve);
    });
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

async function stopBridge({ graceful = true } = {}) {
  const proc = child;
  if (!proc) return;
  if (graceful) await stopEngine();
  const exited = new Promise((resolve) => {
    proc.once('exit', resolve);
    setTimeout(resolve, 5000);
  });
  await killTree(proc.pid);
  await exited;
  if (child === proc) child = null;
}

async function startBridge() {
  spawnBridge();
  return waitInfo();
}

// ----------------------------------------------------------------- control

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => resolve(body));
  });
}

const control = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://control');
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  try {
    if (url.pathname === '/health') return json(200, { ok: true });
    if (url.pathname === '/bridge/status') {
      const info = await fetchInfo();
      return json(200, { ok: true, alive: Boolean(info), info });
    }
    if (url.pathname === '/bridge/kill' && req.method === 'POST') {
      let graceful = true;
      try {
        graceful = JSON.parse((await readBody(req)) || '{}').graceful !== false;
      } catch {
        /* default */
      }
      await stopBridge({ graceful });
      return json(200, { ok: true });
    }
    if (url.pathname === '/bridge/start' && req.method === 'POST') {
      if (child) await stopBridge({ graceful: true });
      const info = await startBridge();
      return json(200, { ok: true, info });
    }
    return json(404, { ok: false, error: 'not found' });
  } catch (err) {
    return json(500, { ok: false, error: err.message });
  }
});

await new Promise((resolve, reject) => {
  control.once('error', reject);
  control.listen(0, HOST, resolve);
});
const CONTROL = `http://${HOST}:${control.address().port}`;

// -------------------------------------------------------------------- suites

function runSuite(name) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [path.join('scripts', 'e2e', 'suites', SUITES[name])], {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        PORT: String(PORT),
        E2E_CONTROL: CONTROL,
        E2E_CONFIG: CONFIG,
        E2E_RUN_TOKEN: RUN_TOKEN,
      },
    });
    proc.on('exit', (code) => resolve(code ?? 1));
  });
}

let totals = { passed: 0, failed: 0 };
const failures = [];
let exitCode = 0;

try {
  // A fresh config per suite: a leftover chatModelId pointing at a dead fake
  // endpoint is exactly how a previous run turned "start the engine" red.
  fs.writeFileSync(CONFIG, '{}\n');
  await startBridge();
  console.log(`bridge ready on ${HOST}:${PORT} (token ${RUN_TOKEN.slice(0, 8)})`);

  for (const name of names) {
    // Isolate suites from each other's provider/model choice and active
    // request state. The restart also gives each suite a clean engine.
    fs.writeFileSync(CONFIG, '{}\n');
    await stopBridge({ graceful: true });
    await startBridge();

    console.log(`\n########## ${name} ##########`);
    const code = await runSuite(name);
    if (code !== 0) {
      exitCode = 1;
      failures.push(name);
    }
    // A suite may have left the bridge dead on purpose (lifecycle asserts the
    // error state). Restore it so the next suite starts from a known state.
    if (!child) {
      await startBridge();
    }
  }
} catch (err) {
  console.error('DRIVER ERROR:', err.message);
  exitCode = 1;
} finally {
  await stopBridge({ graceful: true });
  control.close();
  logStream?.end();
  await sleep(200);
}

if (failures.length) console.error(`\nfailed suites: ${failures.join(', ')}`);
console.log(`\nE2E ${names.length} suite(s) — ${failures.length} failed\n`);
process.exit(exitCode);
