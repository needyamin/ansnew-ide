/**
 * AI model manager — plan.md §4.
 *
 * Owns the model manifest, resolves weight paths in the OS application-data
 * directory, verifies SHA-256 before anything is loaded, and performs
 * resumable downloads with progress reporting.
 *
 * Design notes:
 * - Weights never live inside the source tree; they live under
 *   %LOCALAPPDATA%/Spid3rIDE/models (override with SPID3R_AI_MODELS).
 * - The manifest in the repo (models/manifests/models.json) is the source of
 *   truth for identity and integrity. A weight file whose hash does not match
 *   is never handed to the inference server — a corrupt GGUF can crash the
 *   server, and unverified bytes are never loaded (plan §13).
 */
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getActiveModelsDir } from '../storage-manager.js';
import { recommendLocalAi } from './hardware.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

export function getModelsDir() {
  return getActiveModelsDir(PROJECT_ROOT);
}

export const MODELS_DIR = getModelsDir();
/**
 * Manifest location. Overridable so a packaged build can ship its own manifest
 * and so the download tests can point at a fixture without touching the real
 * one (Phase 8).
 */
const MANIFEST_PATH = process.env.SPID3R_AI_MANIFEST || path.join(PROJECT_ROOT, 'models', 'manifests', 'models.json');

let manifestCache = null;

