/** Dump every /ai frame during a colibri chat — where does it stall? */
import WebSocket from 'ws';
const PORT = process.env.PORT || 5178;
const BONSAI = 'ternary-bonsai-2-9b-q2_0';
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
const t0 = Date.now();
const log = (m) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
ws.on('message', (buf) => {
  const m = JSON.parse(buf.toString());
  if (m.type === 'token') return; // counted below
  log(`${m.type} ${m.id ?? ''} ${JSON.stringify(m.status ? { phase: m.status.phase, model: m.status.model?.id, backend: m.status.backend, active: m.status.activeRequests } : m.message ?? m.text ?? '').slice(0, 140)}`);
});
let tokens = 0;
ws.on('open', async () => {
  ws.send(JSON.stringify({ type: 'selectModel', modelId: BONSAI }));
  setTimeout(() => {
    log('sending chat');
    ws.send(JSON.stringify({ type: 'chat', id: 'd1', message: 'hi', maxTokens: 64 }));
  }, 1500);
});
const iv = setInterval(() => {}, 1000);
ws.on('close', () => { clearInterval(iv); });
setTimeout(() => { console.log(`[end] tokens received: ${tokens}`); try { ws.send(JSON.stringify({ type: 'stop' })); } catch {} setTimeout(() => process.exit(0), 3000); }, 150000);
// count tokens
ws.on('message', (buf) => { const m = JSON.parse(buf.toString()); if (m.type === 'token') tokens++; });
