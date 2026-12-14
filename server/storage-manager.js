/**
 * Unified Self-Contained IDE Storage Manager.
 *
 * Keeps all downloaded Local AI Models (.gguf), AppStudio & Spid3rWeb SDKs,
 * uploaded archives, and staging caches inside `<projectRoot>/.spid3r-data/` by default
 * so everything installs in one portable folder and deletes cleanly on uninstall.
 *
 * Also supports smart legacy detection (existing %LOCALAPPDATA%/Spid3rIDE/models weights),
 * one-click relocation to any drive/folder, reset back inside the IDE, and clean purge.
 */
import fs from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getLegacyModelsDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'Spid3rIDE', 'models');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Spid3rIDE', 'models');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'spid3r-ide', 'models');
}

export function getLegacySdkDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'Spid3rIDE', 'sdk');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Spid3rIDE', 'sdk');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'spid3r-ide', 'sdk');
}

export function getInsideIdeDataRoot(projectRoot) {
  const override = String(process.env.SPID3R_DATA_DIR || '').trim();
  if (override) return path.resolve(override);
  return path.join(path.resolve(projectRoot), '.spid3r-data');
}

export function getStorageConfigPath(projectRoot) {
  return path.join(getInsideIdeDataRoot(projectRoot), 'storage.json');
}

export function readStorageConfigSync(projectRoot) {
  const cfgPath = getStorageConfigPath(projectRoot);
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    return {
      schemaVersion: 1,
      mode: parsed?.mode === 'custom' ? 'custom' : 'inside-ide',
      customRoot: parsed?.customRoot || null,
      modelsDir: parsed?.modelsDir || null,
      sdkDir: parsed?.sdkDir || null,
      toolchainDir: parsed?.toolchainDir || null,
      configured: true,
    };
  } catch {
    return {
      schemaVersion: 1,
      mode: 'inside-ide',
      customRoot: null,
      modelsDir: null,
      sdkDir: null,
      toolchainDir: null,
      configured: false,
    };
  }
}

function listGgufFilesSync(dir) {
  try {
    if (!existsSync(dir)) return [];
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.gguf'))
      .map((e) => {
        const full = path.join(dir, e.name);
        let bytes = 0;
        try {
          bytes = statSync(full).size;
        } catch {
          bytes = 0;
        }
        return { name: e.name, path: full, bytes };
      });
  } catch {
    return [];
  }
}

export function getActiveModelsDir(projectRoot) {
  if (process.env.SPID3R_AI_MODELS) {
    return path.resolve(process.env.SPID3R_AI_MODELS);
  }
  const cfg = readStorageConfigSync(projectRoot);
  if (cfg.configured) {
    if (cfg.modelsDir) return path.resolve(cfg.modelsDir);
    if (cfg.mode === 'custom' && cfg.customRoot) return path.join(path.resolve(cfg.customRoot), 'models');
    return path.join(getInsideIdeDataRoot(projectRoot), 'models');
  }
  // Smart zero-data-loss default: if storage.json isn't written yet and legacy AppData has .gguf weights,
  // keep using them automatically while offering 1-click "Migrate into IDE folder" in the Hub.
  const legacyDir = getLegacyModelsDir();
  if (listGgufFilesSync(legacyDir).length > 0) {
    return legacyDir;
  }
  return path.join(getInsideIdeDataRoot(projectRoot), 'models');
}

export function getActiveSdkDir(projectRoot) {
  if (process.env.SPID3R_SDK_HOME) {
    return path.resolve(process.env.SPID3R_SDK_HOME);
  }
  const cfg = readStorageConfigSync(projectRoot);
  if (cfg.configured) {
    if (cfg.sdkDir) return path.resolve(cfg.sdkDir);
    if (cfg.mode === 'custom' && cfg.customRoot) return path.join(path.resolve(cfg.customRoot), 'sdk');
    return path.join(getInsideIdeDataRoot(projectRoot), 'sdk');
  }
  return path.join(getInsideIdeDataRoot(projectRoot), 'sdk');
}

