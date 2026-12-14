/**
 * Cross-platform local GGUF model discovery & safe adoption engine.
 *
 * Searches known ANSNEW IDE / Spid3rIDE, Downloads, User Models, LM Studio,
 * Hugging Face cache, and user-provided custom folders across Windows, macOS,
 * and Linux without modifying any external file until the user chooses:
 *   - `'link'`         — hard-link on the same filesystem (0 extra space) or verified copy
 *   - `'move'`         — atomic rename or verified cross-device copy + delete
 *   - `'use-in-place'` — point the IDE's `modelsDir` directly to the folder
 */
import { existsSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.Trash', '$RECYCLE.BIN', 'System Volume Information']);

function pathHelperFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizeKey(p, platform = process.platform) {
  const s = String(p || '');
  return platform === 'win32' ? s.toLowerCase() : s;
}

function realpathSafeSync(target) {
  let cur = path.resolve(target);
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = realpathSync.native ? realpathSync.native(cur) : realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(target);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return path.resolve(target);
}

function assertCleanPathString(raw, label = 'Path') {
  const str = String(raw ?? '').trim();
  if (!str) throw new Error(`${label} is required.`);
  if (str.includes('\0')) throw new Error(`${label} contains an invalid NUL byte.`);
  // Reject Windows UNC paths and drive-relative forms (e.g. `C:foo`).
  if (/^\\\\/.test(str)) throw new Error(`${label} must be a local path, not a network UNC share.`);
  if (/^[A-Za-z]:(?![\\/])/.test(str)) {
    throw new Error(`${label} cannot use drive-relative syntax.`);
  }
  return str;
}

function expandHomeShortcut(raw, homeDir, platform) {
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    const p = pathHelperFor(platform);
    return p.join(homeDir, raw.slice(2));
  }
  return raw;
}

function assertValidExtraDir(rawDir, { homeDir = os.homedir(), platform = process.platform } = {}) {
  const expanded = expandHomeShortcut(assertCleanPathString(rawDir, 'Folder path'), homeDir, platform);
  const p = pathHelperFor(platform);
  if (!p.isAbsolute(expanded)) {
    throw new Error('Custom folder path must be an absolute path.');
  }
  const resolved = p.resolve(expanded);
  const parsed = p.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error(`Refusing to scan filesystem root (${parsed.root}) directly. Pick a subfolder.`);
  }
  return resolved;
}

/**
 * Computes deduplicated, priority-ordered model search roots for Windows, macOS, and Linux.
 */
