/**
 * Chat benchmark — measured on THIS machine, through the product path.
 *
 * Plan gate (Phase 1 + benchmark honesty rule): Colibri's published
 * 21–23 tok/s CPU figure is a claim, not a measurement. This harness runs the
 * same 512 / 1K / 2K prompt sweep the Phase 1 table used, against both chat
 * models, and records:
 *
 *   ttfbMs       — bridge-reported time to first token (prefill cost)
 *   genTokPerSec — engine usage.completion_tokens ÷ post-TTFB time
 *   rssBytes     — resident set of the engine process tree
 *   syntaxOk     — `spid3r check --json` verdict on the returned code
 *
 * Everything is reported by the bridge's own `done` frame (genTokens /
 * genTokPerSec are passthroughs of the engine's usage block), so the numbers
 * are reproducible with `node scripts/colibri/bench.mjs` rather than being
 * copied from a README.
 */
import WebSocket from 'ws';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PORT = process.env.PORT || 5178;
const BONSAI = 'ternary-bonsai-2-9b-q2_0';
const GEMMA = 'gemma-3n-e2b-it-q4km';
const OUT = 'shots/colibri-bench.json';
const WS = `ws://127.0.0.1:${PORT}/ai`;

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS);
    const waiters = [];
    ws.on('message', (buf) => {
      let msg;
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return;
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          clearTimeout(waiters[i].timer);
          waiters.splice(i, 1)[0].resolve(msg);
        }
      }
    });
    ws.on('open', () =>
      resolve({
        ws,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitFor: (pred, timeoutMs, label) =>
          new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error(`timeout waiting for ${label}`)), timeoutMs);
            waiters.push({ pred, resolve: res, timer });
          }),
        close: () => ws.close(),
      })
    );
    ws.on('error', reject);
  });
}

/** Streams one chat turn and returns the bridge's timing payload. */
function chat(sock, id, message, maxTokens) {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error(`chat ${id} timed out`)), 240000);
    const h = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id !== id) return;
      if (msg.type === 'token') text += msg.data ?? '';
      if (msg.type === 'done' || msg.type === 'error' || msg.type === 'cancelled') {
        clearTimeout(timer);
        sock.ws.off('message', h);
        resolve({ ...msg, text: msg.text ?? text });
      }
    };
    sock.ws.on('message', h);
    sock.send({ type: 'chat', id, message, maxTokens });
  });
}

const MB = (n) => Math.round((n / 1048576) * 10) / 10;

/** Working set of the engine process tree (either backend + its gateway). */
function engineRssBytes() {
  const sum = (image) => {
    try {
      const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
      let total = 0;
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/"([^"]+)","(\d+)","[^"]*","[^"]*","([\d,]+) K"/);
        if (m) total += Number(m[3].replace(/,/g, '')) * 1024;
      }
      return total;
    } catch {
      return 0;
    }
  };
  const llama = sum('llama-server.exe');
  const colibri = sum('qwen36.exe');
  const gateway = sum('python.exe');
  return { llama, colibri, gateway, total: llama + colibri + gateway };
}

/** Extracts the first fenced block, falling back to the whole reply. */
function extractCode(reply) {
  const m = reply.match(/```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)```/);
  return (m ? m[1] : reply).trim();
}

/**
 * Runs the real compiler on the model's code.
 *
 * `spid3r check --json` is NDJSON: a clean file prints `{"ok":true,...}` and
 * exits 0, while a broken file prints one diagnostic object per line and exits
 * 1 — so counting `diagnostics` on the last line under-reports every failure.
 */