export async function loadManifest() {
  if (manifestCache) return manifestCache;
  const raw = await fs.readFile(MANIFEST_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  manifestCache = parsed;
  return parsed;
}

/** Test hook — a changed manifest must not stay cached. */
export function resetManifestCache() {
  manifestCache = null;
}

export function pathForModel(entry) {
  return path.join(getModelsDir(), entry.file);
}

/** Reports available and total disk space for the active models directory. */
export async function getModelsDiskSpace() {
  const dir = getModelsDir();
  try {
    await fs.mkdir(dir, { recursive: true });
    const stats = await fs.statfs(dir);
    const bsize = Number(stats.bsize || 0);
    const bavail = Number(stats.bavail ?? stats.bfree ?? 0);
    const blocks = Number(stats.blocks || 0);
    return {
      dir,
      freeBytes: bsize > 0 ? bsize * bavail : null,
      totalBytes: bsize > 0 && blocks > 0 ? bsize * blocks : null,
    };
  } catch {
    return { dir, freeBytes: null, totalBytes: null };
  }
}

/** Manifest entries decorated with on-disk presence and size. */
export async function listModels() {
  const manifest = await loadManifest();
  const out = [];
  for (const entry of manifest.models) {
    const file = pathForModel(entry);
    let present = false;
    let sizeBytes = 0;
    try {
      sizeBytes = statSync(file).size;
      present = sizeBytes > 0;
    } catch {
      present = false;
    }
    out.push({
      id: entry.id,
      task: entry.task,
      tasks: entry.tasks ?? [entry.task],
      backend: entry.backend ?? 'llama-server',
      license: entry.license,
      /** Quantization, for the compatibility matrix in plan §14 Phase 7. */
      quant: entry.quant ?? null,
      fimTokens: entry.fimTokens || [],
      contextTokens: entry.contextTokens,
      manifestBytes: entry.bytes,
      sizeBytes,
      present,
      usable: present,
      verified: null, // set by verifyModel — expensive, never done implicitly
    });
  }
  return out;
}

/**
 * Picks the manifest entry for a task.
 *
 * Tasks: 'completion' (FIM ghost text), 'code' (generate/refactor),
 * 'chat' (explain/diagnose/conversation). An entry may serve several tasks via
 * its `tasks` array; the bundled Qwen2.5-Coder serves all three, so a fresh
 * install never has to reload weights to answer a different kind of request.
 *
 * `preferredId` (the persisted chat-model choice) wins when it is a candidate
 * for the task AND usable on disk; otherwise manifest order decides, so a
 * deleted or missing preference can never wedge startup.
 */
export async function modelForTask(task, preferredId = null) {
  const manifest = await loadManifest();
  const candidates = manifest.models.filter((m) => (m.tasks ?? [m.task]).includes(task));
  const usable = async (entry) => {
    try {
      const st = await fs.stat(pathForModel(entry));
      return st.size > 0;
    } catch {
      return false;
    }
  };
  if (preferredId) {
    const preferred = candidates.find((m) => m.id === preferredId);
    if (preferred && (await usable(preferred))) return preferred;
  }
  if (task === 'chat') {
    const rec = recommendLocalAi(manifest.models);
    if (rec.recommendedModelId) {
      const smart = candidates.find((m) => m.id === rec.recommendedModelId);
      if (smart && (await usable(smart))) return smart;
    }
  }
  for (const entry of candidates) {
    if (await usable(entry)) return entry;
  }
  return null;
}

/** Streaming SHA-256 — hashing a 3 GB file must not block the event loop. */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Verifies a weight file against its manifest hash. Returns { ok, expected, actual }. */
export async function verifyModel(id) {
  const manifest = await loadManifest();
  const entry = manifest.models.find((m) => m.id === id);
  if (!entry) return { ok: false, reason: 'unknown model id' };
  const file = pathForModel(entry);
  try {
    await fs.access(file);
  } catch {
    return { ok: false, reason: 'weight file missing' };
  }
  const actual = await sha256File(file);
  return { ok: actual === entry.sha256, expected: entry.sha256, actual };
}

/**
 * Resumable download with progress callbacks and post-download verification
 * (plan §4 HTTP Range resume; §13 "downloaded model files are verified against
 * the signed manifest before llama-server loads them").
 *
 * Phases reported to `onProgress`:
 *   { phase: 'downloading', receivedBytes, totalBytes, resumedFrom }
 *   { phase: 'verifying' }
 *   { phase: 'done', bytes }
 *
 * The file is never visible under its real name until the SHA-256 matches: a
 * half-downloaded or corrupted GGUF must not be loadable, because llama-server
 * can crash on one and "the AI is broken" is indistinguishable from a bug.
 *
 * @param {string} id
 * @param {(p: object) => void} [onProgress]
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function downloadModel(id, onProgress, { signal } = {}) {
  const manifest = await loadManifest();
  const entry = manifest.models.find((m) => m.id === id);
  if (!entry) throw new Error(`unknown model id: ${id}`);
  await fs.mkdir(getModelsDir(), { recursive: true });
  const dest = pathForModel(entry);
  const partial = `${dest}.part`;

  let resumeFrom = 0;
  try {
    resumeFrom = (await fs.stat(partial)).size;
  } catch {
    /* no partial yet */
  }
  // A partial larger than the expected file is garbage, not a head start.
  if (entry.bytes && resumeFrom > entry.bytes) {
    await fs.rm(partial, { force: true });
    resumeFrom = 0;
  }

  // Preflight free disk space before transferring multi-GB weight files.
  if (entry.bytes) {
    const disk = await getModelsDiskSpace();
    const needed = Math.max(0, entry.bytes - resumeFrom) + 50 * 1024 * 1024;
    if (disk.freeBytes != null && disk.freeBytes < needed) {
      const needGb = (needed / 1e9).toFixed(2);
      const availGb = (disk.freeBytes / 1e9).toFixed(2);
      throw new Error(`not enough free disk space for ${id}: need ~${needGb} GB, only ${availGb} GB available`);
    }
  }

  const abortError = () => Object.assign(new Error('download cancelled'), { name: 'AbortError' });
  if (signal?.aborted) throw abortError();

  const res = await fetch(entry.source, {
    headers: resumeFrom > 0 ? { Range: `bytes=${resumeFrom}-` } : {},
    redirect: 'follow',
    signal,
  });
  if (!res.ok && res.status !== 206) {
    throw new Error(`download failed: HTTP ${res.status} for ${entry.source}`);
  }
  const contentType = res.headers.get('content-type') || '';
  if (/text\/html|application\/xhtml/i.test(contentType)) {
    await fs.rm(partial, { force: true });
    throw new Error(`download returned HTML instead of GGUF weights (${entry.source})`);
  }
  if (res.status === 200 && resumeFrom > 0) {
    // The server ignored our Range header and restarted; the partial is stale.
    resumeFrom = 0;
  }

  const totalBytes = Number(res.headers.get('content-length') || 0) + resumeFrom;
  const handle = await fs.open(partial, resumeFrom > 0 ? 'a' : 'w');
  let received = resumeFrom;
  const reader = res.body.getReader();
  try {
    for (;;) {
      if (signal?.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (done) break;
      await handle.write(value);
      received += value.byteLength;
      onProgress?.({ phase: 'downloading', receivedBytes: received, totalBytes, resumedFrom: resumeFrom });
    }
  } finally {
    await handle.close();
  }

  const finalSize = (await fs.stat(partial)).size;
  if (entry.bytes && finalSize !== entry.bytes) {
    // Keep the .part: a truncated transfer is resumable, a deleted one is not.
    throw new Error(`download incomplete: ${finalSize}/${entry.bytes} bytes (kept for resume)`);
  }

  if (entry.file.toLowerCase().endsWith('.gguf') && finalSize >= 4 && (!entry.bytes || entry.bytes > 1024)) {
    const fd = await fs.open(partial, 'r');
    const hdr = Buffer.alloc(4);
    try {
      await fd.read(hdr, 0, 4, 0);
    } finally {
      await fd.close();
    }
    if (hdr.toString('ascii') !== 'GGUF') {
      await fs.rm(partial, { force: true });
      throw new Error(`download corrupt for ${id}: expected GGUF header, got ${hdr.toString('hex')}`);
    }
  }

  onProgress?.({ phase: 'verifying' });
  const actual = await sha256File(partial);
  if (actual !== entry.sha256) {
    // Wrong bytes are worthless — do not leave them lying around as a resume
    // candidate, or every retry inherits the corruption.
    await fs.rm(partial, { force: true });
    throw new Error(`SHA-256 mismatch for ${id}: expected ${entry.sha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…`);
  }

  await fs.rename(partial, dest);
  onProgress?.({ phase: 'done', bytes: finalSize });

  return { file: dest, bytes: finalSize, verified: true };
}