export function getDiscoveryRoots({
  projectRoot = process.cwd(),
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  extraDirs = [],
} = {}) {
  const p = pathHelperFor(platform);
  const roots = [];
  const seen = new Set();

  const pushRoot = (dir, category) => {
    if (!dir) return;
    const resolved = p.resolve(dir);
    const key = normalizeKey(resolved, platform);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ dir: resolved, category });
  };

  if (platform === 'win32') {
    const localApp = env.LOCALAPPDATA || p.join(homeDir, 'AppData', 'Local');
    pushRoot(p.join(localApp, 'ANSNEWIDE', 'data', 'models'), 'ANSNEW IDE');
    pushRoot(p.join(localApp, 'Spid3rIDE', 'models'), 'Spid3rIDE Legacy');
    pushRoot(p.join(projectRoot, '.spid3r-data', 'models'), 'IDE Local Data');
    pushRoot(p.join(homeDir, 'Downloads'), 'Downloads');
    pushRoot(p.join(homeDir, 'Models'), 'User Models');
    pushRoot(p.join(homeDir, '.lmstudio', 'models'), 'LM Studio');
    pushRoot(p.join(homeDir, '.cache', 'lm-studio', 'models'), 'LM Studio');
    pushRoot(p.join(homeDir, '.cache', 'huggingface', 'hub'), 'Hugging Face Cache');
  } else if (platform === 'darwin') {
    const appSupport = p.join(homeDir, 'Library', 'Application Support');
    pushRoot(p.join(appSupport, 'ANSNEWIDE', 'data', 'models'), 'ANSNEW IDE');
    pushRoot(p.join(appSupport, 'ANSNEWIDE', 'models'), 'ANSNEW IDE');
    pushRoot(p.join(appSupport, 'Spid3rIDE', 'models'), 'Spid3rIDE Legacy');
    pushRoot(p.join(projectRoot, '.spid3r-data', 'models'), 'IDE Local Data');
    pushRoot(p.join(homeDir, 'Downloads'), 'Downloads');
    pushRoot(p.join(homeDir, 'Models'), 'User Models');
    pushRoot(p.join(homeDir, '.lmstudio', 'models'), 'LM Studio');
    pushRoot(p.join(homeDir, '.cache', 'lm-studio', 'models'), 'LM Studio');
    pushRoot(p.join(homeDir, '.cache', 'huggingface', 'hub'), 'Hugging Face Cache');
  } else {
    const xdgData = env.XDG_DATA_HOME || p.join(homeDir, '.local', 'share');
    pushRoot(p.join(xdgData, 'ansnew-ide', 'models'), 'ANSNEW IDE');
    pushRoot(p.join(xdgData, 'spid3r-ide', 'models'), 'Spid3rIDE Legacy');
    pushRoot(p.join(projectRoot, '.spid3r-data', 'models'), 'IDE Local Data');
    pushRoot(p.join(homeDir, 'Downloads'), 'Downloads');
    pushRoot(p.join(homeDir, 'Models'), 'User Models');
    pushRoot(p.join(homeDir, '.lmstudio', 'models'), 'LM Studio');
    pushRoot(p.join(homeDir, '.cache', 'lm-studio', 'models'), 'LM Studio');
    pushRoot(p.join(homeDir, '.cache', 'huggingface', 'hub'), 'Hugging Face Cache');
  }

  for (const rawExtra of extraDirs || []) {
    if (!String(rawExtra || '').trim()) continue;
    const validated = assertValidExtraDir(rawExtra, { homeDir, platform });
    // Custom folder takes priority at the front if the user explicitly scanned it.
    const key = normalizeKey(validated, platform);
    if (!seen.has(key)) {
      seen.add(key);
      roots.unshift({ dir: validated, category: 'Custom Folder' });
    } else {
      // Promote category to Custom Folder if it overlapped with a standard path.
      const idx = roots.findIndex((r) => normalizeKey(r.dir, platform) === key);
      if (idx >= 0) {
        const [hit] = roots.splice(idx, 1);
        roots.unshift({ ...hit, category: 'Custom Folder' });
      }
    }
  }

  return roots;
}

