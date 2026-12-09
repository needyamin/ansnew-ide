/**
 * deleteModel — disk reclamation for the model manager.
 *
 * Runs against a throwaway temp directory seeded with dummy files that match
 * REAL manifest entry file/importDir names, so the deletion mechanics (gguf +
 * stale .part + colibri import tree, byte accounting) are tested without ever
 * touching the actual weights under %LOCALAPPDATA%/Spid3rIDE/models.
 *
 * The resident-engine and download-in-flight refusals live in the socket
 * layer (they need runtime/transfer state) and are covered by review, not here.
 *
 * Run: node scripts/phase11/run.mjs
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { testAsync, eq, ok } from './harness.mjs';
import { deleteModel, loadManifest } from '../../server/ai/models.js';

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spid3r-models-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function runModelsTests() {
  console.log('models: deleteModel');

  await testAsync('colibri entry removes gguf, .part and the whole import tree, reporting freed bytes', async () => {
    const manifest = await loadManifest();
    const entry = manifest.models.find((m) => m.id === 'ternary-bonsai-2-9b-q2_0');
    ok(entry && entry.backend === 'colibri', 'fixture expects the colibri manifest entry');
    await withTempDir(async (dir) => {
      const importDir = path.join(dir, entry.importDir || entry.id);
      await fs.mkdir(path.join(importDir, 'nested'), { recursive: true });
      await fs.writeFile(path.join(dir, entry.file), Buffer.alloc(1000));
      await fs.writeFile(path.join(importDir, 'gguf.json'), Buffer.alloc(50));
      await fs.writeFile(path.join(importDir, 'nested', 'tokenizer.json'), Buffer.alloc(200));
      await fs.writeFile(`${path.join(dir, entry.file)}.part`, Buffer.alloc(70));

      const r = await deleteModel(entry.id, { modelsDir: dir });
      eq(r.freedBytes, 1320, 'freed = gguf(1000) + import tree(250) + .part(70)');
      eq((await fs.readdir(dir)).length, 0, 'weights directory is empty after the delete');
    });
  });

  await testAsync('llama entry removes only the gguf and any .part', async () => {
    const manifest = await loadManifest();
    const entry = manifest.models.find((m) => m.id === 'qwen2.5-coder-1.5b-q4km');
    ok(entry && entry.backend == null, 'fixture expects a llama-server entry');
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, entry.file), Buffer.alloc(500));
      await fs.writeFile(`${path.join(dir, entry.file)}.part`, Buffer.alloc(30));
      await fs.mkdir(path.join(dir, 'unrelated-keep-me'), { recursive: true });

      const r = await deleteModel(entry.id, { modelsDir: dir });
      eq(r.freedBytes, 530, 'freed = gguf + .part only');
      const left = await fs.readdir(dir);
      eq(left.length, 1, 'unrelated directories survive');
      eq(left[0], 'unrelated-keep-me', 'the survivor is the unrelated one');
    });
  });

  await testAsync('deleting an absent model frees nothing and does not throw', async () => {
    await withTempDir(async (dir) => {
      const r = await deleteModel('qwen2.5-coder-1.5b-q4km', { modelsDir: dir });
      eq(r.freedBytes, 0, 'nothing on disk, nothing freed');
    });
  });

  await testAsync('unknown model id is rejected with an explicit error', async () => {
    await withTempDir(async (dir) => {
      let threw = null;
      try {
        await deleteModel('no-such-model', { modelsDir: dir });
      } catch (err) {
        threw = err;
      }
      ok(threw, 'unknown id must throw');
      ok(String(threw.message).includes('unknown model'), `error says why: ${threw.message}`);
    });
  });
}