function checkSyntax(code, tag) {
  const file = path.join('workspace', `.bench-${tag}.matrix`);
  try {
    fs.writeFileSync(file, code + '\n', 'utf8');
    let out = '';
    let status = 0;
    try {
      out = execFileSync('spid3r', ['check', '--json', file], { encoding: 'utf8', timeout: 30000 });
    } catch (err) {
      out = String(err.stdout ?? '');
      status = typeof err.status === 'number' ? err.status : 1;
    }
    const rows = out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const errors = rows.filter((r) => r.severity === 'error');
    return {
      ok: status === 0 && errors.length === 0,
      diagnostics: errors.length,
      first: errors[0] ? `${errors[0].code} ${errors[0].message}` : null,
    };
  } catch (err) {
    return { ok: false, diagnostics: null, error: err.message.slice(0, 80) };
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
}

const filler = (n) => '// padding line for the prompt-size sweep\n'.repeat(Math.ceil(n / 44)).slice(0, n);

// A unique first line per size stops llama-server's prefix cache from turning
// the 2K run into "the 1K run plus 1K of cached prefix" — which made the 2K
// TTFB look *lower* than 512 in the first pass. Each row is a cold prefill.
const nonce = () => Math.random().toString(36).slice(2, 10);

const PROMPTS = [
  ['512B', `// sweep 512 ${nonce()}\n` + filler(512), 'In one short sentence, what is a variable?'],
  ['1K', `// sweep 1k ${nonce()}\n` + filler(1024), 'In one short sentence, what is a loop?'],
  ['2K', `// sweep 2k ${nonce()}\n` + filler(2048), 'In one short sentence, what is a function?'],
];

const CODE_PROMPT =
  'Write a Spid3r function named triple(n: int) -> int that returns n * 3, and a main that prints triple(7). Code only.';

async function runModel(sock, modelId, label) {
  const t0 = Date.now();
  sock.send({ type: 'selectModel', modelId });
  const ready = await sock.waitFor((m) => m.type === 'status' && m.status?.model?.id === modelId, 240000, `${label} ready`);
  if (ready.type === 'error') throw new Error(ready.message);
  const switchMs = Date.now() - t0;
  console.log(`\n=== ${label} (${modelId}) — resident in ${switchMs} ms, backend=${ready.status.backend} ===`);

  // Warm-up: load the model's prefix cache and pay the first-token JIT cost
  // before the measured runs (Phase 1 did the same).
  await chat(sock, `warm-${label}`, 'hi', 16);

  const sweep = [];
  for (const [size, pad, question] of PROMPTS) {
    const res = await chat(sock, `sweep-${label}-${size}`, `${pad}\n\n${question}`, 96);
    const row = {
      prompt: size,
      ttfbMs: res.ttfbMs ?? null,
      totalMs: res.totalMs ?? null,
      genTokens: res.genTokens ?? null,
      genTokPerSec: res.genTokPerSec ?? null,
      chars: (res.text ?? '').length,
    };
    sweep.push(row);
    console.log(
      `  ${size.padEnd(5)} ttfb=${String(row.ttfbMs).padStart(6)}ms  total=${String(row.totalMs).padStart(6)}ms  ` +
        `tokens=${String(row.genTokens).padStart(3)}  ${String(row.genTokPerSec).padStart(5)} tok/s`
    );
  }

  const gen = await chat(sock, `gen-${label}`, 'Write ten short sentences about compilers.', 220);
  console.log(
    `  gen220 ttfb=${gen.ttfbMs}ms total=${gen.totalMs}ms tokens=${gen.genTokens} ${gen.genTokPerSec} tok/s`
  );

  const rss = engineRssBytes();
  console.log(`  rss engine=${MB(rss.llama + rss.colibri)} MB gateway=${MB(rss.gateway)} MB`);

  // Syntax accuracy on a code request — the point of a coding model.
  const codeRes = await chat(sock, `code-${label}`, CODE_PROMPT, 160);
  const code = extractCode(codeRes.text ?? '');
  const syntax = checkSyntax(code, label);
  console.log(`  code: ${syntax.ok ? 'parses' : 'FAILS'} (${syntax.diagnostics ?? '?'} diagnostics)`);

  return {
    modelId,
    switchMs,
    sweep,
    gen220: {
      ttfbMs: gen.ttfbMs,
      totalMs: gen.totalMs,
      genTokens: gen.genTokens,
      genTokPerSec: gen.genTokPerSec,
    },
    rssBytes: rss,
    syntax: { ...syntax, code: code.slice(0, 400) },
  };
}

const results = { at: new Date().toISOString(), host: process.platform, port: Number(PORT), models: {} };
let sock;
try {
  sock = await connect();

  // Remember the user's preference; restore it before exiting.
  sock.send({ type: 'status' });
  const st = await sock.waitFor((m) => m.type === 'status', 30000, 'initial status');
  const original = st.status?.preferredChatModelId ?? null;
  console.log(`[setup] current chat preference: ${original ?? 'null'}`);

  results.models.bonsai = await runModel(sock, BONSAI, 'bonsai');
  results.models.gemma = await runModel(sock, GEMMA, 'gemma');

  // Restore the user's choice, then shut the engine down cleanly so the next
  // run is not refused by the memory guard.
  sock.send({ type: 'selectModel', modelId: original ?? '' });
  await sock.waitFor((m) => m.type === 'status' || m.type === 'error', 240000, 'restore');
  sock.send({ type: 'stop' });
  await new Promise((r) => setTimeout(r, 3000));
  sock.close();

  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log(`\nsaved ${OUT}`);
} catch (err) {
  console.error('bench failed:', err.message);
  try {
    sock?.send({ type: 'stop' });
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
}
