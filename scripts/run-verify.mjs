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
 * One driver, one bridge, proven by pid. `waitForBridge` used to accept any
 * process answering /api/info on the port, so two concurrent runs silently
 * drove the same bridge — and each run's teardown sent `stop` to the other's
 * engine. A green result that tested somebody else's process is worse than a
 * red one, so the port is checked before spawning and the pid after.
 *
 * Usage: node scripts/run-verify.mjs [verifyScript]
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 5178);
const HOST = '127.0.0.1';
const TARGET = process.argv[2] || 'scripts/verify4.mjs';
const LOG = path.join(ROOT, 'shots', 'bridge-verify.log');

/** Identifies the bridge this run started — echoed by /api/info. */
const RUN_TOKEN = randomUUID();
/** Isolated AI config when caller didn't supply SPID3R_AI_CONFIG so E2E never pollutes config.local.json. */
const TEMP_AI_CONFIG = process.env.SPID3R_AI_CONFIG
  ? null
  : path.join(os.tmpdir(), `spid3r-verify-ai-${RUN_TOKEN}.json`);
const EFFECTIVE_AI_CONFIG = process.env.SPID3R_AI_CONFIG || TEMP_AI_CONFIG;
/** True once our own bridge has answered; gates the teardown `stop`. */
let ownsBridge = false;

fs.mkdirSync(path.dirname(LOG), { recursive: true });
const logStream = fs.createWriteStream(LOG, { flags: 'w' });

/**
 * Refuses to start when something already answers on the port. Without this,
 * the run looks green while testing a bridge it did not start (and whose
 * SPID3R_AI_CONFIG points somewhere else entirely).
 */
async function assertPortFree() {
  let answered = null;
  try {
    const res = await fetch(`http://${HOST}:${PORT}/api/info`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) answered = await res.json().catch(() => ({}));
  } catch {
    /* nothing listening — this is the expected case */
  }
  if (answered) {
    throw new Error(
      `a bridge is already answering on ${HOST}:${PORT}${answered?.pid ? ` (pid ${answered.pid})` : ''}. ` +
        `Refusing to drive a bridge this run did not start — stop it, or pass PORT=<free port>.`
    );
  }
}

try {
  await assertPortFree();
} catch (err) {
  console.error('DRIVER ERROR:', err.message);
  logStream.end();
  process.exit(1);
}

const bridge = spawn(process.execPath, ['server/bridge.js'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  // SPID3R_NO_WARM: the product warms the chat engine on the first /ai socket;
  // suites assert exact process counts and chip state transitions, so they
  // must see engines only where they spawn them themselves.
  env: {
    ...process.env,
    PORT: String(PORT),
    SPID3R_NO_WARM: '1',
    SPID3R_RUN_TOKEN: RUN_TOKEN,
    SPID3R_AI_CONFIG: EFFECTIVE_AI_CONFIG,
  },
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
      if (res.ok) {
        const info = await res.json();
        // Ownership, not reachability. A foreign bridge answering here means
        // this run would drive someone else's process with someone else's
        // config — fail loudly instead of reporting their results as ours.
        const mine = info?.runToken ? info.runToken === RUN_TOKEN : info?.pid === bridge.pid;
        if (!mine) {
          throw new Error(
            `another bridge answered on ${HOST}:${PORT}${info?.pid ? ` (pid ${info.pid})` : ''} — ` +
              `refusing to drive a bridge this run did not start. Stop it, or pass PORT=<free port>.`
          );
        }
        ownsBridge = true;
        return info;
      }
    } catch (err) {
      if (/refusing to drive/.test(err.message)) throw err;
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
      env: { ...process.env, PORT: String(PORT), SPID3R_AI_CONFIG: EFFECTIVE_AI_CONFIG },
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
  // graceful stop a llama-server process leaks (~1.8 GB per run) and the next
  // run's memory guard refuses to start anything.
  //
  // Only when this run owns the bridge. A run that lost the port race must not
  // send `stop` to the winner's bridge — that killed another suite's engine
  // mid-test and made a healthy product look wedged.
  if (ownsBridge) {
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
  }
  bridge.kill();
  logStream.end();
  if (TEMP_AI_CONFIG) {
    fs.rmSync(TEMP_AI_CONFIG, { force: true });
  }
  await sleep(400);
  if (bridgeExit && bridgeExit.code !== 0 && bridgeExit.code !== null) {
    console.error(`note: bridge exited with code ${bridgeExit.code}; see ${LOG}`);
  }
}

process.exit(exitCode);
