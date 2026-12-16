/**
 * llama.cpp inference engine resolver & automatic provisioner.
 *
 * Ensures local AI works identically across:
 *   - NSIS installer (.exe)
 *   - MSIX package (.msix, where the install directory is read-only)
 *   - Portable ZIP bundle
 *   - Direct repo runs via `start.bat` / `npm run dev`
 *
 * Resolution precedence:
 *   1. Explicit `SPID3R_LLAMA_SERVER` env override (never auto-downloads or falls back)
 *   2. Bundled `<projectRoot>/vendor/llama/llama-server[.exe]`
 *   3. User-writable managed runtime `<dataRoot>/runtime/llama/llama-server[.exe]`
 *
 * When neither bundled nor managed copies exist, `ensureLlamaEngine()` downloads
 * the pinned archive from `models/manifests/models.json`, verifies its SHA-256
 * digest, extracts only the runtime files needed by `llama-server`, validates
 * core DLLs, and promotes the directory atomically.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getInsideIdeDataRoot } from '../storage-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..', '..');

export const LLAMA_BIN_NAME = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';

export const REQUIRED_LLAMA_FILES =
  process.platform === 'win32'
    ? ['llama-server.exe', 'llama-server-impl.dll', 'llama.dll', 'ggml.dll', 'ggml-base.dll']
    : ['llama-server'];

const inflight = new Map();

export function getBundledLlamaDir(projectRoot = DEFAULT_PROJECT_ROOT) {
  return path.join(path.resolve(projectRoot), 'vendor', 'llama');
}

export function getManagedLlamaDir(projectRoot = DEFAULT_PROJECT_ROOT) {
  return path.join(getInsideIdeDataRoot(projectRoot), 'runtime', 'llama');
}

/** True when `dir` holds `llama-server` plus every required sibling runtime DLL. */
export function isLlamaDirValid(dir) {
  if (!dir) return false;
  try {
    for (const file of REQUIRED_LLAMA_FILES) {
      const full = path.join(dir, file);
      if (!existsSync(full)) return false;
      const st = statSync(full);
      if (!st.isFile() || st.size <= 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Decides whether a file from a llama.cpp archive should be kept in the slim runtime bundle. */
export function shouldKeepLlamaEntry(fileName, serverOnly = true, platform = process.platform) {
  if (!serverOnly) return true;
  const low = String(fileName || '').toLowerCase();
  const expectedBin = platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  if (low === expectedBin) return true;
  if (low.startsWith('license')) return true;
  if (platform === 'win32') {
    return low.endsWith('.dll');
  }
  return low.endsWith('.so') || low.includes('.so.') || low.endsWith('.dylib');
}

/**
 * Selects the runtime archive descriptor for the target OS + architecture.
 * Supports `runtime.platforms[`${platform}-${arch}`]` alongside legacy flat `runtime.source`.
 */
export function selectPlatformRuntime(
  runtime,
  { platform = process.platform, arch = process.arch } = {}
) {
  if (!runtime || typeof runtime !== 'object') {
    throw new Error('runtime descriptor missing in models manifest');
  }
  const key = `${platform}-${arch}`;
  const plat = runtime.platforms?.[key];
  if (plat?.source) {
    return {
      ...runtime,
      ...plat,
      platformKey: key,
    };
  }
  if (runtime.source) {
    // Allow synthetic custom/unit-test manifests (e.g., localhost zip fixtures),
    // while catching real win32 URLs when running on non-Windows without a platform entry.
    const isWinArchive = /win-cpu|\.zip$/i.test(runtime.source) && !/localhost|127\.0\.0\.1/i.test(runtime.source);
    if (runtime.platforms && platform !== 'win32' && isWinArchive) {
      throw new Error(
        `No prebuilt llama.cpp archive configured for ${key}; build llama-server locally and set SPID3R_LLAMA_SERVER.`
      );
    }
    return {
      ...runtime,
      platformKey: key,
    };
  }
  throw new Error(`models manifest has no runtime download URL for ${key}`);
}

/**
 * Resolves the active `llama-server` executable path.
 *
 * When `SPID3R_LLAMA_SERVER` is explicitly set, we honor it strictly without
 * falling back or auto-downloading so diagnostic overrides and Phase 13 missing-
 * binary tests behave deterministically.
 */
export function resolveLlamaServerPath(projectRoot = DEFAULT_PROJECT_ROOT) {
  const bundledDir = getBundledLlamaDir(projectRoot);
  const managedDir = getManagedLlamaDir(projectRoot);
  const bundledPath = path.join(bundledDir, LLAMA_BIN_NAME);
  const managedPath = path.join(managedDir, LLAMA_BIN_NAME);

  const envOverride = String(process.env.SPID3R_LLAMA_SERVER || '').trim();
  if (envOverride) {
    return {
      path: envOverride,
      dir: path.dirname(envOverride),
      source: 'env',
      exists: existsSync(envOverride),
      bundledPath,
      managedPath,
    };
  }

  if (isLlamaDirValid(bundledDir)) {
    return {
      path: bundledPath,
      dir: bundledDir,
      source: 'bundled',
      exists: true,
      bundledPath,
      managedPath,
    };
  }

  if (isLlamaDirValid(managedDir)) {
    return {
      path: managedPath,
      dir: managedDir,
      source: 'managed',
      exists: true,
      bundledPath,
      managedPath,
    };
  }

  // Fallback for custom dev setups where only llama-server.exe was dropped in vendor/llama.
  if (existsSync(bundledPath)) {
    return {
      path: bundledPath,
      dir: bundledDir,
      source: 'bundled',
      exists: true,
      bundledPath,
      managedPath,
    };
  }

  return {
    path: bundledPath,
    dir: bundledDir,
    source: 'missing',
    exists: false,
    bundledPath,
    managedPath,
  };
}

/** Reads the platform-matched `runtime` descriptor from the active models manifest. */
export async function readRuntimeManifest({
  projectRoot = DEFAULT_PROJECT_ROOT,
  manifestPath = null,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const file =
    manifestPath ||
    process.env.SPID3R_AI_MANIFEST ||
    path.join(path.resolve(projectRoot), 'models', 'manifests', 'models.json');
  const raw = await fs.readFile(file, 'utf8');
  const parsed = JSON.parse(raw);
  return selectPlatformRuntime(parsed?.runtime ?? null, { platform, arch });
}

function runExecFile(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout: 120000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${bin} failed: ${String(stderr || stdout || err.message).trim()}`));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Extracts an archive with `tar`. On Windows we run tar from the archive's
 * folder using relative paths: GNU tar (e.g. Git Bash in PATH) treats a drive
 * letter like `C:` as a remote host, while Windows' built-in bsdtar accepts
 * relative paths just as happily. Cross-drive layouts keep absolute paths
 * because bsdtar handles those and no relative path exists.
 */
async function runTarExtract(archivePath, destDir, extractFlags) {
  const archiveAbs = path.resolve(archivePath);
  const destAbs = path.resolve(destDir);
  const archiveDir = path.dirname(archiveAbs);
  const relDest = path.relative(archiveDir, destAbs);
  const canUseRelative = process.platform === 'win32' && relDest && !path.isAbsolute(relDest);
  if (!canUseRelative) {
    await runExecFile('tar', [...extractFlags, archiveAbs, '-C', destAbs]);
    return;
  }
  await runExecFile('tar', [...extractFlags, path.basename(archiveAbs), '-C', relDest], { cwd: archiveDir });
}

async function extractArchive(archivePath, destDir, archiveKind = null) {
  await fs.mkdir(destDir, { recursive: true });
  const low = String(archivePath || '').toLowerCase();
  const isTarGz = archiveKind === 'tar.gz' || low.endsWith('.tar.gz') || low.endsWith('.tgz');
  if (isTarGz) {
    await runTarExtract(archivePath, destDir, ['-xzf']);
    return;
  }
  // Prefer Windows 10/11 built-in tar.exe (fast, no PowerShell profile/escaping quirks)
  // and fall back to Expand-Archive if tar is unavailable.
  try {
    await runTarExtract(archivePath, destDir, ['-xf']);
    return;
  } catch (tarErr) {
    if (process.platform !== 'win32') {
      try {
        await runExecFile('unzip', ['-q', '-o', archivePath, '-d', destDir]);
        return;
      } catch {
        throw tarErr;
      }
    }
  }
  // Expand-Archive refuses files without a .zip extension, but downloads land
  // in an atomic "<name>.zip.part" temp file — link/copy to a .zip sibling.
  let psArchive = archivePath;
  let psTemp = null;
  if (!low.endsWith('.zip')) {
    psArchive = `${archivePath}.zip`;
    try {
      await fs.link(archivePath, psArchive);
    } catch {
      await fs.copyFile(archivePath, psArchive);
    }
    psTemp = psArchive;
  }
  try {
    const psScript = `Expand-Archive -LiteralPath '${psArchive.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
    await runExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript]);
  } finally {
    if (psTemp) await fs.rm(psTemp, { force: true }).catch(() => {});
  }
}

async function findDirContaining(rootDir, targetFileName, depth = 0) {
  if (depth > 4) return null;
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isFile() && e.name.toLowerCase() === targetFileName.toLowerCase()) {
      return rootDir;
    }
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const hit = await findDirContaining(path.join(rootDir, e.name), targetFileName, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

async function downloadAndHash(url, destFile, { expectedSha256 = null, onProgress = null, signal = null } = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: signal ?? AbortSignal.timeout(180000),
    headers: { 'User-Agent': 'ANSNEW-IDE/0.1' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  if (!res.body) {
    throw new Error(`empty response body downloading ${url}`);
  }

  const totalBytes = Number(res.headers.get('content-length') || 0) || null;
  const hash = createHash('sha256');
  let receivedBytes = 0;

  await fs.mkdir(path.dirname(destFile), { recursive: true });
  const ws = createWriteStream(destFile);
  const finished = new Promise((resolve, reject) => {
    ws.once('finish', resolve);
    ws.once('error', reject);
  });

  try {
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      receivedBytes += buf.length;
      if (!ws.write(buf)) {
        await new Promise((r) => ws.once('drain', r));
      }
      if (onProgress) onProgress({ receivedBytes, totalBytes });
    }
    ws.end();
    await finished;
  } catch (err) {
    ws.destroy();
    await fs.rm(destFile, { force: true }).catch(() => {});
    throw err;
  }

  const digest = hash.digest('hex');
  if (expectedSha256 && digest.toLowerCase() !== String(expectedSha256).toLowerCase()) {
    await fs.rm(destFile, { force: true }).catch(() => {});
    throw new Error(`SHA-256 mismatch for ${url} (expected ${expectedSha256}, got ${digest})`);
  }
  return { bytes: receivedBytes, sha256: digest };
}

/**
 * Ensures a complete `llama-server` runtime exists inside `targetDir`.
 * Uses a single-flight lock per directory and promotes extracted files atomically.
 */
export async function ensureLlamaEngine({
  projectRoot = DEFAULT_PROJECT_ROOT,
  targetDir = null,
  manifestPath = null,
  serverOnly = true,
  force = false,
  onLog = () => {},
  onProgress = null,
  signal = null,
} = {}) {
  const dest = path.resolve(targetDir || getManagedLlamaDir(projectRoot));
  if (!force && isLlamaDirValid(dest)) {
    return {
      ok: true,
      alreadyInstalled: true,
      dir: dest,
      binPath: path.join(dest, LLAMA_BIN_NAME),
      filesCopied: 0,
    };
  }

  if (inflight.has(dest)) {
    return inflight.get(dest);
  }

  const runPromise = (async () => {
    const runtime = await readRuntimeManifest({ projectRoot, manifestPath });
    const parent = path.dirname(dest);
    await fs.mkdir(parent, { recursive: true });
    const token = `${process.pid}-${randomBytes(4).toString('hex')}`;
    const isTarGz =
      runtime.archive === 'tar.gz' || String(runtime.source || '').toLowerCase().endsWith('.tar.gz');
    const archiveExt = isTarGz ? '.tar.gz' : '.zip';
    const tmpZip = path.join(parent, `.llama-dl-${token}${archiveExt}.part`);
    const tmpExtract = path.join(parent, `.llama-extract-${token}`);
    const tmpStage = path.join(parent, `.llama-stage-${token}`);
    const tmpBackup = path.join(parent, `.llama-old-${token}`);

    try {
      onLog(`[ai] downloading llama.cpp engine (${runtime.build || 'pinned'}, ${runtime.platformKey}) from ${runtime.source}`);
      const dl = await downloadAndHash(runtime.source, tmpZip, {
        expectedSha256: runtime.sha256 || null,
        onProgress,
        signal,
      });
      onLog(`[ai] downloaded ${(dl.bytes / 1048576).toFixed(1)} MB (sha256 verified) — extracting…`);

      await extractArchive(tmpZip, tmpExtract, runtime.archive || null);
      const binFolder = await findDirContaining(tmpExtract, LLAMA_BIN_NAME);
      if (!binFolder) {
        throw new Error(`archive from ${runtime.source} did not contain ${LLAMA_BIN_NAME}`);
      }

      await fs.mkdir(tmpStage, { recursive: true });
      const entries = await fs.readdir(binFolder, { withFileTypes: true });
      let filesCopied = 0;
      for (const entry of entries) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        if (!shouldKeepLlamaEntry(entry.name, serverOnly)) continue;
        const srcEntry = path.join(binFolder, entry.name);
        const dstEntry = path.join(tmpStage, entry.name);
        if (entry.isSymbolicLink()) {
          const linkTarget = await fs.readlink(srcEntry);
          await fs.symlink(linkTarget, dstEntry);
        } else {
          await fs.copyFile(srcEntry, dstEntry);
        }
        filesCopied += 1;
      }

      if (process.platform !== 'win32' && existsSync(path.join(tmpStage, LLAMA_BIN_NAME))) {
        await fs.chmod(path.join(tmpStage, LLAMA_BIN_NAME), 0o755);
      }

      if (!isLlamaDirValid(tmpStage)) {
        const missing = REQUIRED_LLAMA_FILES.filter((f) => !existsSync(path.join(tmpStage, f)));
        throw new Error(`extracted llama runtime is incomplete — missing: ${missing.join(', ')}`);
      }

      // Atomic promotion: move any existing partial folder aside, rename stage into place, then remove backup.
      let movedBackup = false;
      if (existsSync(dest)) {
        try {
          await fs.rename(dest, tmpBackup);
          movedBackup = true;
        } catch {
          await fs.rm(dest, { recursive: true, force: true });
        }
      }
      try {
        await fs.rename(tmpStage, dest);
      } catch (renameErr) {
        // Restore backup if promotion fails.
        if (movedBackup && existsSync(tmpBackup) && !existsSync(dest)) {
          await fs.rename(tmpBackup, dest).catch(() => {});
        }
        throw renameErr;
      }

      onLog(`[ai] inference engine ready at ${dest} (${filesCopied} files)`);
      return {
        ok: true,
        alreadyInstalled: false,
        dir: dest,
        binPath: path.join(dest, LLAMA_BIN_NAME),
        filesCopied,
        sha256: dl.sha256,
        bytes: dl.bytes,
      };
    } finally {
      await fs.rm(tmpZip, { force: true }).catch(() => {});
      await fs.rm(tmpExtract, { recursive: true, force: true }).catch(() => {});
      await fs.rm(tmpStage, { recursive: true, force: true }).catch(() => {});
      await fs.rm(tmpBackup, { recursive: true, force: true }).catch(() => {});
    }
  })();

  inflight.set(dest, runPromise);
  try {
    return await runPromise;
  } finally {
    if (inflight.get(dest) === runPromise) inflight.delete(dest);
  }
}