export function getActiveToolchainDir(projectRoot) {
  if (process.env.SPID3R_TOOLCHAIN_DIR) {
    return path.resolve(process.env.SPID3R_TOOLCHAIN_DIR);
  }
  const cfg = readStorageConfigSync(projectRoot);
  if (cfg.configured) {
    if (cfg.toolchainDir) return path.resolve(cfg.toolchainDir);
    if (cfg.mode === 'custom' && cfg.customRoot) return path.join(path.resolve(cfg.customRoot), 'toolchain');
    return path.join(getInsideIdeDataRoot(projectRoot), 'toolchain');
  }
  return path.join(getInsideIdeDataRoot(projectRoot), 'toolchain');
}

async function dirSizeBytes(targetDir) {
  if (!targetDir || !existsSync(targetDir)) return 0;
  let total = 0;
  async function walk(cur) {
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      try {
        if (e.isDirectory()) {
          await walk(full);
        } else if (e.isFile()) {
          const st = await fs.stat(full);
          total += st.size;
        }
      } catch {
        /* ignore unreadable */
      }
    }
  }
  await walk(targetDir);
  return total;
}

async function copyDirRecursive(src, dst) {
  if (!existsSync(src)) return;
  const st = await fs.stat(src);
  if (st.isDirectory()) {
    await fs.mkdir(dst, { recursive: true });
    for (const entry of await fs.readdir(src)) {
      await copyDirRecursive(path.join(src, entry), path.join(dst, entry));
    }
  } else if (st.isFile()) {
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
}

function realpathNearestSync(target) {
  let current = path.resolve(target);
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = realpathSync.native ? realpathSync.native(current) : realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return path.resolve(target);
}

function normalizeComparePath(p) {
  const real = realpathNearestSync(p);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function sameCanonicalPath(a, b) {
  return normalizeComparePath(a) === normalizeComparePath(b);
}

export async function moveDirContents(srcDir, dstDir) {
  if (!existsSync(srcDir)) {
    await fs.mkdir(dstDir, { recursive: true });
    return;
  }
  const realSrc = realpathNearestSync(srcDir);
  const realDst = realpathNearestSync(dstDir);
  if (sameCanonicalPath(realSrc, realDst)) return;
  const cmpSrc = normalizeComparePath(realSrc);
  const cmpDst = normalizeComparePath(realDst);
  const rel = path.relative(cmpSrc, cmpDst);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw new Error(`Cannot relocate into a subdirectory of the current storage folder (${dstDir}).`);
  }

  await fs.mkdir(realDst, { recursive: true });
  await copyDirRecursive(realSrc, realDst);
  await fs.rm(realSrc, { recursive: true, force: true });
}

function assertSafeCustomTarget(targetRoot) {
  const raw = String(targetRoot || '').trim();
  if (!raw) throw new Error('Target directory path is required.');
  if (!path.isAbsolute(raw)) {
    throw new Error('Relocation path must be an absolute path.');
  }
  const resolved = path.resolve(raw);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error(`Refusing to use filesystem root (${parsed.root}) directly. Pick a dedicated folder.`);
  }
  return resolved;
}

function rewriteSdkStatePaths(obj, oldPrefix, newPrefix) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map((v) => rewriteSdkStatePaths(v, oldPrefix, newPrefix));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if ((k === 'path' || k === 'binPath' || k === 'dir') && typeof v === 'string') {
      const resolvedV = normalizeComparePath(v);
      const resolvedOld = normalizeComparePath(oldPrefix);
      const rel = path.relative(resolvedOld, resolvedV);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        const origRel = path.relative(realpathNearestSync(oldPrefix), realpathNearestSync(v));
        out[k] = path.join(newPrefix, origRel);
      } else {
        out[k] = v;
      }
    } else {
      out[k] = rewriteSdkStatePaths(v, oldPrefix, newPrefix);
    }
  }
  return out;
}

