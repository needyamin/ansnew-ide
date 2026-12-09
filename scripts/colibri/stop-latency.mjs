/**
 * Mid-stream Stop latency — plan gate: "mid-stream Stop cancellation < 200 ms".
 *
 * Measures what the user experiences: the time from sending `cancel` to the
 * pane receiving `cancelled` and the bridge reporting zero active requests.
 * The request is a 512-token generation so the stop lands mid-stream.
 */
import WebSocket from 'ws';

const PORT = process.env.PORT || 5178;
const BONSAI = 'ternary-bonsai-2-9b-q2_0';

const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
const frames = [];
ws.on('message', (buf) => {
  try {
    frames.push({ at: performance.now(), msg: JSON.parse(buf.toString()) });
  } catch {
    /* ignore */
  }
});

const waitFor = (pred, timeoutMs, label) =>
  new Promise((resolve, reject) => {
    const started = performance.now();
    const timer = setInterval(() => {
      const hit = frames.find((f) => f.at >= started && pred(f.msg));
      if (hit) {
        clearInterval(timer);
        clearTimeout(guard);
        resolve(hit);
      }
    }, 5);
    const guard = setTimeout(() => {
      clearInterval(timer);
      reject(new Error(`timeout waiting for ${label}`));
    }, timeoutMs);
  });

try {
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  ws.send(JSON.stringify({ type: 'status' }));
  const st = await waitFor((m) => m.type === 'status', 15000, 'status');
  if (st.msg.status?.model?.id !== BONSAI) {
    ws.send(JSON.stringify({ type: 'selectModel', modelId: BONSAI }));
    await waitFor((m) => m.type === 'status' && m.status?.model?.id === BONSAI, 120000, 'bonsai ready');
  }
  console.log('[setup] colibri engine resident');

  const latencies = [];
  for (let i = 0; i < 3; i++) {
    const id = `stop-${i}`;
    const t0 = performance.now();
    ws.send(JSON.stringify({ type: 'chat', id, message: 'Write a long explanation of how compilers work.', maxTokens: 512 }));
    const first = await waitFor((m) => m.type === 'token' && m.id === id, 60000, 'first token');
    const ttfb = Math.round(first.at - t0);

    // Let a little stream through, then press Stop like a user would.
    await new Promise((r) => setTimeout(r, 400));
    const cancelAt = performance.now();
    ws.send(JSON.stringify({ type: 'cancel', id }));

    const cancelled = await waitFor((m) => m.type === 'cancelled' && m.id === id, 10000, 'cancelled frame');
    const ms = Math.round(cancelled.at - cancelAt);
    latencies.push(ms);
    console.log(`  run ${i}: ttfb=${ttfb}ms stop=${ms}ms`);
  }

  ws.send(JSON.stringify({ type: 'status' }));
  const idle = await waitFor((m) => m.type === 'status' && m.status?.activeRequests === 0, 10000, 'idle status');

  const worst = Math.max(...latencies);
  check('stop cancels mid-stream', latencies.length === 3);
  check('stop latency under 200 ms', worst < 200, `worst ${worst} ms (${latencies.join(', ')})`);
  check('bridge reports no active request after stop', idle.msg.status.activeRequests === 0);

  ws.send(JSON.stringify({ type: 'stop' }));
  await new Promise((r) => setTimeout(r, 2500));
} catch (err) {
  check('stop-latency probe completed', false, err.message.slice(0, 160));
} finally {
  ws.close();
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
