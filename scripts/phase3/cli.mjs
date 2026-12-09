#!/usr/bin/env node
/**
 * Phase 3 CLI driver — exercises the AI runtime without the IDE (plan §14
 * Phase 3 deliverable: "a CLI driver exercises every endpoint").
 *
 * Talks to the bridge's /ai WebSocket, exactly as the renderer does. This is
 * both a manual tool and the proof that Component B is UI-independent.
 *
 * Usage (run the bridge first, or use run-verify.mjs):
 *   node scripts/phase3/cli.mjs status
 *   node scripts/phase3/cli.mjs complete --file main.matrix --cursor 120 [--max-tokens 64]
 *   node scripts/phase3/cli.mjs complete --prefix "fn add(a: int, b: int) {\n    " --suffix "\n}"
 *   node scripts/phase3/cli.mjs chat --message "How do I define a class in Spid3r?" [--max-tokens 200]
 *   node scripts/phase3/cli.mjs cancel --id <requestId>
 *
 * Status/complete/chat stream tokens to stdout as they arrive; the final line
 * prints timing (TTFB / total) in JSON.
 */
import WebSocket from 'ws';
import process from 'node:process';

const PORT = Number(process.env.PORT || 5178);
const args = process.argv.slice(2);
const command = args[0];

function flag(name, dflt = undefined) {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : dflt;
}

function usage() {
  console.log('commands: status | complete | chat | cancel');
  console.log('  complete --file main.matrix --cursor 120   (server builds the §9 context)');
  console.log('  complete --prefix "..." --suffix "..."');
  console.log('  chat --message "..." [--max-tokens 200]');
  console.log('  cancel --id <requestId>');
  process.exit(2);
}

if (!command || !['status', 'complete', 'chat', 'cancel'].includes(command)) usage();

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ai`);
const requestId = `cli-${Date.now()}`;
let tokenBytes = 0;
let firstTokenMs = null;
const t0 = Date.now();

ws.on('open', () => {
  if (command === 'status') {
    ws.send(JSON.stringify({ type: 'status' }));
  } else if (command === 'complete') {
    const msg = { type: 'complete', id: requestId, maxTokens: Number(flag('--max-tokens', 96)) };
    if (flag('--file')) {
      msg.file = flag('--file');
      msg.cursorOffset = Number(flag('--cursor', 0));
    } else if (flag('--prefix')) {
      msg.prefix = JSON.parse(flag('--prefix'));
      msg.suffix = flag('--suffix') ? JSON.parse(flag('--suffix')) : '';
    } else {
      console.error('complete needs --file/--cursor or --prefix/--suffix');
      process.exit(2);
    }
    ws.send(JSON.stringify(msg));
  } else if (command === 'chat') {
    ws.send(
      JSON.stringify({
        type: 'chat',
        id: requestId,
        message: flag('--message') || 'Say hello.',
        maxTokens: Number(flag('--max-tokens', 200)),
      })
    );
  } else if (command === 'cancel') {
    ws.send(JSON.stringify({ type: 'cancel', id: flag('--id') }));
    console.log('cancel sent');
    process.exit(0);
  }
});

ws.on('message', (data) => {
  const m = JSON.parse(data.toString());
  switch (m.type) {
    case 'status':
      console.log(JSON.stringify({ status: m.status, models: m.models, hardware: m.hardware }, null, 2));
      process.exit(0);
      break;
    case 'token':
      if (firstTokenMs === null) firstTokenMs = Date.now() - t0;
      tokenBytes += m.data.length;
      process.stdout.write(m.data);
      break;
    case 'done':
      process.stdout.write('\n');
      console.log(
        JSON.stringify({
          done: true,
          ttfbMs: m.ttfbMs,
          totalMs: m.totalMs,
          chars: (m.text || '').length,
          streamedChars: tokenBytes,
        })
      );
      process.exit(0);
      break;
    case 'cancelled':
      console.log(JSON.stringify({ cancelled: true, id: m.id }));
      process.exit(0);
      break;
    case 'ready':
      console.log(JSON.stringify({ ready: m.status }));
      break;
    case 'error':
      console.error(`ERROR: ${m.message}`);
      process.exit(1);
      break;
  }
});

ws.on('error', (err) => {
  console.error(`WEBSOCKET ERROR: ${err.message}`);
  process.exit(1);
});

// Hard cap so a hung server cannot hang the CLI forever.
setTimeout(() => {
  console.error('\nTIMEOUT after 180 s');
  process.exit(1);
}, 180000).unref();
