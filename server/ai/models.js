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
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

export const MODELS_DIR = process.env.SPID3R_AI_MODELS || path.join(os.homedir(), 'AppData', 'Local', 'Spid3rIDE', 'models');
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
  return path.join(MODELS_DIR, entry.file);
}

/**
 * Colibri backends do not serve a GGUF directly: after the verified download,
 * `coli import` turns it into a model directory (tokenizer + metadata; the
 * weights are linked, not copied). `backend === 'colibri'` entries are only
 * usable once that directory exists.
 */
export function importDirFor(entry) {
  return path.join(MODELS_DIR, entry.importDir || entry.id);
}

export function isColibriBackend(entry) {
  return (entry.backend ?? 'llama-server') === 'colibri';
}

async function importedPresent(entry) {
  try {
    const st = await fs.stat(path.join(importDirFor(entry), 'gguf.json'));
    return st.size > 0;
  } catch {
    return false;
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
    const colibri = isColibriBackend(entry);
    // A colibri entry is not usable until `coli import` has produced its model
    // directory — a downloaded GGUF alone would be a dead 2.5 GB file.
    const imported = colibri ? await importedPresent(entry) : true;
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
      imported,
      usable: colibri ? present && imported : present,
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
 * its `tasks` array — Phase 6 routes code tasks to the code model, which is
 * both better at code and 3–5× faster on this CPU [Phase 1 measured 28 vs 5.9
 * tok/s at 1 K], instead of paying a Gemma reload for every refactor.
 *
 * `preferredId` (the persisted chat-model choice) wins when it is a candidate
 * for the task AND usable on disk; otherwise manifest order decides, so a
 * deleted or half-imported preference can never wedge startup.
 */
export async function modelForTask(task, preferredId = null) {
  const manifest = await loadManifest();
  const candidates = manifest.models.filter((m) => (m.tasks ?? [m.task]).includes(task));
  const usable = async (entry) => {
    if (isColibriBackend(entry)) {
      const [gguf, imported] = await Promise.all([fs.stat(pathForModel(entry)).catch(() => null), importedPresent(entry)]);
      return Boolean(imported && gguf && gguf.size > 0);
    }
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
  await fs.mkdir(MODELS_DIR, { recursive: true });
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

  // Colibri weights need one import pass before they are servable. It links
  // the GGUF and writes tokenizer + metadata, so it is quick, but it can fail
  // (colibri runtime missing, Python missing) and must fail the download
  // loudly rather than leave a "present" model nothing can serve.
  if (isColibriBackend(entry)) {
    onProgress?.({ phase: 'importing' });
    await importColibriModel(entry);
    onProgress?.({ phase: 'imported', importDir: importDirFor(entry) });
  }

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
 * Deletes everything a model owns on disk: the weight file, a stale
 * `<file>.part` from an interrupted download, and — for colibri backends —
 * the imported model directory `coli import` produced. Returns the bytes
 * actually freed so the UI can say what the delete bought.
 *
 * `modelsDir` is overridable for tests. The resident-engine and
 * download-in-flight guards live in the socket layer, which knows the runtime
 * state: the engine holds the GGUF open (on Windows a delete under an open
 * handle fails messily instead of cleanly), so it refuses while the model is
 * loaded or transferring.
 */
export async function deleteModel(modelId, { modelsDir = MODELS_DIR } = {}) {
  const manifest = await loadManifest();
  const entry = manifest.models.find((m) => m.id === modelId);
  if (!entry) throw new Error(`unknown model: ${modelId}`);

  const weightPath = path.join(modelsDir, entry.file);
  const targets = [weightPath, `${weightPath}.part`];
  if (isColibriBackend(entry)) targets.push(path.join(modelsDir, entry.importDir || entry.id));

  let freedBytes = 0;
  for (const t of targets) {
    const st = await fs.stat(t).catch(() => null);
    if (!st) continue;
    freedBytes += st.isDirectory() ? await treeSize(t) : st.size;
    await fs.rm(t, { recursive: true, force: true });
  }
  return { freedBytes };
}

/**
 * Runs `coli import --out <dir> <gguf>` for a colibri manifest entry.
 * Resolves when the model directory is usable (gguf.json present), rejects
 * with the tail of the importer's output otherwise.
 */
export async function importColibriModel(entry, { signal } = {}) {
  const colibriDir = process.env.SPID3R_COLIBRI_DIR || path.join(PROJECT_ROOT, 'vendor', 'colibri');
  const launcher = path.join(colibriDir, 'coli.cmd');
  try {
    await fs.access(launcher);
  } catch {
    throw new Error(`colibri runtime not found at ${colibriDir} — extract the colibri release zip there first`);
  }
  const outDir = importDirFor(entry);
  await fs.mkdir(outDir, { recursive: true });
  const child = spawn('cmd.exe', ['/c', 'coli.cmd', 'import', '--out', outDir, pathForModel(entry)], {
    cwd: colibriDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
  });
  let out = '';
  child.stdout?.on('data', (d) => {
    out += d.toString();
    if (out.length > 8000) out = out.slice(-4000);
  });
  child.stderr?.on('data', (d) => {
    out += d.toString();
    if (out.length > 8000) out = out.slice(-4000);
  });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (c) => resolve(c));
  });
  if (!(await importedPresent(entry))) {
    throw new Error(`colibri import failed (exit ${code}): ${out.slice(-400)}`);
  }
  return { importDir: outDir };
}
