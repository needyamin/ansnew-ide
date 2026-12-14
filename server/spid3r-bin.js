/**
 * Resolves the spid3r executable and provides helpers to invoke it.
 *
 * A packaged app will not inherit the user's PATH, so resolution is layered:
 *   1. SPID3R_BIN environment variable (explicit override)
 *   2. PATH lookup
 *   3. Well-known install locations (Windows installer, ~/.spid3r/bin)
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getActiveToolchainDir } from './storage-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const EXE = process.platform === 'win32' ? 'spid3r.exe' : 'spid3r';

function exists(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform === 'win32' && !/\.(exe|cmd|bat|com)$/i.test(p)) {
      return false;
    }
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function whichSync(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function candidatePaths() {
  const out = [];
  if (process.env.SPID3R_BIN) out.push(process.env.SPID3R_BIN);

  out.push(path.join(os.homedir(), '.spid3r', 'bin', EXE));

  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    if (local) out.push(path.join(local, 'Programs', 'Spid3r', EXE));
    const pf = process.env.ProgramFiles;
    if (pf) out.push(path.join(pf, 'Spid3r', EXE));
    const pf86 = process.env['ProgramFiles(x86)'];
    if (pf86) out.push(path.join(pf86, 'Spid3r', EXE));
  } else {
    out.push('/usr/local/bin/spid3r', '/opt/spid3r/bin/spid3r', '/usr/bin/spid3r');
  }
  return out;
}

let cached = null;

function readIdeManagedToolchain() {
  try {
    const stateFile = path.join(getActiveToolchainDir(PROJECT_ROOT), 'state.json');
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const active = parsed?.active;
    if (active?.binPath && exists(active.binPath)) {
      return {
        bin: path.resolve(active.binPath),
        source: active.source || 'ide-managed',
      };
    }
  } catch {
    /* ignore missing or unreadable toolchain state */
  }
  return null;
}

export function resolveSpid3rBin() {
  if (cached) return cached;

  if (process.env.SPID3R_BIN && exists(process.env.SPID3R_BIN)) {
    cached = { bin: process.env.SPID3R_BIN, source: 'SPID3R_BIN' };
    return cached;
  }

  const managed = readIdeManagedToolchain();
  if (managed) {
    cached = managed;
    return cached;
  }

  const bundled = path.join(PROJECT_ROOT, 'vendor', 'spid3r', EXE);
  if (exists(bundled)) {
    cached = { bin: bundled, source: 'bundled' };
    return cached;
  }

  const onPath = whichSync(EXE);
  if (onPath) {
    cached = { bin: onPath, source: 'PATH' };
    return cached;
  }

  for (const c of candidatePaths()) {
    if (exists(c)) {
      cached = { bin: c, source: 'known-location' };
      return cached;
    }
  }
  cached = { bin: null, source: 'not-found' };
  return cached;
}

/**
 * The version is resolved at most once and cached.
 *
 * `/api/info` is the health endpoint: start.bat and the verification drivers
 * poll it to decide whether a bridge is alive. It used to `await` a fresh
 * `spid3r --version` spawn on every call — up to 8 s when antivirus scans the
 * executable — which made a perfectly healthy bridge look dead to a 3 s health
 * check. A health probe must never spawn anything, so the spawn happens once,
 * in the background, and the answer is cached. `undefined` = not resolved yet;
 * `null` = resolved and genuinely unknown (no binary).
 */
let versionCache;
let versionPromise = null;

function resolveVersionOnce() {
  if (versionPromise) return versionPromise;
  const { bin } = resolveSpid3rBin();
  if (!bin) {
    versionCache = null;
    versionPromise = Promise.resolve(null);
    return versionPromise;
  }
  versionPromise = new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
      // Do not bail out on a non-zero exit: the version banner may still be on
      // stdout/stderr. Only a spawn failure (no output at all) means unknown.
      const text = `${stdout || ''}${stderr || ''}`;
      const m = text.match(/\bv?(\d+\.\d+\.\d+)\b/);
      resolve(m ? m[1] : null);
    });
  }).then((v) => {
    versionCache = v;
    return v;
  });
  return versionPromise;
}

