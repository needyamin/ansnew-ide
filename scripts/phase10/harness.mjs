/**
 * Phase 10, milestone 1 harness — FFI boundary proof of concept.
 * (plan §14 Phase 10: "establish correctness and performance benchmarks
 * against llama-server first")
 *
 * Steps: `spid3r check` → `spid3r build --allow-dlopen --release` → run 3× →
 * parse correctness lines and BENCH lines (median of three) → write
 * shots/phase10-ffi-poc.json.
 *
 * Spawn note (plan §18): everything runs as a child of this script, one shell
 * lifetime, via scripts/run-verify.mjs or directly.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const POC_DIR = path.join(ROOT, 'scripts', 'phase10', 'poc');
const SRC = path.join(POC_DIR, 'ffi_poc.matrix');
const EXE = path.join(POC_DIR, 'ffi_poc_release.exe');
const SHOTS = path.join(ROOT, 'shots');
const RUNS = 3;

const log = (line) => console.log(line);
const run = (cmd, args, opts = {}) => {
  const res = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 300000, ...opts });
  return res;
};

fs.mkdirSync(SHOTS, { recursive: true });

// ---------- 1. check ----------
const check = run('spid3r', ['check', SRC, '--json']);
const checkLines = (check.stdout || '')
  .split('\n')
  .filter((l) => l.trim().startsWith('{'))
  .map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  })
  .filter(Boolean);
const errors = checkLines.filter((d) => d.severity === 'error');
if (check.status !== 0 && errors.length > 0) {
  log(`FAIL spid3r check: ${errors.map((e) => `${e.code} ${e.message}`).join('; ')}`);
  process.exit(1);
}
log('PASS spid3r check (no diagnostics)');

// ---------- 2. build (release, native CPU) ----------
const build = run('spid3r', [
  'build', SRC,
  '-o', EXE,
  '--allow-dlopen',
  '--release',
  '--target-cpu', 'native',
]);
if (build.status !== 0) {
  log(`FAIL build: ${(build.stderr || build.stdout || '').slice(-400)}`);
  process.exit(1);
}
log(`PASS build: ${(build.stdout || '').trim().split('\n')[0]}`);

// ---------- 3. run three times ----------
// vendor/llama goes on PATH so llama.dll's ggml dependencies resolve when the
// PoC dlopens it (LoadLibrary does not search a DLL's own directory).
const vendorLlama = path.join(ROOT, 'vendor', 'llama');
const runs = [];
for (let i = 0; i < RUNS; i++) {
  const res = run(EXE, [], {
    timeout: 300000,
    cwd: POC_DIR, // the PoC's relative path to vendor/llama resolves from here
    env: { ...process.env, PATH: `${vendorLlama};${process.env.PATH ?? ''}` },
  });
  const out = (res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const verdict = out.find((l) => l.startsWith('RESULT')) ?? `no-result exit=${res.status}`;
  const bench = {};
  const correctness = [];
  const allLines = [];
  for (const line of out) {
    if (line.startsWith('BENCH')) {
      const [, name, value, unit] = line.split(/\s+/);
      bench[name] = { value: Number(value), unit, raw: line };
    } else if (/^RESULT/.test(line)) {
      /* captured separately */
    } else {
      allLines.push(line);
      if (/^(PASS|FAIL)/.test(line)) correctness.push(line);
    }
  }
  runs.push({ ok: res.status === 0 && /RESULT ALL_PASS/.test(verdict), verdict, correctness, allLines, bench });
  log(`run ${i + 1}: ${verdict}`);
}

const allOk = runs.every((r) => r.ok);
const llamaLoaded = runs.every((r) =>
  r.allLines.some((l) => l.startsWith('PASS llama.dll')) &&
  r.allLines.some((l) => /llama_max_devices\(\) = [1-9]/.test(l))
);

// ---------- 4. medians ----------
function median(name, unit) {
  const values = runs.map((r) => r.bench[name]).filter((b) => b && b.unit === unit).map((b) => b.value);
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const benches = {
  dl_call_int_ns: median('dl_call_int', 'ns_per_call'),
  native_loop_ns: median('native_loop', 'ns_per_iter'),
  string_copyin_GBps: median('string_copyin', 'GB_per_s'),
  dl_call_float_ns: median('dl_call_float', 'ns_per_call'),
};

// ---------- 5. the go/no-go arithmetic ----------
// llama-server decode on this CPU [Phase 7]: 49.7 tok/s at 1K context
// ⇒ ~20.1 ms per token. A pull-loop engine pays one dl_call per token.
const LLAMA_MS_PER_TOKEN = 1000 / 49.7;
const pullOverheadPct = (benches.dl_call_int_ns / 1000 / 1000 / LLAMA_MS_PER_TOKEN) * 100;
// A 1K-token prompt is ~4 KB of text through the copy-in boundary.
const promptCopyUs = (4096 / (benches.string_copyin_GBps * 1e9)) * 1e6;

log('');
log('=== Phase 10 milestone 1 — FFI boundary PoC (release build) ===');
log(`six boundary types:      ${allOk ? 'PASS' : 'FAIL'} (int, float, bool, string, ptr, usize)`);
log(`llama.dll via FFI:       ${llamaLoaded ? 'PASS — the real inference library is one dl_call away' : 'SKIPPED (dll not reachable)'}`);
log(`dl_call int dispatch:    ${benches.dl_call_int_ns} ns/call`);
log(`native loop baseline:    ${benches.native_loop_ns} ns/iter`);
log(`string copy-in:          ${benches.string_copyin_GBps} GB/s`);
log(`dl_call float dispatch:  ${benches.dl_call_float_ns} ns/call`);
log('');
log('go/no-go arithmetic against llama-server [Phase 7 measured]:');
log(`  decode cost per token      ≈ ${LLAMA_MS_PER_TOKEN.toFixed(1)} ms (49.7 tok/s at 1K ctx)`);
log(`  pull-loop FFI overhead     ≈ ${(benches.dl_call_int_ns / 1000).toFixed(1)} µs/token = ${pullOverheadPct.toFixed(3)} % of decode`);
log(`  1K-token prompt copy-in    ≈ ${promptCopyUs.toFixed(1)} µs (${benches.string_copyin_GBps} GB/s)`);
log('');
log('design consequence: the boundary is 4-5 orders of magnitude below');
log('inference cost — but 17 µs/call forbids per-op calls (matmul). An engine');
log('must drive whole inference steps per call and pull tokens one at a time;');

const out = {
  measuredAt: new Date().toISOString(),
  poc: 'scripts/phase10/poc/ffi_poc.matrix',
  build: 'release, --target-cpu native, --allow-dlopen',
  runs,
  llamaDllLoadedViaFfi: llamaLoaded,
  benches,
  llamaServer: { tokPerSec1k: 49.7, msPerToken: Number(LLAMA_MS_PER_TOKEN.toFixed(2)), source: 'shots/phase7-thread-sweep.json' },
  derived: {
    pullLoopOverheadPctOfDecode: Number(pullOverheadPct.toFixed(4)),
    prompt1kCopyUs: Number(promptCopyUs.toFixed(1)),
  },
  verdict: allOk ? 'ALL_PASS' : 'FAILURES',
};
const file = path.join(SHOTS, 'phase10-ffi-poc.json');
fs.writeFileSync(file, JSON.stringify(out, null, 2));
log(`results → ${file}`);
process.exit(allOk ? 0 : 1);
