/**
 * Phase 1 — Native Inference Proof of Concept (plan.md rev 2, §14 Phase 1).
 *
 * Drives a bundled `llama-server` as a child process and produces the measured
 * table the plan requires: load time, first-token latency at 512/1K/2K-token
 * prompts, generation rate, cancellation effectiveness, KV-prefix-cache
 * behaviour (`--cache-reuse` on/off), and FIM infill validated by the real
 * Spid3r compiler.
 *
 * The server is spawned as a child of THIS process so the whole measurement
 * lives in one shell lifetime — the sandbox revokes spawn rights from
 * processes whose parent shell has exited (see plan.md §18).
 *
 * Usage:
 *   node scripts/phase1/harness.mjs --model <path.gguf> [--label <name>]
 *        [--cache-reuse 256] [--threads 20] [--ctx 8192]
 *        [--skip-fim] [--port 8191]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ------------------------------------------------------------------ args
const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt;
}
const hasFlag = (name) => argv.includes(name);

const MODEL = argOf('--model');
const LABEL = argOf('--label', path.basename(MODEL || 'model', '.gguf'));
const CACHE_REUSE = argOf('--cache-reuse', '256');
const THREADS = argOf('--threads', String(Math.max(1, os.cpus().length - 1)));
const CTX = argOf('--ctx', '8192');
const PORT = Number(argOf('--port', '8191'));
const SKIP_FIM = hasFlag('--skip-fim');
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${PORT}`;

const VENDOR = path.resolve('vendor/llama');
const SERVER = path.join(VENDOR, 'llama-server.exe');
const RESULTS_DIR = path.resolve('shots');
const SPID3R = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Spid3r', 'spid3r.exe');
const WORKSPACE = path.resolve('workspace');

fs.mkdirSync(RESULTS_DIR, { recursive: true });

if (!MODEL || !fs.existsSync(MODEL)) {
  console.error(`model not found: ${MODEL}`);
  process.exit(2);
}
if (!fs.existsSync(SERVER)) {
  console.error(`llama-server not found: ${SERVER} (see task Phase 1.1)`);
  process.exit(2);
}

// ------------------------------------------------------------- helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

function log(line) {
  console.log(line);
  fs.appendFileSync(path.join(RESULTS_DIR, 'phase1.log'), line + '\n');
}

async function health(timeoutMs = 180000) {
  const t0 = now();
  const deadline = t0 + timeoutMs;
  while (performance.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return performance.now() - t0;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`server did not become healthy within ${timeoutMs} ms`);
}

/**
 * Streams a raw completion. Returns detailed timing:
 *  - ttfb:    ms until the first content token
 *  - total:   ms until the stream ends
 *  - tokens:  content pieces received (≈ tokens)
 *  - promptTokens / genTokens: server-reported usage when present
 *  - text:    the completion text
 *  - aborted: whether we cancelled
 */
async function complete({ prompt, maxTokens = 128, signal, temperature = 0.0 }) {
  const t0 = now();
  let ttfb = null;
  let pieces = 0;
  let text = '';
  let usage = null;
  const res = await fetch(`${BASE}/v1/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      prompt,
      max_tokens: maxTokens,
      temperature,
      stream: true,
      cache_prompt: true,
    }),
  });
  if (!res.ok) throw new Error(`completions HTTP ${res.status}: ${await res.text()}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') continue;
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch {
        continue;
      }
      if (obj.usage) usage = obj.usage;
      const delta = obj.choices?.[0]?.text ?? '';
      if (delta) {
        if (ttfb === null) ttfb = now() - t0;
        pieces++;
        text += delta;
      }
    }
  }
  return {
    ttfb,
    total: now() - t0,
    tokens: pieces,
    promptTokens: usage?.prompt_tokens ?? null,
    genTokens: usage?.completion_tokens ?? null,
    text,
  };
}

/** Builds a prompt of approximately `tokens` tokens of Spid3r-like code. */
function buildPrompt(tokens) {
  const unit =
    'fn measure_once(id: int, weight: float, label: string) -> float {\n' +
    '    let scaled = weight * 2.0;\n' +
    '    if scaled > 10.0 {\n' +
    '        println("heavy: " + label);\n' +
    '    }\n' +
    '    return scaled + id as float;\n' +
    '}\n';
  const unitTokens = 60; // ≈ tokens per repetition, calibrated roughly
  const reps = Math.max(1, Math.round(tokens / unitTokens));
  const body = unit.repeat(reps);
  return `// Spid3r benchmark context. Roughly ${tokens} tokens follow.\n${body}\n// End of context. Now continue with a short function that sums a list of ints:\n`;
}

// ------------------------------------------------------------ server
let server = null;
let serverLogs = [];

