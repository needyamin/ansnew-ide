/**
 * QA probe: is the bridge's WebSocket upgrade reachable from a foreign origin?
 *
 * Runs as a child of scripts/run-verify.mjs so the bridge under test is spawned
 * inside this shell lifetime and keeps its subprocess-spawn rights.
 *
 * Raw TCP is used for the upgrade attempts so the exact Host / Origin bytes on
 * the wire are under our control (the `ws` client rewrites Host).
 */
import net from 'node:net';
import WebSocket from 'ws';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);
const results = [];
let failures = 0;

function record(name, expected, observed, ok) {
  results.push({ name, expected, observed, ok });
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n        expected: ${expected}\n        observed: ${observed}`);
}

/** Sends a hand-written upgrade request and returns the raw status line. */
function rawUpgrade({ hostHeader, origin, path = '/term' }) {
  return new Promise((resolve) => {
    const sock = net.connect(PORT, HOST);
    let buf = '';
    let settled = false;
    const done = (outcome) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* already gone */ }
      resolve(outcome);
    };
    sock.setTimeout(6000);
    sock.on('connect', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
      ];
      if (origin !== null) lines.push(`Origin: ${origin}`);
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });
    sock.on('data', (b) => {
      buf += b.toString('utf8');
      const line = buf.split('\r\n')[0];
      if (line) done(line);
    });
    sock.on('close', () => done(buf.split('\r\n')[0] || '(closed with no response)'));
    sock.on('error', (e) => done(`socket error: ${e.message}`));
    sock.on('timeout', () => done('(timeout, no response)'));
  });
}

function rawHttp({ hostHeader, origin, path }) {
  return new Promise((resolve) => {
    const sock = net.connect(PORT, HOST);
    let buf = '';
    let settled = false;
    const done = (o) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} resolve(o); } };
    sock.setTimeout(6000);
    sock.on('connect', () => {
      const lines = [`GET ${path} HTTP/1.1`, `Host: ${hostHeader}`, 'Connection: close'];
      if (origin !== null) lines.push(`Origin: ${origin}`);
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });
    sock.on('data', (b) => { buf += b.toString('utf8'); });
    sock.on('close', () => done(buf.split('\r\n')[0] || '(no response)'));
    sock.on('error', (e) => done(`socket error: ${e.message}`));
    sock.on('timeout', () => done('(timeout)'));
  });
}

/** Full ws handshake with a spoofed Origin; reports whether we ever get data. */
function wsAttempt({ origin, label }) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/term`, {
      headers: origin ? { Origin: origin } : {},
      handshakeTimeout: 6000,
    });
    let firstMessage = null;
    ws.on('open', () => { firstMessage = '(opened, no message yet)'; });
    ws.on('message', (m) => {
      if (firstMessage === null || firstMessage === '(opened, no message yet)') {
        firstMessage = m.toString().slice(0, 120);
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      resolve({ label, outcome: `HTTP ${res.statusCode} ${res.statusMessage}` });
      try { ws.terminate(); } catch {}
    });
    ws.on('error', (e) => resolve({ label, outcome: `error: ${e.message}` }));
    setTimeout(() => {
      try { ws.terminate(); } catch {}
      resolve({ label, outcome: firstMessage === null ? '(no response)' : firstMessage });
    }, 3000);
  });
}

