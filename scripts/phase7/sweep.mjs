/**
 * Phase 7 — CPU thread sweep (plan.md §14 Phase 7: "thread count sweep on the
 * 265K — measured, not assumed").
 *
 * Runs the same two prompts against the completion model at several `-t`
 * values and records load time, first-token latency and generation rate. The
 * result is a table, not an opinion: the default thread count that ships is
 * whichever value this machine measured best.
 *
 * Spawned as a child of this process so the whole sweep lives in one shell
 * lifetime (see plan.md §18 — the sandbox revokes spawn rights from processes
 * whose parent shell has exited).
 *
 * Usage: node scripts/phase7/sweep.mjs [--threads 4,8,12,16,20] [--reps 1]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt;
};

const SERVER = path.resolve('vendor/llama/llama-server.exe');
const MANIFEST = JSON.parse(fs.readFileSync(path.resolve('models/manifests/models.json'), 'utf8'));
const TASK = argOf('--task', 'code');
const MODEL_ENTRY = MANIFEST.models.find((m) => (m.tasks ?? [m.task]).includes(TASK));
const MODELS_DIR = process.env.SPID3R_AI_MODELS || path.join(os.homedir(), 'AppData', 'Local', 'Spid3rIDE', 'models');
const MODEL = path.join(MODELS_DIR, MODEL_ENTRY.file);
const HOST = '127.0.0.1';
const PORT = Number(argOf('--port', '8291'));
const BASE = `http://${HOST}:${PORT}`;
const CTX = argOf('--ctx', '8192');
const REPS = Number(argOf('--reps', '1'));
const THREADS = argOf('--threads', '4,6,8,10,12,14,16,20')
  .split(',')
  .map(Number)
  .filter((n) => Number.isFinite(n) && n > 0);
const OUT_DIR = path.resolve('shots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(SERVER)) {
  console.error(`llama-server not found: ${SERVER}`);
  process.exit(2);
}
if (!fs.existsSync(MODEL)) {
  console.error(`model not found: ${MODEL}`);
  process.exit(2);
}

let server = null;
let logs = [];

async function start(threads) {
  logs = [];
  server = spawn(SERVER, [
    '-m', MODEL,
    '--host', HOST,
    '--port', String(PORT),
    '-t', String(threads),
    '-c', CTX,
    '--cache-reuse', '256',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const collect = (d) => {
    logs.push(d.toString());
    if (logs.length > 200) logs.shift();
  };
  server.stdout.on('data', collect);
  server.stderr.on('data', collect);

  const t0 = performance.now();
  for (;;) {
    if (performance.now() - t0 > 120000) throw new Error('server did not become healthy');
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return performance.now() - t0;
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
}

async function stop() {
  if (!server) return;
  const child = server;
  server = null;
  child.kill();
  // Wait for the port to be released before the next spawn, or the next
  // measurement silently talks to the previous server.
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`${BASE}/health`);
      await sleep(100);
    } catch {
      return;
    }
  }
}

/** Spid3r-like filler so prompt processing is realistic, not random text. */
function buildPrompt(tokens) {
  const unit =
    'fn measure_once(id: int, weight: float, label: string) -> float {\n' +
    '    let scaled = weight * 2.0;\n' +
    '    if scaled > 10.0 {\n' +
    '        println("heavy: " + label);\n' +
    '    }\n' +
    '    return scaled + id as float;\n' +
    '}\n';
  const reps = Math.max(1, Math.round(tokens / 60));
  return `// Spid3r benchmark context. Roughly ${tokens} tokens follow.\n${unit.repeat(reps)}\n// Continue with a function that sums a list of ints:\n`;
}