/** Total bytes of every regular file under `dir` (0 when the dir is absent). */
async function treeSize(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const e of entries) {
    if (e.isDirectory()) continue;
    try {
      total += (await fs.stat(path.join(e.parentPath ?? e.path, e.name))).size;
    } catch {
      /* raced with a concurrent delete — the rm below settles the outcome */
    }
  }
  return total;
}

/**
 * Deletes everything a model owns on disk: the weight file and a stale
 * `<file>.part` from an interrupted download. Returns the bytes actually
 * freed so the UI can say what the delete bought.
 *
 * `modelsDir` is overridable for tests. The resident-engine and
 * download-in-flight guards live in the socket layer, which knows the runtime
 * state: the engine holds the GGUF open (on Windows a delete under an open
 * handle fails messily instead of cleanly), so it refuses while the model is
 * loaded or transferring.
 */
export async function deleteModel(modelId, { modelsDir = getModelsDir() } = {}) {
  const manifest = await loadManifest();
  const entry = manifest.models.find((m) => m.id === modelId);
  if (!entry) throw new Error(`unknown model: ${modelId}`);

  const weightPath = path.join(modelsDir, entry.file);
  const targets = [weightPath, `${weightPath}.part`];

  let freedBytes = 0;
  for (const t of targets) {
    const st = await fs.stat(t).catch(() => null);
    if (!st) continue;
    freedBytes += st.isDirectory() ? await treeSize(t) : st.size;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await fs.rm(t, { recursive: true, force: true });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (lastErr) throw lastErr;
  }
  return { freedBytes };
}