function isInsideDir(target, base, platform = process.platform) {
  const cmpTarget = normalizeKey(realpathSafeSync(target), platform);
  const cmpBase = normalizeKey(realpathSafeSync(base), platform);
  const rel = path.relative(cmpBase, cmpTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function matchManifestEntry(fileName, bytes, manifestModels = []) {
  const low = String(fileName || '').toLowerCase();
  const byName = manifestModels.find((m) => String(m.file || '').toLowerCase() === low);
  if (byName) {
    return {
      entry: byName,
      exactNameMatch: true,
      exactSizeMatch: Number(byName.bytes) === Number(bytes),
    };
  }
  const byBytes = manifestModels.find((m) => Number(m.bytes) > 0 && Number(m.bytes) === Number(bytes));
  if (byBytes) {
    return {
      entry: byBytes,
      exactNameMatch: false,
      exactSizeMatch: true,
    };
  }
  return { entry: null, exactNameMatch: false, exactSizeMatch: false };
}

/**
 * Performs a fast, bounded scan for `.gguf` weights outside `activeModelsDir`.
 */
export async function discoverExternalModels({
  projectRoot = process.cwd(),
  activeModelsDir,
  manifestModels = [],
  extraDirs = [],
  maxDepth = 4,
  maxVisited = 2000,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const roots = getDiscoveryRoots({ projectRoot, platform, env, homeDir, extraDirs });
  const activeFiles = new Set();
  if (activeModelsDir && existsSync(activeModelsDir)) {
    try {
      const entries = await fs.readdir(activeModelsDir, { withFileTypes: true });
      for (const e of entries) {
        if ((e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith('.gguf')) {
          activeFiles.add(e.name.toLowerCase());
        }
      }
    } catch {
      /* ignore unreadable activeModelsDir */
    }
  }

  const candidates = [];
  const scannedDirs = [];
  const seenFiles = new Set();
  const visitedDirs = new Set();
  let visitedCount = 0;

  async function walk(dir, category, depth) {
    if (visitedCount >= maxVisited || depth > maxDepth) return;
    let realDir;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      return;
    }
    const dirKey = normalizeKey(realDir, platform);
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    if (activeModelsDir && isInsideDir(realDir, activeModelsDir, platform)) {
      return;
    }

    let entries;
    try {
      entries = await fs.readdir(realDir, { withFileTypes: true });
    } catch {
      return;
    }

    visitedCount += 1;
    for (const entry of entries) {
      if (visitedCount >= maxVisited) break;
      const name = entry.name;
      if (IGNORED_DIRS.has(name)) continue;
      const fullPath = path.join(dir, name);

      if (entry.isDirectory()) {
        // Downloads can hold thousands of subfolders; keep top-level Downloads shallow.
        const cap = category === 'Downloads' ? 1 : maxDepth;
        if (depth < cap) {
          await walk(fullPath, category, depth + 1);
        }
        continue;
      }

      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const low = name.toLowerCase();
      if (!low.endsWith('.gguf') || low.endsWith('.part')) continue;

      let st;
      try {
        st = await fs.stat(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size <= 0) continue;

      let realFileKey;
      try {
        realFileKey = normalizeKey(await fs.realpath(fullPath), platform);
      } catch {
        realFileKey = normalizeKey(fullPath, platform);
      }
      if (seenFiles.has(realFileKey)) continue;
      seenFiles.add(realFileKey);

      const match = matchManifestEntry(name, st.size, manifestModels);
      const targetName = match.entry?.file || name;
      const alreadyInActive = activeFiles.has(targetName.toLowerCase());

      candidates.push({
        path: fullPath,
        dir: path.dirname(fullPath),
        fileName: name,
        bytes: st.size,
        category,
        matchedModelId: match.entry?.id ?? null,
        matchedModelFile: match.entry?.file ?? null,
        exactNameMatch: match.exactNameMatch,
        exactSizeMatch: match.exactSizeMatch,
        alreadyInActive,
      });
    }
  }

  for (const root of roots) {
    if (!existsSync(root.dir)) continue;
    if (activeModelsDir && isInsideDir(root.dir, activeModelsDir, platform)) continue;
    scannedDirs.push({ dir: root.dir, category: root.category });
    await walk(root.dir, root.category, 0);
  }

  candidates.sort((a, b) => {
    const aMatched = a.matchedModelId ? 1 : 0;
    const bMatched = b.matchedModelId ? 1 : 0;
    if (aMatched !== bMatched) return bMatched - aMatched;
    if (a.alreadyInActive !== b.alreadyInActive) return a.alreadyInActive ? 1 : -1;
    if (a.category === 'Custom Folder' && b.category !== 'Custom Folder') return -1;
    if (b.category === 'Custom Folder' && a.category !== 'Custom Folder') return 1;
    return b.bytes - a.bytes;
  });

  return {
    ok: true,
    platform,
    activeModelsDir: activeModelsDir ? path.resolve(activeModelsDir) : '',
    scannedDirs,
    candidates,
  };
}

async function copyFileAtomically(src, dst) {
  const part = `${dst}.${process.pid}.${Date.now()}.part`;
  try {
    const srcStat = await fs.stat(src);
    await fs.copyFile(src, part);
    const partStat = await fs.stat(part);
    if (partStat.size !== srcStat.size) {
      throw new Error(`copied byte count mismatch (${partStat.size} !== ${srcStat.size})`);
    }
    await fs.rename(part, dst);
    return srcStat.size;
  } catch (err) {
    await fs.rm(part, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Adopts an external `.gguf` file via `'link'` (hardlink/copy), `'move'`, or `'use-in-place'`.
 */
export async function adoptDiscoveredModel({
  sourcePath,
  modelId = null,
  mode,
  activeModelsDir,
  manifestModels = [],
  relocateModelsDir = null,
  overwrite = false,
} = {}) {
  if (!['move', 'link', 'use-in-place'].includes(mode)) {
    throw new Error(`Invalid adoption mode "${mode}". Expected "move", "link", or "use-in-place".`);
  }

  const cleanSource = assertCleanPathString(sourcePath, 'sourcePath');
  if (!path.isAbsolute(cleanSource)) {
    throw new Error('sourcePath must be an absolute path.');
  }
  const resolvedSource = path.resolve(cleanSource);
  const segs = resolvedSource.split(/[\\/]+/);
  if (segs.includes('.git') || segs.includes('node_modules')) {
    throw new Error('Refusing to read a model from inside .git or node_modules.');
  }

  let srcStat;
  try {
    srcStat = await fs.stat(resolvedSource);
  } catch {
    throw new Error(`Source model file does not exist: ${resolvedSource}`);
  }
  if (!srcStat.isFile()) {
    throw new Error(`Source path is not a regular file: ${resolvedSource}`);
  }
  const baseName = path.basename(resolvedSource);
  if (!baseName.toLowerCase().endsWith('.gguf')) {
    throw new Error('Only .gguf model files can be adopted.');
  }

  if (mode === 'use-in-place') {
    if (typeof relocateModelsDir !== 'function') {
      throw new Error('relocateModelsDir handler is required for use-in-place mode.');
    }
    const targetDir = path.dirname(resolvedSource);
    await relocateModelsDir(targetDir);
    return {
      ok: true,
      mode: 'use-in-place',
      transferMethod: 'in-place',
      sourcePath: resolvedSource,
      targetPath: resolvedSource,
      targetDir,
      bytes: srcStat.size,
    };
  }

  if (!activeModelsDir) {
    throw new Error('activeModelsDir is required.');
  }
  const resolvedActiveDir = path.resolve(activeModelsDir);
  await fs.mkdir(resolvedActiveDir, { recursive: true });

  const requestedEntry = modelId ? manifestModels.find((m) => m.id === modelId) : null;
  const nameEntry = manifestModels.find((m) => String(m.file || '').toLowerCase() === baseName.toLowerCase());
  const targetFileName = requestedEntry?.file || nameEntry?.file || baseName;
  const dstPath = path.join(resolvedActiveDir, targetFileName);

  const realSrc = realpathSafeSync(resolvedSource);
  const realDst = realpathSafeSync(dstPath);
  if (normalizeKey(realSrc) === normalizeKey(realDst)) {
    return {
      ok: true,
      mode,
      transferMethod: 'already-in-place',
      sourcePath: resolvedSource,
      targetPath: dstPath,
      targetDir: resolvedActiveDir,
      bytes: srcStat.size,
    };
  }

  if (existsSync(dstPath)) {
    if (!overwrite) {
      throw new Error(`A model already exists at ${dstPath}. Delete it first or pass overwrite: true.`);
    }
    await fs.rm(dstPath, { force: true });
  }

  if (mode === 'link') {
    try {
      await fs.link(resolvedSource, dstPath);
      return {
        ok: true,
        mode: 'link',
        transferMethod: 'hardlink',
        sourcePath: resolvedSource,
        targetPath: dstPath,
        targetDir: resolvedActiveDir,
        bytes: srcStat.size,
      };
    } catch (err) {
      if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP'].includes(err?.code)) {
        throw err;
      }
      const copiedBytes = await copyFileAtomically(resolvedSource, dstPath);
      return {
        ok: true,
        mode: 'link',
        transferMethod: 'copy',
        sourcePath: resolvedSource,
        targetPath: dstPath,
        targetDir: resolvedActiveDir,
        bytes: copiedBytes,
      };
    }
  }

  // mode === 'move'
  try {
    await fs.rename(resolvedSource, dstPath);
    return {
      ok: true,
      mode: 'move',
      transferMethod: 'rename',
      sourcePath: resolvedSource,
      targetPath: dstPath,
      targetDir: resolvedActiveDir,
      bytes: srcStat.size,
    };
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    const copiedBytes = await copyFileAtomically(resolvedSource, dstPath);
    await fs.rm(resolvedSource, { force: true });
    return {
      ok: true,
      mode: 'move',
      transferMethod: 'copy-delete',
      sourcePath: resolvedSource,
      targetPath: dstPath,
      targetDir: resolvedActiveDir,
      bytes: copiedBytes,
    };
  }
}