async function complete(prompt, maxTokens = 64) {
  const t0 = performance.now();
  let ttfb = null;
  let usage = null;
  const res = await fetch(`${BASE}/v1/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, max_tokens: maxTokens, temperature: 0, stream: true, cache_prompt: true }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let pieces = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (payload === '[DONE]') continue;
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch {
        continue;
      }
      if (obj.usage) usage = obj.usage;
      if (obj.choices?.[0]?.text) {
        if (ttfb === null) ttfb = performance.now() - t0;
        pieces++;
      }
    }
  }
  const total = performance.now() - t0;
  const genTokens = usage?.completion_tokens ?? pieces;
  const genMs = total - (ttfb ?? total);
  return {
    ttfbMs: ttfb != null ? Math.round(ttfb) : null,
    totalMs: Math.round(total),
    promptTokens: usage?.prompt_tokens ?? null,
    genTokens,
    genTokPerSec: genMs > 0 ? Math.round((genTokens / (genMs / 1000)) * 10) / 10 : null,
  };
}

const rows = [];
fs.mkdirSync(OUT_DIR, { recursive: true });

for (const threads of THREADS) {
  const row = { threads, ok: false, reps: [] };
  try {
    const loadMs = await start(threads);
    row.loadMs = Math.round(loadMs);
    for (let rep = 0; rep < REPS; rep++) {
      // Cold prefix each rep: distinct prompt text defeats --cache-reuse, so
      // the number measures prompt processing rather than cache luck.
      const p512 = await complete(`${buildPrompt(512)}// rep ${rep}\n`, 64);
      const p1024 = await complete(`${buildPrompt(1024)}// rep ${rep}\n`, 64);
      row.reps.push({ p512, p1024 });
    }
    const mean = (pick) => {
      const vals = row.reps.map(pick).filter((v) => typeof v === 'number');
      return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null;
    };
    row.ttfb512 = mean((r) => r.p512.ttfbMs);
    row.ttfb1024 = mean((r) => r.p1024.ttfbMs);
    row.gen512 = mean((r) => r.p512.genTokPerSec);
    row.gen1024 = mean((r) => r.p1024.genTokPerSec);
    row.ok = true;
    console.log(
      `t=${String(threads).padStart(2)}  load ${String(row.loadMs).padStart(5)} ms  ` +
      `TTFB 512/1K ${String(row.ttfb512).padStart(5)}/${String(row.ttfb1024).padStart(5)} ms  ` +
      `gen ${String(row.gen512).padStart(5)}/${String(row.gen1024).padStart(5)} tok/s`
    );
  } catch (err) {
    row.error = err.message;
    console.log(`t=${threads}  FAILED: ${err.message}`);
    console.log(logs.slice(-6).join('').slice(-400));
  } finally {
    await stop();
    rows.push(row);
  }
}

/**
 * Score: generation rate is what the user feels while reading a suggestion;
 * TTFB is what they feel before it starts. Weight generation 2:1 against the
 * 1 K TTFB, normalised so the fastest value wins each half.
 */
const usable = rows.filter((r) => r.ok && r.gen1024 && r.ttfb1024);
let best = null;
if (usable.length) {
  const bestGen = Math.max(...usable.map((r) => r.gen1024));
  const bestTtfb = Math.min(...usable.map((r) => r.ttfb1024));
  for (const r of usable) {
    r.score = Math.round(((r.gen1024 / bestGen) * 0.66 + (bestTtfb / r.ttfb1024) * 0.34) * 1000) / 1000;
  }
  best = usable.slice().sort((a, b) => b.score - a.score)[0];
}

const out = {
  measuredAt: new Date().toISOString(),
  cpu: os.cpus()[0]?.model ?? 'unknown',
  logicalCores: os.cpus().length,
  task: TASK,
  model: MODEL_ENTRY.id,
  ctx: Number(CTX),
  reps: REPS,
  rows,
  best: best ? { threads: best.threads, score: best.score } : null,
};
const file = path.join(OUT_DIR, argOf('--out', 'phase7-thread-sweep.json'));
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`\nbest: ${best ? `${best.threads} threads (score ${best.score})` : 'none'}`);
console.log(`results → ${file}`);
process.exit(best ? 0 : 1);
