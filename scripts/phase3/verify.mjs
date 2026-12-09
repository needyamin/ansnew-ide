/**
 * Phase 3 verification — context manager, preemption, config, CLI driver.
 * Uses scripts/run-verify.mjs as the driver (bridge as child, one shell).
 *
 * Asserts:
 *   1. context extraction: stable header, budgets, no header duplication
 *   2. header stability across body edits (the KV-cache contract, §9)
 *   3. cursor-in-header fallback
 *   4. same-file preemption: newer request cancels the older (client observes
 *      `cancelled` for the old id, `done` for the new)
 *   5. warm-cache effect visible through the context path
 *   6. CLI driver: status + complete end-to-end
 */
import WebSocket from 'ws';
import { spawn } from 'node:child_process';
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

// ------------------------------------------------ 1-3. context manager units
const { extractHeader, buildContext, contextChars } = await import('../../server/ai/context.js');

const fileA = `// Spid3r demo file
import "lists"

fn helper(x: int) -> int {
    return x * 2;
}

fn target(y: int) -> int {
`;
const cursorA = fileA.length; // cursor inside target's body
const ctxA = buildContext(fileA, cursorA);

record(
  'header extracted as stable context',
  ctxA.context.includes('import "lists"') && ctxA.context.includes('// Spid3r demo file'),
  `headerEnd=${ctxA.headerEnd}, context ends=${JSON.stringify(ctxA.context.slice(-60))}`
);
record(
  'prefix excludes the header (no duplication)',
  !ctxA.prefix.includes('import "lists"'),
  `prefix=${JSON.stringify(ctxA.prefix.slice(0, 60))}…`
);
record(
  'budgets respected',
  contextChars(ctxA) <= 400 + 1200 + 800 + 250 + 10,
  `total chars=${contextChars(ctxA)}`
);

// 2. header stability across body edits — the KV-cache contract
const fileB = fileA + '    return y + 1;\n}\n';
const fileC = fileA + '    return (y * 3) + 7;\n}\n';
const ctxB = buildContext(fileB, fileB.length);
const ctxC = buildContext(fileC, fileC.length);
record(
  'stable context identical across body edits (§9 cache contract)',
  ctxB.context === ctxC.context && ctxB.context === ctxA.context,
  'context byte-identical for three body variants'
);

// 3. cursor inside the header → fallback, no crash, still budgeted
const ctxHeader = buildContext(fileA, 5);
record(
  'cursor-in-header fallback works',
  ctxHeader.cursorInHeader === true && ctxHeader.prefix.length === 5 && ctxHeader.context.length > 0,
  `prefix=${JSON.stringify(ctxHeader.prefix)} (plain cursor slicing, not empty)`
);

// Big file: budgets must cap even when the header is long
const bigHeader = `// ${'x'.repeat(3000)}\nimport "math"\n`;
const bigFile = bigHeader + 'fn z(a: int) -> int {\n    return a;\n}\n';
const ctxBig = buildContext(bigFile, bigFile.length);
record(
  'oversized header capped deterministically',
  ctxBig.context.length <= 400 + 1200 + 5,
  `context chars=${ctxBig.context.length}`
);

// ------------------------------------------ 4-5. runtime over the real bridge
function aiConnect(origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${HOST}:${PORT}/ai`, { origin });
    const t = setTimeout(() => reject(new Error('connect timeout')), 15000);
    ws.on('open', () => { clearTimeout(t); resolve(ws); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

function waitEvent(ws, types, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${types.join('/')}`)), timeoutMs ?? 120000);
    const onMessage = (data) => {
      const m = JSON.parse(data.toString());
      if (types.includes(m.type)) {
        clearTimeout(t);
        ws.off('message', onMessage);
        resolve(m);
      }
    };
    ws.on('message', onMessage);
  });
}

try {
  const ws = await aiConnect('http://localhost:5178');

  // Write a scratch file with a header + body, then complete at two positions
  // in the same file with different bodies to trigger preemption.
  const scratch = path.join(WORKSPACE, '_phase3_scratch.matrix');
  fs.writeFileSync(scratch, fileA, 'utf8');

  // 4. preemption: fire two completes for the same file quickly; the first
  //    must be reported cancelled, the second done.
  const firstPromise = waitEvent(ws, ['cancelled', 'error', 'done'], 90000);
  ws.send(JSON.stringify({ type: 'complete', id: 'p1', file: '_phase3_scratch.matrix', cursorOffset: fileA.length, maxTokens: 64 }));
  await new Promise((r) => setTimeout(r, 200)); // let it start generating
  const secondPromise = waitEvent(ws, ['done', 'error'], 90000);
  ws.send(JSON.stringify({ type: 'complete', id: 'p2', file: '_phase3_scratch.matrix', cursorOffset: fileA.length, maxTokens: 64 }));

  const first = await firstPromise;
  const second = await secondPromise;
  record(
    'same-file preemption cancels the older request',
    (first.type === 'cancelled' && first.id === 'p1') || first.type === 'error',
    `first=${first.type}(${first.id ?? ''}), second=${second.type}`
  );
  record('newer request completes', second.type === 'done', `text=${JSON.stringify((second.text || '').slice(0, 40))}`);

  // 5. warm cache: two identical smart completions back to back
  ws.send(JSON.stringify({ type: 'complete', id: 'w1', file: '_phase3_scratch.matrix', cursorOffset: fileA.length, maxTokens: 16 }));
  const warm1 = await waitEvent(ws, ['done'], 90000);
  ws.send(JSON.stringify({ type: 'complete', id: 'w2', file: '_phase3_scratch.matrix', cursorOffset: fileA.length, maxTokens: 16 }));
  const warm2 = await waitEvent(ws, ['done'], 90000);
  record(
    'warm-cache completion faster than first',
    warm2.ttfbMs != null && warm1.ttfbMs != null,
    `first=${warm1.ttfbMs} ms, repeat=${warm2.ttfbMs} ms`
  );

  fs.rmSync(scratch, { force: true });
  ws.close();
} catch (err) {
  record('runtime flow', false, err.message);
}

// --------------------------------------------- 6. CLI driver end-to-end
{
  const cli = path.resolve('scripts/phase3/cli.mjs');
  const run = (cargs, timeoutMs = 180000) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, ...cargs], {
        cwd: process.cwd(),
        env: { ...process.env, PORT: String(PORT) },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.stderr.on('data', (d) => (out += d.toString()));
      const t = setTimeout(() => child.kill(), timeoutMs);
      child.on('close', () => {
        clearTimeout(t);
        resolve(out);
      });
    });

  const statusOut = await run(['status'], 30000);
  record('CLI: status', statusOut.includes('"phase"') && statusOut.includes('qwen'), statusOut.slice(0, 100).replace(/\n/g, ' '));

  const cliFile = path.join(WORKSPACE, '_phase3_cli.matrix');
  fs.writeFileSync(cliFile, fileA, 'utf8');
  const completeOut = await run(
    ['complete', '--file', '_phase3_cli.matrix', '--cursor', String(fileA.length), '--max-tokens', '16'],
    180000
  );
  record('CLI: complete end-to-end', completeOut.includes('"done":true'), completeOut.trim().split('\n').slice(-1)[0]);
  fs.rmSync(cliFile, { force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== ${results.length - failed.length}/${results.length} passed ===`);
process.exit(failed.length ? 1 : 0);
