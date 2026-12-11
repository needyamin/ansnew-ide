/**
 * Direct llama-server chat probe — bypasses the bridge entirely.
 * Question: does the local model answer "hi" with a fenced block on its own,
 * or is the bridge's system prompt causing it?
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const BIN = path.join(ROOT, 'vendor/llama/llama-server.exe');
const MODELS = path.join(process.env.LOCALAPPDATA || '', 'Spid3rIDE', 'models');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'models/manifests/models.json'), 'utf8'));
const entry = manifest.models.find((m) => m.id.includes('qwen'));
const model = path.join(MODELS, entry.file);
console.log(`[direct] bin=${BIN}`);
console.log(`[direct] model=${model} exists=${fs.existsSync(model)}`);

const port = 8299;
const child = spawn(BIN, ['-m', model, '--host', '127.0.0.1', '--port', String(port), '-t', '12', '-c', '4096'], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitReady() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

async function ask(label, messages) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages, max_tokens: 96, temperature: 0.2 }),
  });
  const j = await r.json();
  console.log(`\n[${label}] status=${r.status}`);
  console.log(`[${label}] reply=${JSON.stringify(j.choices?.[0]?.message?.content)}`);
  if (j.error) console.log(`[${label}] error=${JSON.stringify(j.error)}`);
}

try {
  const ok = await waitReady();
  console.log(`[direct] ready=${ok}`);
  if (!ok) {
    console.log(log.slice(-2000));
    process.exit(1);
  }
  await ask('bare-user', [{ role: 'user', content: 'hi' }]);
  await ask('sys-plus-user', [
    {
      role: 'system',
      content:
        'You are a Spid3r programming assistant embedded in an IDE. Spid3r source files use the .matrix extension. Reply concisely. When writing code, use only real Spid3r syntax. Do not invent standard-library functions.',
    },
    { role: 'user', content: 'hi' },
  ]);
  await ask('plain-question', [{ role: 'user', content: 'What is 2+2? Answer in one word.' }]);
} finally {
  child.kill();
  await sleep(500);
  process.exit(0);
}