/** Clears cached binary & version resolution so a newly installed/linked toolchain takes effect live. */
export function resetSpid3rBinCache() {
  cached = null;
  versionCache = undefined;
  versionPromise = null;
}

/** Resolves the toolchain version (deduped across every caller). */
export function spid3rVersion() {
  return resolveVersionOnce();
}

/** Kicks off version resolution without waiting — call once at startup. */
export function primeSpid3rVersion() {
  void resolveVersionOnce();
}

/** The resolved version, or null if it has not finished resolving yet. */
export function spid3rVersionCached() {
  return versionCache ?? null;
}

/**
 * Builds PATH + SPID3R_BIN overrides so managed/linked Spid3r toolchains are
 * resolvable by child CLIs (`studio.mt`, `magic`, `spid3r test`, PTY shells).
 */
export function buildManagedPathEnv(baseEnv = process.env) {
  const { bin } = resolveSpid3rBin();
  if (!bin) return {};
  const binDir = path.dirname(bin);
  const pathKey = Object.keys(baseEnv).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const existing = String(baseEnv[pathKey] || '');
  const parts = existing.split(path.delimiter).filter(Boolean);
  const normBinDir = process.platform === 'win32' ? binDir.toLowerCase() : binDir;
  const firstNorm = parts[0] ? (process.platform === 'win32' ? parts[0].toLowerCase() : parts[0]) : '';
  const nextPath = firstNorm === normBinDir ? existing : [binDir, ...parts].join(path.delimiter);
  return {
    [pathKey]: nextPath,
    SPID3R_BIN: bin,
  };
}

/**
 * Runs spid3r with the given args, streaming stdout/stderr to callbacks.
 * Returns a handle so the caller can kill a long-running process.
 */
export function runSpid3r(args, { cwd, env, onStdout, onStderr, onExit } = {}) {
  const { bin } = resolveSpid3rBin();
  if (!bin) {
    onStderr?.('spid3r executable not found. Set SPID3R_BIN or install the toolchain.');
    onExit?.(-1, null);
    return { kill() {} };
  }

  const baseEnv = { ...process.env, NO_COLOR: '1', ...buildManagedPathEnv(process.env) };
  const mergedEnv = env ? { ...baseEnv, ...env, ...buildManagedPathEnv({ ...baseEnv, ...env }) } : baseEnv;
  const child = spawn(bin, args, {
    cwd: cwd || process.cwd(),
    windowsHide: true,
    env: mergedEnv,
  });

  child.stdout.on('data', (d) => onStdout?.(d.toString()));
  child.stderr.on('data', (d) => onStderr?.(d.toString()));
  child.on('error', (err) => {
    onStderr?.(`failed to start spid3r: ${err.message}`);
    onExit?.(-1, null);
  });
  child.on('close', (code, signal) => onExit?.(code, signal));

  return {
    kill() {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    },
  };
}

/** Buffered variant for short-lived commands. */
export function runSpid3rBuffered(args, { cwd, env, timeout = 60000 } = {}) {
  const { bin } = resolveSpid3rBin();
  if (!bin) {
    return Promise.resolve({ code: -1, stdout: '', stderr: 'spid3r executable not found.' });
  }
  const baseEnv = { ...process.env, NO_COLOR: '1', ...buildManagedPathEnv(process.env) };
  const mergedEnv = env ? { ...baseEnv, ...env, ...buildManagedPathEnv({ ...baseEnv, ...env }) } : baseEnv;
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd: cwd || process.cwd(),
        timeout,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        env: mergedEnv,
      },
      (err, stdout, stderr) => {
        resolve({
          code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
          stdout: stdout || '',
          stderr: stderr || '',
        });
      }
    );
  });
}