function startServer() {
  const args = [
    '-m', MODEL,
    '--host', HOST,
    '--port', String(PORT),
    '-t', THREADS,
    '-c', CTX,
  ];
  if (CACHE_REUSE !== '0') args.push('--cache-reuse', CACHE_REUSE);
  server = spawn(SERVER, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const collect = (d) => {
    const line = d.toString();
    serverLogs.push(line);
    if (serverLogs.length > 400) serverLogs.shift();
  };
  server.stdout.on('data', collect);
  server.stderr.on('data', collect);
  server.on('exit', (code) => {
    if (running) log(`!! llama-server exited early (code=${code})`);
  });
}

function stopServer() {
  if (server) {
    server.kill();
    server = null;
  }
}

// ------------------------------------------------------- spid3r check
function spid3rParseOk(text) {
  const tmp = path.join(WORKSPACE, '_phase1_fim.matrix');
  fs.writeFileSync(tmp, text, 'utf8');
  return new Promise((resolve) => {
    const child = spawn(SPID3R, ['check', '_phase1_fim.matrix', '--json'], {
      cwd: WORKSPACE,
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.on('close', () => {
      fs.rmSync(tmp, { force: true });
      // NDJSON diagnostics. Parse/lex failures mean the generated code does
      // not parse; semantic warnings are acceptable.
      const fails = out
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
      resolve({ ok: fails.length === 0, diagnostics: fails.slice(0, 3) });
    });
    child.on('error', () => resolve({ ok: false, diagnostics: [{ message: 'spid3r not found' }] }));
  });
}

// ------------------------------------------------------------- runner
let running = true;
const results = { label: LABEL, model: MODEL, threads: Number(THREADS), ctx: Number(CTX), cacheReuse: CACHE_REUSE, startedAt: new Date().toISOString() };

try {
  log(`=== Phase 1 harness — ${LABEL} ===`);
  log(`server: ${SERVER}`);
  log(`model:  ${MODEL}`);
  log(`threads=${THREADS} ctx=${CTX} cache-reuse=${CACHE_REUSE}`);

  const loadStart = now();
  startServer();
  const loadMs = await health();
  results.loadMs = Math.round(loadMs);
  results.loadWallMs = Math.round(now() - loadStart);
  log(`load: healthy after ${results.loadMs} ms (wall ${results.loadWallMs} ms)`);

  // ---- first-token latency + generation rate at three prompt sizes
  results.prompts = {};
  for (const size of [512, 1024, 2048]) {
    const prompt = buildPrompt(size);
    const r = await complete({ prompt, maxTokens: 96 });
    const genRate = r.genTokens ? (r.genTokens / (r.total / 1000)) : (r.tokens / ((r.total - (r.ttfb ?? 0)) / 1000));
    results.prompts[size] = {
      ttfbMs: r.ttfb != null ? Math.round(r.ttfb) : null,
      totalMs: Math.round(r.total),
      promptTokens: r.promptTokens,
      genTokens: r.genTokens,
      genTokPerSec: Math.round(genRate * 10) / 10,
    };
    log(
      `prompt ${size}→${r.promptTokens ?? '?'} tok: TTFB ${results.prompts[size].ttfbMs} ms, ` +
      `total ${results.prompts[size].totalMs} ms, gen ${results.prompts[size].genTokPerSec} tok/s`
    );
  }

  // ---- KV prefix-cache behaviour: same prompt three times
  const cachePrompt = buildPrompt(1024);
  const cacheRuns = [];
  for (let i = 0; i < 3; i++) {
    const r = await complete({ prompt: cachePrompt, maxTokens: 32 });
    cacheRuns.push({ i: i + 1, ttfbMs: Math.round(r.ttfb ?? -1), totalMs: Math.round(r.total), promptTokens: r.promptTokens });
  }
  results.cache = cacheRuns;
  log(`cache-reuse runs: ${cacheRuns.map((c) => `#${c.i} TTFB ${c.ttfbMs}ms`).join(', ')}`);

  // ---- cancellation: abort a long generation, then time the next request
  const longPrompt = buildPrompt(256);
  const ac = new AbortController();
  const tAbort = setTimeout(() => ac.abort(), 800);
  let cancelled = false;
  try {
    await complete({ prompt: longPrompt, maxTokens: 512, signal: ac.signal });
  } catch (e) {
    cancelled = e.name === 'AbortError';
  }
  clearTimeout(tAbort);
  await sleep(300); // give the server a beat to free the slot
  const after = await complete({ prompt: buildPrompt(64), maxTokens: 16 });
  results.cancel = { cancelled, nextTtfbMs: Math.round(after.ttfb ?? -1) };
  log(`cancel: aborted=${cancelled}, next request TTFB ${results.cancel.nextTtfbMs} ms`);

  // ---- FIM infill validated by the real compiler
  if (!SKIP_FIM) {
    const prefix = 'fn add(a: int, b: int) -> int {\n    ';
    const suffix = '\n}\n\nfn main() {\n    println(add(20, 22));\n    return 0;\n}\n';
    const fimPrompt = `<|fim_prefix|>${prefix}<|fim_suffix|>${suffix}<|fim_middle|>`;
    const fim = await complete({ prompt: fimPrompt, maxTokens: 48 });
    const candidate = prefix + fim.text.replace(/<\|fim_end\|>.*$/s, '').trimEnd() + suffix;
    const check = await spid3rParseOk(candidate);
    results.fim = {
      ttfbMs: Math.round(fim.ttfb ?? -1),
      parseOk: check.ok,
      diagnostics: check.diagnostics,
      generated: fim.text.slice(0, 200),
    };
    log(`FIM: TTFB ${results.fim.ttfbMs} ms, parseOk=${check.ok}`);
    if (!check.ok) log(`FIM diagnostics: ${JSON.stringify(check.diagnostics).slice(0, 300)}`);
    log(`FIM generated: ${JSON.stringify(fim.text.slice(0, 120))}`);
  } else {
    log('FIM: skipped (--skip-fim)');
  }

  results.ok = true;
} catch (err) {
  results.ok = false;
  results.error = String(err?.message || err);
  log(`ERROR: ${results.error}`);
  log(`server tail:\n${serverLogs.slice(-25).join('')}`);
} finally {
  running = false;
  stopServer();
}

const outFile = path.join(RESULTS_DIR, `phase1-${LABEL}.json`);
fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
log(`results → ${outFile}`);
process.exit(results.ok ? 0 : 1);