/** Proves the bridge in this run really can spawn children (my earlier caveat). */
function terminalWorks() {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/term`);
    let out = '';
    let ready = null;
    ws.on('message', (m) => {
      const s = m.toString();
      if (s.includes('"ready"')) ready = s.slice(0, 140);
      out += s;
    });
    ws.on('open', () => setTimeout(() => ws.send(JSON.stringify({ type: 'input', data: 'echo QA_PROBE_OK\r' })), 900));
    setTimeout(() => {
      try { ws.terminate(); } catch {}
      resolve({ ready, sawEcho: out.includes('QA_PROBE_OK'), sample: out.replace(/\\r\\n/g, ' ').slice(0, 200) });
    }, 4500);
  });
}

console.log(`\n=== Spid3r Studio bridge security probe (127.0.0.1:${PORT}) ===\n`);

// ---- A. WebSocket upgrade: foreign Origin -----------------------------------
const a = await rawUpgrade({ hostHeader: `127.0.0.1:${PORT}`, origin: 'https://evil.example.com' });
record(
  'A1 WS upgrade, loopback Host + foreign Origin (RCE shape)',
  'HTTP/1.1 403 Forbidden, socket destroyed',
  a,
  /^HTTP\/1\.1 403/.test(a)
);

// ---- B. WebSocket upgrade: rebinding Host, no Origin ------------------------
const b = await rawUpgrade({ hostHeader: 'evil.example.com:5178', origin: null });
record(
  'A2 WS upgrade, attacker Host (DNS-rebinding shape), no Origin',
  'HTTP/1.1 403 Forbidden',
  b,
  /^HTTP\/1\.1 403/.test(b)
);

// ---- C. both hostile --------------------------------------------------------
const c = await rawUpgrade({ hostHeader: 'evil.example.com:5178', origin: 'http://evil.example.com' });
record(
  'A3 WS upgrade, hostile Host + hostile Origin',
  'HTTP/1.1 403 Forbidden',
  c,
  /^HTTP\/1\.1 403/.test(c)
);

// ---- D. control: legitimate same-origin client must still work --------------
const d = await rawUpgrade({ hostHeader: `127.0.0.1:${PORT}`, origin: `http://localhost:${PORT}` });
record(
  'A4 control: loopback Host + loopback Origin (app itself)',
  'HTTP/1.1 101 Switching Protocols',
  d,
  /^HTTP\/1\.1 101/.test(d)
);

// ---- E. control: vite dev origin (different port, still loopback) -----------
const e = await rawUpgrade({ hostHeader: `localhost:${PORT}`, origin: 'http://localhost:5179' });
record(
  'A5 control: loopback Host + Vite dev Origin on :5179',
  'HTTP/1.1 101 Switching Protocols',
  e,
  /^HTTP\/1\.1 101/.test(e)
);

// ---- F. full handshake with foreign Origin, looking for a shell -------------
const f = await wsAttempt({ origin: 'https://evil.example.com', label: 'ws-client foreign origin' });
record(
  'A6 ws client, foreign Origin, looking for {"type":"ready"}',
  'handshake refused, never {"type":"ready"}',
  f.outcome,
  !/"ready"/.test(f.outcome)
);

// ---- G. REST surface --------------------------------------------------------
const g1 = await rawHttp({ hostHeader: 'evil.example.com:5178', origin: null, path: '/api/info' });
record('B1 REST GET /api/info with attacker Host', 'HTTP/1.1 403', g1, /^HTTP\/1\.1 403/.test(g1));

const g2 = await rawHttp({ hostHeader: `127.0.0.1:${PORT}`, origin: 'https://evil.example.com', path: '/api/info' });
record('B2 REST GET /api/info with foreign Origin', 'HTTP/1.1 403', g2, /^HTTP\/1\.1 403/.test(g2));

const g3 = await rawHttp({ hostHeader: `127.0.0.1:${PORT}`, origin: null, path: '/api/info' });
record('B3 control: REST GET /api/info, plain loopback', 'HTTP/1.1 200', g3, /^HTTP\/1\.1 200/.test(g3));

// ---- H. does this bridge instance have spawn rights? ------------------------
const h = await terminalWorks();
record(
  'C1 control: terminal spawns and echoes in THIS bridge instance',
  'ready pty:true and the echoed marker',
  `ready=${h.ready ?? 'none'} sawEcho=${h.sawEcho}`,
  h.sawEcho
);

console.log(`\n=== ${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'} ===`);
console.log(JSON.stringify(results, null, 2));
process.exit(failures === 0 ? 0 : 1);
