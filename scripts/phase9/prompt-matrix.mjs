/**
 * Prompt-variant matrix: which system-prompt clause makes the local model reply
 * with a ```matrix fence instead of prose? One server, several questions.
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

const port = 8298;
const child = spawn(BIN, ['-m', model, '--host', '127.0.0.1', '--port', String(port), '-t', '12', '-c', '4096'], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady() {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

const CURRENT =
  'You are a Spid3r programming assistant embedded in an IDE. Spid3r source files use the .matrix extension. Reply concisely. When writing code, use only real Spid3r syntax. Do not invent standard-library functions.';

const CANDIDATE =
  "You are the AI assistant built into Spid3r Studio, an IDE for the Spid3r programming language. Answer the user's question directly in prose, in a friendly and concise tone. Only include a code block when the user asks for code, and keep it short.";

const cases = [
  ['A bare (no system)', null, 'hi'],
  ['B generic system', 'You are a helpful assistant.', 'hi'],
  ['C spid3r+extension only', 'You are a Spid3r programming assistant embedded in an IDE. Spid3r source files use the .matrix extension.', 'hi'],
  ['D style clauses only', 'Reply concisely. When writing code, use only real Spid3r syntax. Do not invent standard-library functions.', 'hi'],
  ['E current full', CURRENT, 'hi'],
  ['F candidate', CANDIDATE, 'hi'],
  ['G candidate + explain', CANDIDATE, 'Explain what a variable is in Spid3r, in two sentences.'],
  ['H current + explain', CURRENT, 'Explain what a variable is in Spid3r, in two sentences.'],
  ['I current + real question', CURRENT, 'How do I print a value to the console?'],
];

try {
  if (!(await waitReady())) {
    console.log('server never became ready');
    process.exit(1);
  }
  for (const [label, sys, user] of cases) {
    const messages = sys ? [{ role: 'system', content: sys }, { role: 'user', content: user }] : [{ role: 'user', content: user }];
    const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages, max_tokens: 110, temperature: 0.2 }),
    });
    const j = await r.json();
    const reply = j.choices?.[0]?.message?.content ?? '';
    const fenced = /^\s*```/.test(reply);
    console.log(`\n${fenced ? 'BAD ' : 'OK  '} [${label}] ${JSON.stringify(reply.slice(0, 130))}`);
  }
} finally {
  child.kill();
  await sleep(500);
  process.exit(0);
}
