/**
 * Bridges a Content-Length framed stdio JSON-RPC server (LSP or DAP) to a
 * WebSocket client.
 *
 * Wire contract with the browser: every WebSocket message is exactly one JSON
 * value (already parsed by the client). This module handles the framing so the
 * frontend never has to think about headers.
 */
import { spawn } from 'node:child_process';

/** Incremental parser for `Content-Length: N\r\n\r\n<body>` streams. */
export class FrameParser {
  constructor(onMessage) {
    this.buffer = Buffer.alloc(0);
    this.onMessage = onMessage;
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;

      const header = this.buffer.slice(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        // Unparseable header block: drop it and resynchronise rather than
        // stalling forever.
        this.buffer = this.buffer.slice(headerEnd + 4);
        continue;
      }

      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + length;
      if (this.buffer.length < bodyEnd) return; // wait for the rest

      const body = this.buffer.slice(bodyStart, bodyEnd).toString('utf8');
      this.buffer = this.buffer.slice(bodyEnd);

      try {
        this.onMessage(JSON.parse(body));
      } catch {
        /* skip malformed payload, keep the stream alive */
      }
    }
  }
}

export function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'),
    body,
  ]);
}

/**
 * @param {import('ws').WebSocket} ws
 * @param {{ bin: string, args: string[], cwd?: string, env?: Record<string, string>, label: string }} options
 */
export function attachJsonRpcProxy(ws, { bin, args, cwd, env, label }) {
  if (!bin) {
    safeSend(ws, {
      jsonrpc: '2.0',
      method: 'window/logMessage',
      params: { type: 1, message: `${label}: spid3r executable not found.` },
    });
    ws.close(1011, 'spid3r not found');
    return { dispose() {} };
  }

  let child;
  try {
    child = spawn(bin, args, {
      cwd: cwd || process.cwd(),
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', ...(env || {}) },
    });
  } catch (err) {    safeSend(ws, {
      jsonrpc: '2.0',
      method: 'window/logMessage',
      params: { type: 1, message: `${label}: failed to start: ${err.message}` },
    });
    ws.close(1011, 'spawn failed');
    return { dispose() {} };
  }

  console.error(`[${label}] spawned pid=${child.pid} bin=${bin} args=${JSON.stringify(args)} cwd=${cwd}`);
  child.on('exit', (code, signal) => console.error(`[${label}] child exit code=${code} signal=${signal}`));
  child.stdin.on('error', () => {
    /* ignore async EPIPE when child exits mid-write */
  });

  const parser = new FrameParser((msg) => safeSend(ws, msg));
  child.stdout.on('data', (chunk) => parser.push(chunk));

  // stderr from the server is diagnostic noise, not protocol. Surface it as a
  // log notification so the user can see crashes in the Output panel.
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString().trim();
    if (!text) return;
    console.error(`[${label}] stderr: ${text.slice(0, 500)}`);
    safeSend(ws, {
      jsonrpc: '2.0',
      method: 'window/logMessage',
      params: { type: 2, message: `${label}: ${text}` },
    });
  });

  child.on('error', (err) => {
    console.error(`[${label}] child spawn error: ${err.message}`);
    safeSend(ws, {
      jsonrpc: '2.0',
      method: 'window/logMessage',
      params: { type: 1, message: `${label}: process error: ${err.message}` },
    });
    try {
      if (ws.readyState === 1 || ws.readyState === 0) ws.close(1011, `${label} error`);
    } catch {
      /* ignore */
    }
  });

  child.on('close', (code, signal) => {
    console.error(`[${label}] child closed code=${code} signal=${signal}`);
    safeSend(ws, {
      jsonrpc: '2.0',
      method: '$serverExit',
      params: { code, signal, label },
    });
    try {
      ws.close(1000, `${label} exited`);
    } catch {
      /* already closing */
    }
  });

  ws.on('message', (raw) => {
    let value;
    try {
      value = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!child.stdin.writable) return;
    try {
      child.stdin.write(encodeFrame(value));
    } catch {
      /* child died mid-write; the close handler reports it */
    }
  });

  const dispose = () => {
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  };

  ws.on('close', dispose);
  ws.on('error', dispose);

  return { dispose, child };
}

function safeSend(ws, obj) {
  if (ws.readyState !== 1) return; // OPEN
  try {
    ws.send(JSON.stringify(obj));
  } catch {
    /* socket went away */
  }
}
