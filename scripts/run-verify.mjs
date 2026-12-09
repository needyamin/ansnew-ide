/**
 * Single-process verification driver.
 *
 * Why this exists: this sandbox revokes subprocess-spawn rights from any
 * long-lived process whose parent shell has exited. If the bridge is started in
 * one Bash call and Playwright is driven from a later one, every spid3r spawn
 * inside the bridge fails with exit code 5 and empty output — the app looks
 * broken when it is not. Keeping the bridge as a child of this script, and this
 * script as the only thing Bash runs, keeps the whole tree inside one shell
 * lifetime.
 *
 * Usage: node scripts/run-verify.mjs [verifyScript]
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 5178);
const HOST = '127.0.0.1';
const TARGET = process.argv[2] || 'scripts/verify4.mjs';
const LOG = path.join(ROOT, 'shots', 'bridge-verify.log');

fs.mkdirSync(path.dirname(LOG), { recursive: true });
const logStream = fs.createWriteStream(LOG, { flags: 'w' });

const bridge = spawn(process.execPath, ['server/bridge.js'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  // SPID3R_NO_WARM: the product warms the chat engine on the first /ai socket;
  // suites assert exact process counts and chip state transitions, so they
  // must see engines only where they spawn them themselves.
  env: { ...process.env, PORT: String(PORT), SPID3R_NO_WARM: '1' },
});
bridge.stdout.pipe(logStream);
bridge.stderr.pipe(logStream);

let bridgeExit = null;
bridge.on('exit', (code, signal) => {
  bridgeExit = { code, signal };
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForBridge(timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (bridgeExit) {
      throw new Error(`bridge exited early (code=${bridgeExit.code} signal=${bridgeExit.signal})`);
    }
    try {
      const res = await fetch(`http://${HOST}:${PORT}/api/info`);
      if (res.ok) return await res.json();
    } catch {
      /* not up yet */
    }
    await sleep(300);
  }
  throw new Error('bridge did not become ready within timeout');
}

function runVerify() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TARGET], {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, PORT: String(PORT) },
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

let exitCode = 1;
try {
  const info = await waitForBridge();
  console.log(`bridge ready on ${HOST}:${PORT} — spid3r=${info.spid3r?.version ?? 'unknown'} available=${info.spid3r?.available}`);
  exitCode = await runVerify();
} catch (err) {
  console.error('DRIVER ERROR:', err.message);
  exitCode = 1;
} finally {
  // Windows: bridge.kill() is TerminateProcess and runs NO exit handlers, so
  // the bridge cannot stop a resident inference server itself. Without this
  // graceful stop a colibri tree leaks (~2.8 GB per run) and the next run's
  // memory guard refuses to start anything.
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`);
    const done = () => {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      resolve();
    };
    const timer = setTimeout(done, 5000);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'stop' }));
      setTimeout(done, 2500);
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  bridge.kill();
  logStream.end();
  await sleep(400);
  if (bridgeExit && bridgeExit.code !== 0 && bridgeExit.code !== null) {
    console.error(`note: bridge exited with code ${bridgeExit.code}; see ${LOG}`);
  }
}

process.exit(exitCode);
