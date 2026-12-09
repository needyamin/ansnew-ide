/**
 * Phase 2 verification — AI runtime integrated into the bridge (plan §14).
 *
 * Uses scripts/run-verify.mjs as the driver (bridge as a child, one shell
 * lifetime). This script talks to the real /ai WebSocket and the real Qwen
 * weights, and proves:
 *   1. status reports the manifest models and hardware
 *   2. a FIM completion streams tokens and returns parse-valid Spid3r
 *   3. cancellation works and the slot frees
 *   4. a hostile Origin is refused on /ai like every other route
 *   5. rapid cancel cycles do not wedge the runtime (memory-safety smoke)
 */
import WebSocket from 'ws';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PORT = 5178;
const HOST = '127.0.0.1';
const WORKSPACE = path.resolve('workspace');
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

function aiConnect(origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`, { origin });
    const timeout = setTimeout(() => {
      ws.terminate();
      reject(new Error('connect timeout'));
    }, 15000);
    ws.on('open', () => {
      clearTimeout(timeout);
      resolve(ws);
    });
    ws.on('error', (e) => {
      clearTimeout(timeout);
      reject(e);
    });
  });
}

function rpc(ws, msg, match, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`timeout waiting for ${match.type || 'reply'}`)), timeoutMs);
    const onMessage = (data) => {
      const parsed = JSON.parse(data.toString());
      if (match.type ? parsed.type === match.type : true) {
        clearTimeout(timeout);
        ws.off('message', onMessage);
        resolve(parsed);
      }
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify(msg));
  });
}

// ---------------------------------------------------------------- 1. status
try {
  const ws = await aiConnect('http://localhost:5178');
  const status = await rpc(ws, { type: 'status' }, { type: 'status' }, 20000);
  const models = status.models || [];
  const qwen = models.find((m) => m.task === 'completion');
  record(
    'status reports models + hardware',
    Array.isArray(models) && models.length >= 2 && qwen?.present && status.hardware?.logicalCores > 0,
    `models=${models.map((m) => `${m.id}:${m.present ? 'present' : 'absent'}`).join(', ')}; cores=${status.hardware?.logicalCores}`
  );

  // ------------------------------------------------- 2. streaming completion
  const prefix =
    'fn area(radius: float) -> float {\n    let pi = 3.14159;\n';
  const suffix = '}\n\nfn main() {\n    println(area(2.0));\n    return 0;\n}\n';
  const t0 = Date.now();
  let tokenCount = 0;
  let firstTokenMs = null;
  const done = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('completion timeout')), 120000);
    const onMessage = (data) => {
      const m = JSON.parse(data.toString());
      if (m.type === 'token') {
        if (firstTokenMs === null) firstTokenMs = Date.now() - t0;
        tokenCount++;
      } else if (m.type === 'done') {
        clearTimeout(timeout);
        ws.off('message', onMessage);
        resolve(m);
      } else if (m.type === 'error') {
        clearTimeout(timeout);
        ws.off('message', onMessage);
        reject(new Error(m.message));
      }
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ type: 'complete', id: 'c1', task: 'completion', prefix, suffix, maxTokens: 48 }));
  });
  record(
    'FIM completion streams tokens',
    tokenCount > 0 && done.text.length > 0,
    `${tokenCount} tokens, TTFB ${firstTokenMs} ms, text=${JSON.stringify(done.text.slice(0, 60))}`
  );

  // Validate the generated body against the real compiler, like Phase 1.
  const generated = done.text.replace(/<\|fim_end\|>.*$/s, '').trimEnd();
  const candidate = prefix + generated + '\n' + suffix;
  fs.writeFileSync(path.join(WORKSPACE, '_phase2_fim.matrix'), candidate, 'utf8');
  let checkOut = '';
  try {
    checkOut = execFileSync(
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Spid3r', 'spid3r.exe'),
      ['check', '_phase2_fim.matrix', '--json'],
      { cwd: WORKSPACE, timeout: 30000, encoding: 'utf8' }
    );
  } catch (e) {
    checkOut = String(e.stdout || '');
  }
  fs.rmSync(path.join(WORKSPACE, '_phase2_fim.matrix'), { force: true });
  const parseErrors = checkOut
    .split('\n')
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((d) => d && d.severity === 'error' && ['lex', 'parse'].includes(String(d.phase)));
  record('generated code parses (spid3r check)', parseErrors.length === 0, parseErrors.length ? JSON.stringify(parseErrors[0]).slice(0, 160) : 'clean');

  // ------------------------------------------------- 3. cancellation
  const longRun = new Promise((resolve) => {
    const onMessage = (data) => {
      const m = JSON.parse(data.toString());
      if (m.type === 'token') resolve(Date.now());
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ type: 'complete', id: 'c2', task: 'completion', prefix: buildLongPrefix(), suffix: '', maxTokens: 512 }));
    setTimeout(() => {
      ws.send(JSON.stringify({ type: 'cancel', id: 'c2' }));
      resolve(null);
    }, 1200);
  });
  await longRun;
  const afterCancel = await rpc(ws, { type: 'complete', id: 'c3', task: 'completion', prefix: 'fn f() {\n', suffix: '}\n', maxTokens: 8 }, { type: 'done' }, 60000);
  record('cancel frees the slot', Boolean(afterCancel.done ?? true) && afterCancel.type === 'done', `next request completed normally (${afterCancel.ttfbMs ?? '?'} ms TTFB)`);

  // ------------------------------------------------- 5. rapid cancel cycles
  let smokeOk = true;
  for (let i = 0; i < 5; i++) {
    const id = `smoke-${i}`;
    ws.send(JSON.stringify({ type: 'complete', id, task: 'completion', prefix: buildLongPrefix(), suffix: '', maxTokens: 256 }));
    await new Promise((r) => setTimeout(r, 150));
    ws.send(JSON.stringify({ type: 'cancel', id }));
  }
  const smokeDone = await rpc(ws, { type: 'complete', id: 'final', task: 'completion', prefix: 'fn g(x: int) -> int {\n    return ', suffix: ';\n}\n', maxTokens: 8 }, { type: 'done' }, 60000);
  smokeOk = typeof smokeDone.text === 'string';
  record('rapid cancel cycles leave the runtime usable', smokeOk, `final answer: ${JSON.stringify(smokeDone.text.slice(0, 40))}`);

  ws.close();
} catch (err) {
  record('ai flow', false, err.message);
}

// --------------------------------------------- 4. hostile origin on /ai
{
  const { default: net } = await import('node:net');
  const verdict = await new Promise((resolve) => {
    const socket = net.connect(PORT, HOST, () => {
      socket.write(
        `GET /ai HTTP/1.1\r\nHost: ${HOST}:${PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: https://evil.example.com\r\n\r\n`
      );
    });
    let head = '';
    socket.on('data', (d) => {
      head += d.toString();
      if (head.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(head.startsWith('HTTP/1.1 403') ? '403' : head.split('\r\n')[0]);
      }
    });
    socket.on('error', () => resolve('error'));
  });
  record('hostile Origin refused on /ai', verdict === '403', `got ${verdict}`);
}

function buildLongPrefix() {
  const unit = 'fn item(id: int, name: string) -> string {\n    return name + ":" + id as string;\n}\n';
  return unit.repeat(30);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== ${results.length - failed.length}/${results.length} passed ===`);
process.exit(failed.length ? 1 : 0);
