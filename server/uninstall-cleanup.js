/**
 * Cross-platform uninstall cleanup helper for ANSNEW IDE.
 *
 * Cleans downloaded manifest AI models (`.gguf` / `.part`), custom-relocated
 * storage roots (`modelsDir`, `sdkDir`, `toolchainDir` from `storage.json`),
 * and portable `<appRoot>/.spid3r-data` folders without endangering shared
 * external user directories such as `Downloads`, `Desktop`, or `$HOME`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FALLBACK_MODEL_FILES = [
  'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf',
  'qwen2.5-coder-7b-instruct-q4_k_m.gguf',
  'Ternary-Bonsai-2-9B-Q2_0.gguf',
];

function pathApiFor(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function realpathNearestSync(target, platform = process.platform) {
  const p = pathApiFor(platform);
  if (platform !== process.platform) {
    return p.resolve(target);
  }
  let current = p.resolve(target);
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(current) : fs.realpathSync(current);
      return tail.length ? p.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = p.dirname(current);
      if (parent === current) return p.resolve(target);
      tail.push(p.basename(current));
      current = parent;
    }
  }
  return p.resolve(target);
}

function normKey(p, platform = process.platform) {
  const clean = realpathNearestSync(p, platform);
  return platform === 'win32' ? clean.toLowerCase() : clean;
}

function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  return normKey(a, platform) === normKey(b, platform);
}

function isInsideDir(candidate, rootDir, platform = process.platform, { strict = false } = {}) {
  if (!candidate || !rootDir) return false;
  const p = pathApiFor(platform);
  const realChild = realpathNearestSync(candidate, platform);
  const realParent = realpathNearestSync(rootDir, platform);
  const rel = platform === 'win32'
    ? p.relative(realParent.toLowerCase(), realChild.toLowerCase())
    : p.relative(realParent, realChild);
  if (strict && rel === '') return false;
  return rel !== '..' && !rel.startsWith('..' + p.sep) && !rel.startsWith('../') && !p.isAbsolute(rel);
}

export function isProtectedDir(dirPath, { homeDir = os.homedir(), platform = process.platform } = {}) {
  if (!dirPath) return true;
  const p = pathApiFor(platform);
  const resolved = p.resolve(dirPath);
  const root = p.parse(resolved).root;
  if (samePath(resolved, root, platform)) return true;

  const protectedList = [];
  if (homeDir) {
    protectedList.push(homeDir);
    for (const sub of [
      'Desktop',
      'Downloads',
      'Documents',
      'Pictures',
      'Videos',
      'Music',
      'OneDrive',
      '.ollama',
      '.lmstudio',
      '.cache',
      '.local',
      p.join('.local', 'share'),
      '.config',
      'AppData',
      p.join('AppData', 'Local'),
      p.join('AppData', 'Roaming'),
      'Library',
      p.join('Library', 'Application Support'),
    ]) {
      protectedList.push(p.join(homeDir, sub));
    }
  }

  if (platform === 'win32') {
    for (const sys of [
      process.env.SystemRoot,
      process.env.WINDIR,
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.ProgramData,
      process.env.LOCALAPPDATA,
      process.env.APPDATA,
    ]) {
      if (sys) protectedList.push(sys);
    }
  } else {
    for (const sys of ['/Applications', '/Users', '/home', '/usr', '/etc', '/var', '/opt', '/tmp']) {
      protectedList.push(sys);
    }
  }

  for (const item of protectedList) {
    if (samePath(resolved, item, platform)) return true;
  }

  // Never allow deleting `<home>/.ollama/models` or `<home>/.lmstudio/models` recursively
  if (homeDir) {
    for (const sub of [p.join(homeDir, '.ollama'), p.join(homeDir, '.lmstudio')]) {
      if (isInsideDir(resolved, sub, platform)) return true;
    }
  }

  return false;
}

function loadManifestModelFiles(appRoot) {
  const files = new Set(FALLBACK_MODEL_FILES);
  if (!appRoot) return files;
  const manifestPath = path.join(appRoot, 'models', 'manifests', 'models.json');
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const m of raw?.models ?? []) {
      if (m && typeof m.file === 'string' && m.file.trim()) {
        files.add(path.basename(m.file.trim()));
      }
    }
  } catch {
    /* ignore missing or unreadable manifest during cleanup */
  }
  return files;
}

function readStorageConfig(dataRoot) {
  if (!dataRoot) return null;
  for (const candidate of [path.join(dataRoot, 'data', 'storage.json'), path.join(dataRoot, 'storage.json')]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* ignore missing/invalid */
    }
  }
  return null;
}