export function createStorageManager({ projectRoot }) {
  const absProjectRoot = path.resolve(projectRoot);
  const insideRoot = getInsideIdeDataRoot(absProjectRoot);
  const cfgPath = getStorageConfigPath(absProjectRoot);

  async function writeStorageConfig(nextCfg) {
    await fs.mkdir(insideRoot, { recursive: true });
    const payload = {
      schemaVersion: 1,
      mode: nextCfg.mode === 'custom' ? 'custom' : 'inside-ide',
      customRoot: nextCfg.customRoot || null,
      modelsDir: nextCfg.modelsDir || null,
      sdkDir: nextCfg.sdkDir || null,
      toolchainDir: nextCfg.toolchainDir || null,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, cfgPath);
    return payload;
  }

  async function getStorageOverview() {
    const cfg = readStorageConfigSync(absProjectRoot);
    const modelsDir = getActiveModelsDir(absProjectRoot);
    const sdkDir = getActiveSdkDir(absProjectRoot);
    const toolchainDir = getActiveToolchainDir(absProjectRoot);
    const uploadsDir = path.join(insideRoot, 'uploads');

    const [modelsBytes, sdkBytes, toolchainBytes, cacheBytes] = await Promise.all([
      dirSizeBytes(modelsDir),
      dirSizeBytes(sdkDir),
      dirSizeBytes(toolchainDir),
      dirSizeBytes(uploadsDir),
    ]);

    const legacyDir = getLegacyModelsDir();
    const legacyFiles = listGgufFilesSync(legacyDir);
    const legacyDistinct = !sameCanonicalPath(legacyDir, path.join(insideRoot, 'models'));
    const legacyBytes = legacyFiles.reduce((acc, f) => acc + f.bytes, 0);

    const insideModels = sameCanonicalPath(modelsDir, path.join(insideRoot, 'models'));
    const insideSdk = sameCanonicalPath(sdkDir, path.join(insideRoot, 'sdk'));
    const insideToolchain = sameCanonicalPath(toolchainDir, path.join(insideRoot, 'toolchain'));

    return {
      ok: true,
      mode: cfg.mode,
      insideIdeRoot: insideRoot,
      rootDir: cfg.customRoot || insideRoot,
      modelsDir,
      sdkDir,
      toolchainDir,
      uploadsDir,
      allInsideIde: insideModels && insideSdk && insideToolchain,
      envOverrides: {
        models: Boolean(process.env.SPID3R_AI_MODELS),
        sdk: Boolean(process.env.SPID3R_SDK_HOME),
        toolchain: Boolean(process.env.SPID3R_TOOLCHAIN_DIR),
      },
      sizes: {
        models: modelsBytes,
        sdk: sdkBytes,
        toolchain: toolchainBytes,
        cache: cacheBytes,
        total: modelsBytes + sdkBytes + toolchainBytes + cacheBytes,
      },
      legacyModels: {
        exists: legacyDistinct && legacyFiles.length > 0,
        active: sameCanonicalPath(modelsDir, legacyDir),
        path: legacyDir,
        bytes: legacyBytes,
        files: legacyFiles,
      },
    };
  }

  async function relocateStorage({ targetRoot, target = 'all', moveFiles = true }) {
    if (!['all', 'models', 'sdk', 'toolchain'].includes(target)) {
      throw new Error(`Invalid relocation target "${target}". Expected "all", "models", "sdk", or "toolchain".`);
    }
    const cleanTarget = assertSafeCustomTarget(targetRoot);
    const curModelsDir = getActiveModelsDir(absProjectRoot);
    const curSdkDir = getActiveSdkDir(absProjectRoot);
    const curToolchainDir = getActiveToolchainDir(absProjectRoot);
    const curCfg = readStorageConfigSync(absProjectRoot);

    const nextModelsDir =
      target === 'all' ? path.join(cleanTarget, 'models') : target === 'models' ? cleanTarget : curModelsDir;
    const nextSdkDir =
      target === 'all' ? path.join(cleanTarget, 'sdk') : target === 'sdk' ? cleanTarget : curSdkDir;
    const nextToolchainDir =
      target === 'all' ? path.join(cleanTarget, 'toolchain') : target === 'toolchain' ? cleanTarget : curToolchainDir;

    const persistPartial = async (partialModels, partialSdk, partialToolchain) => {
      const inModels = sameCanonicalPath(partialModels, path.join(insideRoot, 'models'));
      const inSdk = sameCanonicalPath(partialSdk, path.join(insideRoot, 'sdk'));
      const inTc = sameCanonicalPath(partialToolchain, path.join(insideRoot, 'toolchain'));
      const pMode = inModels && inSdk && inTc ? 'inside-ide' : 'custom';
      await writeStorageConfig({
        mode: pMode,
        customRoot: target === 'all' && pMode === 'custom' ? cleanTarget : pMode === 'inside-ide' ? null : curCfg.customRoot,
        modelsDir: partialModels,
        sdkDir: partialSdk,
        toolchainDir: partialToolchain,
      });
    };

    if ((target === 'all' || target === 'models') && !sameCanonicalPath(curModelsDir, nextModelsDir)) {
      if (moveFiles) {
        await moveDirContents(curModelsDir, nextModelsDir);
      } else {
        await fs.mkdir(nextModelsDir, { recursive: true });
      }
      await persistPartial(nextModelsDir, curSdkDir, curToolchainDir);
    }

    if ((target === 'all' || target === 'sdk') && !sameCanonicalPath(curSdkDir, nextSdkDir)) {
      if (moveFiles) {
        await moveDirContents(curSdkDir, nextSdkDir);
        const stateFile = path.join(nextSdkDir, 'state.json');
        if (existsSync(stateFile)) {
          try {
            const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8'));
            const rewritten = rewriteSdkStatePaths(parsed, curSdkDir, nextSdkDir);
            await fs.writeFile(stateFile, JSON.stringify(rewritten, null, 2) + '\n', 'utf8');
          } catch {
            /* keep existing state.json if unparseable */
          }
        }
      } else {
        await fs.mkdir(nextSdkDir, { recursive: true });
      }
      await persistPartial(target === 'all' || target === 'models' ? nextModelsDir : curModelsDir, nextSdkDir, curToolchainDir);
    }

    if ((target === 'all' || target === 'toolchain') && !sameCanonicalPath(curToolchainDir, nextToolchainDir)) {
      if (moveFiles) {
        await moveDirContents(curToolchainDir, nextToolchainDir);
        const stateFile = path.join(nextToolchainDir, 'state.json');
        if (existsSync(stateFile)) {
          try {
            const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8'));
            const rewritten = rewriteSdkStatePaths(parsed, curToolchainDir, nextToolchainDir);
            await fs.writeFile(stateFile, JSON.stringify(rewritten, null, 2) + '\n', 'utf8');
          } catch {
            /* keep existing state.json if unparseable */
          }
        }
      } else {
        await fs.mkdir(nextToolchainDir, { recursive: true });
      }
      await persistPartial(nextModelsDir, nextSdkDir, nextToolchainDir);
    }

    await persistPartial(nextModelsDir, nextSdkDir, nextToolchainDir);

    return getStorageOverview();
  }

  async function resetToInsideIde({ moveFiles = true } = {}) {
    return relocateStorage({ targetRoot: insideRoot, target: 'all', moveFiles });
  }

  async function migrateLegacyModels({ deleteSource = false } = {}) {
    const legacyDir = getLegacyModelsDir();
    const targetModelsDir = path.join(insideRoot, 'models');
    const files = listGgufFilesSync(legacyDir);
    await fs.mkdir(targetModelsDir, { recursive: true });

    let movedCount = 0;
    let movedBytes = 0;
    for (const f of files) {
      const dst = path.join(targetModelsDir, f.name);
      if (path.resolve(f.path) === path.resolve(dst)) continue;
      await fs.copyFile(f.path, dst);
      movedCount += 1;
      movedBytes += f.bytes;
      if (deleteSource) {
        await fs.rm(f.path, { force: true });
      }
    }
    if (deleteSource) {
      // Remove stale .part files if empty/unused
      try {
        for (const e of await fs.readdir(legacyDir)) {
          if (e.endsWith('.part')) await fs.rm(path.join(legacyDir, e), { force: true });
        }
      } catch {
        /* ignore */
      }
    }

    const curSdkDir = getActiveSdkDir(absProjectRoot);
    const curToolchainDir = getActiveToolchainDir(absProjectRoot);
    const curCfg = readStorageConfigSync(absProjectRoot);
    const insideSdk = path.resolve(curSdkDir) === path.resolve(path.join(insideRoot, 'sdk'));
    const insideToolchain = path.resolve(curToolchainDir) === path.resolve(path.join(insideRoot, 'toolchain'));
    await writeStorageConfig({
      mode: insideSdk && insideToolchain ? 'inside-ide' : curCfg.mode,
      customRoot: insideSdk && insideToolchain ? null : curCfg.customRoot,
      modelsDir: targetModelsDir,
      sdkDir: curSdkDir,
      toolchainDir: curToolchainDir,
    });

    return {
      ok: true,
      movedCount,
      movedBytes,
      overview: await getStorageOverview(),
    };
  }

  async function purgeAllIdeData({
    includeModels = true,
    includeSdks = true,
    includeToolchain = true,
    includeCache = true,
    includeLegacy = false,
  } = {}) {
    const modelsDir = getActiveModelsDir(absProjectRoot);
    const sdkDir = getActiveSdkDir(absProjectRoot);
    const toolchainDir = getActiveToolchainDir(absProjectRoot);
    const uploadsDir = path.join(insideRoot, 'uploads');

    let freedBytes = 0;
    const purged = [];

    if (includeModels && existsSync(modelsDir)) {
      freedBytes += await dirSizeBytes(modelsDir);
      await fs.rm(modelsDir, { recursive: true, force: true });
      await fs.mkdir(modelsDir, { recursive: true });
      purged.push('models');
    }

    if (includeSdks && existsSync(sdkDir)) {
      freedBytes += await dirSizeBytes(sdkDir);
      await fs.rm(sdkDir, { recursive: true, force: true });
      await fs.mkdir(sdkDir, { recursive: true });
      purged.push('sdks');
    }

    if (includeToolchain && existsSync(toolchainDir)) {
      freedBytes += await dirSizeBytes(toolchainDir);
      await fs.rm(toolchainDir, { recursive: true, force: true });
      await fs.mkdir(toolchainDir, { recursive: true });
      purged.push('toolchain');
    }

    if (includeCache && existsSync(uploadsDir)) {
      freedBytes += await dirSizeBytes(uploadsDir);
      await fs.rm(uploadsDir, { recursive: true, force: true });
      purged.push('cache');
    }

    if (includeLegacy) {
      const legModels = getLegacyModelsDir();
      if (existsSync(legModels) && path.resolve(legModels) !== path.resolve(modelsDir)) {
        freedBytes += await dirSizeBytes(legModels);
        await fs.rm(legModels, { recursive: true, force: true });
        purged.push('legacy-models');
      }
      const legSdk = getLegacySdkDir();
      if (existsSync(legSdk) && path.resolve(legSdk) !== path.resolve(sdkDir)) {
        freedBytes += await dirSizeBytes(legSdk);
        await fs.rm(legSdk, { recursive: true, force: true });
        purged.push('legacy-sdks');
      }
    }

    return {
      ok: true,
      freedBytes,
      purged,
      overview: await getStorageOverview(),
    };
  }

  return {
    getInsideRoot: () => insideRoot,
    getStorageOverview,
    relocateStorage,
    resetToInsideIde,
    migrateLegacyModels,
    purgeAllIdeData,
  };
}