export function runUninstallCleanup({
  appRoot = '',
  dataRoot = '',
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const removedFiles = [];
  const removedDirs = [];
  const skipped = [];

  const manifestFiles = loadManifestModelFiles(appRoot);
  const manifestTargets = new Set();
  for (const name of manifestFiles) {
    for (const suffix of ['', '.part', '.tmp']) {
      const candidate = `${name}${suffix}`;
      manifestTargets.add(platform === 'win32' ? candidate.toLowerCase() : candidate);
    }
  }

  const storage = readStorageConfig(dataRoot);
  const customRoot = typeof storage?.customRoot === 'string' && storage.customRoot.trim()
    ? path.resolve(storage.customRoot.trim())
    : '';
  const isCustomMode = storage?.mode === 'custom' && customRoot && !isProtectedDir(customRoot, { homeDir, platform });

  // 1. Clean relocated / external models directory referenced by storage.json
  const modelDirCandidates = [];
  if (typeof storage?.modelsDir === 'string' && storage.modelsDir.trim()) {
    modelDirCandidates.push(path.resolve(storage.modelsDir.trim()));
  }
  if (isCustomMode) {
    modelDirCandidates.push(path.join(customRoot, 'models'));
  }

  const seenModelsDirs = new Set();
  for (const mDir of modelDirCandidates) {
    const k = normKey(mDir, platform);
    if (seenModelsDirs.has(k)) continue;
    seenModelsDirs.add(k);

    if (!fs.existsSync(mDir)) continue;
    if (dataRoot && isInsideDir(mDir, dataRoot, platform)) continue;

    try {
      const entries = fs.readdirSync(mDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const cmpName = platform === 'win32' ? entry.name.toLowerCase() : entry.name;
        if (manifestTargets.has(cmpName)) {
          const targetFile = path.join(mDir, entry.name);
          try {
            fs.rmSync(targetFile, { force: true });
            removedFiles.push(targetFile);
          } catch {
            /* ignore locked/unremovable file */
          }
        }
      }

      const canRemoveCustomModelsDir =
        isCustomMode &&
        isInsideDir(mDir, customRoot, platform) &&
        !isProtectedDir(mDir, { homeDir, platform });

      if (canRemoveCustomModelsDir) {
        for (const leftover of fs.readdirSync(mDir, { withFileTypes: true })) {
          if (leftover.isFile() && leftover.name.toLowerCase().endsWith('.gguf.part')) {
            const p = path.join(mDir, leftover.name);
            try {
              fs.rmSync(p, { force: true });
              removedFiles.push(p);
            } catch {
              /* ignore */
            }
          }
        }
        const remaining = fs.readdirSync(mDir);
        if (remaining.length === 0) {
          fs.rmdirSync(mDir);
          removedDirs.push(mDir);
        } else {
          skipped.push(mDir);
        }
      } else {
        skipped.push(mDir);
      }
    } catch {
      /* ignore unreadable directory */
    }
  }

  // 2. Clean custom-mode relocated SDK & toolchain directories strictly inside customRoot
  if (isCustomMode) {
    const customSubDirs = [];
    if (typeof storage?.sdkDir === 'string' && storage.sdkDir.trim()) {
      customSubDirs.push(path.resolve(storage.sdkDir.trim()));
    }
    if (typeof storage?.toolchainDir === 'string' && storage.toolchainDir.trim()) {
      customSubDirs.push(path.resolve(storage.toolchainDir.trim()));
    }
    customSubDirs.push(path.join(customRoot, 'sdk'), path.join(customRoot, 'toolchain'));

    const seenSubDirs = new Set();
    for (const sub of customSubDirs) {
      const k = normKey(sub, platform);
      if (seenSubDirs.has(k)) continue;
      seenSubDirs.add(k);
      if (!fs.existsSync(sub)) continue;
      if (dataRoot && isInsideDir(sub, dataRoot, platform)) continue;
      if (!isInsideDir(sub, customRoot, platform, { strict: true })) continue;
      if (isProtectedDir(sub, { homeDir, platform })) continue;
      try {
        fs.rmSync(sub, { recursive: true, force: true });
        removedDirs.push(sub);
      } catch {
        /* ignore */
      }
    }

    try {
      if (fs.existsSync(customRoot) && fs.readdirSync(customRoot).length === 0) {
        fs.rmdirSync(customRoot);
        removedDirs.push(customRoot);
      }
    } catch {
      /* ignore */
    }
  }

  // 3. Clean portable in-place `.spid3r-data` inside appRoot if present
  if (appRoot) {
    const portableData = path.join(path.resolve(appRoot), '.spid3r-data');
    if (fs.existsSync(portableData) && !isProtectedDir(portableData, { homeDir, platform })) {
      try {
        fs.rmSync(portableData, { recursive: true, force: true });
        removedDirs.push(portableData);
      } catch {
        /* ignore */
      }
    }
  }

  return { ok: true, removedFiles, removedDirs, skipped };
}

function parseCliArgs(argv) {
  const opts = { appRoot: '', dataRoot: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--app-root' && argv[i + 1]) {
      opts.appRoot = argv[++i];
    } else if (argv[i] === '--data-root' && argv[i + 1]) {
      opts.dataRoot = argv[++i];
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = runUninstallCleanup(opts);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
