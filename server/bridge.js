/**
 * Spid3r Studio — local bridge server.
 *
 * The renderer (Monaco in a browser or webview) cannot spawn processes or touch
 * the filesystem. This process does both, and exposes them over HTTP + WebSocket.
 *
 *   REST   /api/info          resolved toolchain + workspace metadata
 *          /api/fs/*          filesystem CRUD scoped to the workspace root
 *          /api/exec          buffered one-shot command
 *   WS     /lsp               spid3r lsp          (Content-Length framed, proxied)
 *          /dap               spid3r debug --dap  (Content-Length framed, proxied)
 *          /exec              streaming run/build with kill support
 *          /term              line-based shell
 */
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream, realpathSync, readdirSync, statSync, watch as fsWatch, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import net from 'node:net';
import { WebSocketServer } from 'ws';
import { spawn } from 'node:child_process';
import { resolveSpid3rBin, spid3rVersion, primeSpid3rVersion, spid3rVersionCached, runSpid3rBuffered, resetSpid3rBinCache } from './spid3r-bin.js';
import { attachJsonRpcProxy } from './proxy.js';
import { AiRuntime } from './ai/runtime.js';
import { DualModelPool } from './ai/model-pool.js';
import { reapOrphanedModelServers } from './ai/reap.js';
import { handleAiSocket, aiSummary } from './ai/socket.js';
import { getConfig, setConfigOverride } from './ai/config.js';
import { recommendLocalAi } from './ai/hardware.js';
import { deleteProvider, isCustomModelId, publicProviders } from './ai/providers.js';
import { applyPatch } from './ai/patch.js';
import { invalidateWorkspaceSymbolGraph } from './ai/symbol-graph.js';
import { createEcosystemManager } from './ecosystem.js';
import { createToolchainManager } from './toolchain-manager.js';
import {
  referenceStatus,
  syncReference,
  searchReference,
  startReferenceAutoSync,
} from './spid3r-reference.js';
import {
  getGitStatus,
  getGitDiff,
  gitStage,
  gitUnstage,
  gitDiscard,
  gitCommit,
  gitInit,
} from './git.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const PORT = Number(process.env.PORT || 5178);
const HOST = process.env.HOST || '127.0.0.1';

// The workspace the IDE is allowed to touch. Everything is resolved against it
// and rejected if it escapes.
const DEFAULT_WORKSPACE_ROOT = path.resolve(process.env.SPID3R_WORKSPACE || path.join(PROJECT_ROOT, 'workspace'));
const ecosystem = createEcosystemManager({
  projectRoot: PROJECT_ROOT,
  defaultWorkspaceRoot: DEFAULT_WORKSPACE_ROOT,
});
const toolchain = createToolchainManager({ projectRoot: PROJECT_ROOT });

const app = express();
const jsonParser = express.json({ limit: '16mb' });
app.use((req, res, next) => {
  // Skip JSON re-serialization on reverse-proxied preview traffic so form POSTs
  // and multipart uploads forward raw bytes with accurate headers.
  if (req.path.startsWith('/eco-preview/')) return next();
  return jsonParser(req, res, next);
});

/**
 * The bridge can write files, spawn processes and open a shell, so it must only
 * be reachable from the local origin. Binding to loopback is not enough on its
 * own: DNS rebinding lets a page on any domain resolve to 127.0.0.1 and then
 * talk to us with its own Host and Origin. Both are checked.
 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function hostOf(value) {
  if (!value) return null;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;
  if (raw === '::1') return '::1';
  if (raw.startsWith('[')) {
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(raw);
    return bracketed ? bracketed[1] : null;
  }
  const plain = /^([^:]+)(?::\d+)?$/.exec(raw);
  return plain ? plain[1] : null;
}

function isLoopbackHost(hostHeader) {
  const host = hostOf(hostHeader);
  return host !== null && LOOPBACK.has(host);
}

/** Browsers send Origin on cross-origin requests; non-browser clients send none. */
function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (origin === 'null') return false;
  try {
    return isLoopbackHost(new URL(origin).host);
  } catch {
    return false;
  }
}

app.use((req, res, next) => {
  if (!isLoopbackHost(req.headers.host)) {
    return res.status(403).json({ ok: false, error: 'forbidden host' });
  }
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    return res.status(403).json({ ok: false, error: 'forbidden origin' });
  }
  next();
});

/**
 * The desktop app runs inside a persistent browser profile, so an API response
 * that lands in the HTTP cache outlives a bridge restart and would keep showing
 * an old workspace's data. Live state must never be cached.
 */
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  next();
});

/**
 * Resolves a client-supplied path against the workspace root and rejects
 * anything that escapes it.
 *
 * The checks are explicit rather than relying on path.resolve alone, because
 * Windows accepts several shapes that normalise in surprising ways:
 *   - `C:foo`   is drive-relative, not absolute, and resolves against the
 *                current directory of that drive
 *   - `\\host\share` is UNC and leaves the workspace entirely
 *   - a NUL byte truncates the path at the syscall boundary
 */
/**
 * Canonicalises the nearest path that actually exists, then re-appends the
 * part that does not.
 *
 * `realpathSync` throws for a file that is about to be created, and the old
 * fallback to a purely lexical comparison is exactly the case a symlinked
 * directory exploits: `link -> C:\Users` does not exist as a *file*, so the
 * lexical check passed and the write landed outside the workspace. Walking up
 * to the nearest real ancestor closes that hole while still allowing creates.
 */
function realpathNearest(target) {
  let current = target;
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = realpathSync.native ? realpathSync.native(current) : realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return target;
}

function canonicalWorkspaceRoot() {
  return realpathNearest(ecosystem.getWorkspaceRoot());
}

function sameFsPath(a, b) {
  const na = process.platform === 'win32' ? path.resolve(a).toLowerCase() : path.resolve(a);
  const nb = process.platform === 'win32' ? path.resolve(b).toLowerCase() : path.resolve(b);
  return na === nb;
}

function withStatus(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function safeResolve(target) {
  const wsRoot = ecosystem.getWorkspaceRoot();
  if (typeof target !== 'string') throw withStatus('path must be a string', 400);
  if (target.includes('\0')) throw withStatus('path contains a NUL byte', 403);

  // Drive-relative ("C:foo") and UNC ("\\\\host\\share") forms.
  if (/^[a-zA-Z]:(?![\\/])/.test(target)) throw withStatus('drive-relative paths are not allowed', 403);
  if (/^[\\/]{2}/.test(target)) throw withStatus('UNC paths are not allowed', 403);

  const abs = path.resolve(wsRoot, target || '.');

  // Compare canonical paths so a symlink or a prefix-sibling cannot slip through.
  const realRoot = realpathNearest(wsRoot);
  const realAbs = realpathNearest(abs);

  const rel = path.relative(realRoot, realAbs);
  if (rel === '') return realAbs; // the workspace root itself
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw withStatus('path escapes workspace root', 403);
  }
  return realAbs;
}

/**
 * Directories the editor never writes into (at root or nested inside subprojects).
 *
 * `.git` and `node_modules` are not project source. Writing
 * `.git/hooks/pre-commit` would turn "the model proposed a file" into code
 * execution on the next commit — a privilege no editor keystroke needs.
 */
const WRITE_DENY = new Set(['.git', 'node_modules']);

/**
 * Refuses a write that lands inside a denied directory (case-insensitively on Windows
 * and across nested subdirectories such as `app/node_modules` or `sub/.git`).
 */
function assertWritable(abs) {
  const rel = path.relative(canonicalWorkspaceRoot(), abs);
  if (!rel) return abs;
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (WRITE_DENY.has(seg.toLowerCase())) {
      throw withStatus(`${seg} is read-only through the editor`, 403);
    }
  }
  return abs;
}

function fail(res, err, code = 400) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : code;
  res.status(status).json({ ok: false, error: String(err?.message || err) });
}

// ---------------------------------------------------------------- info

app.get('/api/info', async (_req, res) => {
  const { bin, source } = resolveSpid3rBin();
  /**
   * Health must be cheap. The version comes from a cached background spawn
   * (spid3r-bin.js); if it has not finished yet we wait a very short moment and
   * then answer with what we have. A health probe that blocks on a process
   * spawn makes a live bridge look dead to start.bat's 3 s check — which is how
   * a second bridge got started on top of a healthy one.
   */
  const version = spid3rVersionCached() ?? (await Promise.race([spid3rVersion(), new Promise((r) => setTimeout(() => r(null), 300))]));
  res.json({
    ok: true,
    // Identity, not decoration: a test driver must be able to tell "my bridge"
    // from "somebody else's bridge already on this port". Two verification runs
    // sharing one bridge produced a green run that tested the wrong process.
    pid: process.pid,
    // Per-run nonce handed down by scripts/run-verify.mjs. Absent in normal use.
    runToken: process.env.SPID3R_RUN_TOKEN ?? null,
    spid3r: { bin, source, version, available: Boolean(bin) },
    workspace: ecosystem.getWorkspaceRoot(),
    platform: process.platform,
  });
});

app.get('/api/ecosystem/status', async (_req, res) => {
  try {
    res.json(await ecosystem.getStatus());
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/create', async (req, res) => {
  try {
    const { mode, name, overwrite } = req.body || {};
    closeWorkspaceWatcher();
    if (overwrite) {
      for (const dispose of [...activeDisposers]) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
    }
    const out = await ecosystem.scaffoldProject({ mode, name, overwrite: Boolean(overwrite) });
    bindWorkspaceWatcher();
    res.json(out);
  } catch (err) {
    bindWorkspaceWatcher();
    fail(res, err);
  }
});

app.post('/api/ecosystem/select', async (req, res) => {
  try {
    const { slug } = req.body || {};
    closeWorkspaceWatcher();
    const out = await ecosystem.selectProject(slug);
    bindWorkspaceWatcher();
    res.json(out);
  } catch (err) {
    bindWorkspaceWatcher();
    fail(res, err);
  }
});

app.get('/api/reference/status', (_req, res) => {
  res.json(referenceStatus());
});

app.post('/api/reference/sync', async (req, res) => {
  try {
    const result = await syncReference({ force: Boolean(req.body?.force) });
    res.json(result);
  } catch (err) {
    fail(res, err, 502);
  }
});

app.get('/api/reference/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').slice(0, 500);
    const limit = Math.max(1, Math.min(20, Number(req.query.limit) || 8));
    const out = await searchReference(q, { limit });
    res.json({ ok: true, query: q, ...out });
  } catch (err) {
    fail(res, err, 500);
  }
});

app.post('/api/ecosystem/delete', async (req, res) => {
  try {
    const { slug } = req.body || {};
    closeWorkspaceWatcher();
    for (const dispose of [...activeDisposers]) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    const out = await ecosystem.deleteProject(slug);
    bindWorkspaceWatcher();
    res.json(out);
  } catch (err) {
    bindWorkspaceWatcher();
    fail(res, err);
  }
});

app.post('/api/ecosystem/rename', async (req, res) => {
  try {
    const { slug, newName } = req.body || {};
    closeWorkspaceWatcher();
    for (const dispose of [...activeDisposers]) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    const out = await ecosystem.renameProject({ slug, newName });
    bindWorkspaceWatcher();
    res.json(out);
  } catch (err) {
    bindWorkspaceWatcher();
    fail(res, err);
  }
});

app.post('/api/ecosystem/open-folder', async (req, res) => {
  try {
    const { folderPath } = req.body || {};
    closeWorkspaceWatcher();
    for (const dispose of [...activeDisposers]) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    const out = await ecosystem.openWorkspaceFolder(folderPath);
    bindWorkspaceWatcher();
    res.json(out);
  } catch (err) {
    bindWorkspaceWatcher();
    fail(res, err);
  }
});

app.post('/api/ecosystem/action', async (req, res) => {
  try {
    res.json(await ecosystem.runEcosystemAction(req.body || {}));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/server', async (req, res) => {
  try {
    const { target, action, port } = req.body || {};
    if (action === 'stop') {
      res.json(await ecosystem.stopEcosystemServer(target));
    } else {
      res.json(await ecosystem.startEcosystemServer({ target, port }));
    }
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/ecosystem/server/logs', (req, res) => {
  try {
    const target = req.query.target === 'mobile-preview' ? 'mobile-preview' : 'web';
    res.json(ecosystem.getServerLogs(target));
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/ecosystem/sdk/status', async (_req, res) => {
  try {
    res.json(ecosystem.getSdkStatus());
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/sdk/check', async (req, res) => {
  try {
    const { indexUrl } = req.body || {};
    res.json(await ecosystem.checkSdkUpdates({ indexUrl }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/sdk/update', async (req, res) => {
  try {
    const { id, channel, archiveUrl, sha256, version, indexUrl } = req.body || {};
    res.json(await ecosystem.installSdkUpdate({ id, channel, archiveUrl, sha256, version, indexUrl }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/sdk/rollback', async (req, res) => {
  try {
    const { id } = req.body || {};
    res.json(await ecosystem.rollbackSdk({ id }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/sdk/channel', async (req, res) => {
  try {
    const { channel } = req.body || {};
    res.json(await ecosystem.setSdkChannel(channel));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/sdk/upgrade-project', async (_req, res) => {
  try {
    res.json(await ecosystem.upgradeActiveProjectSdk());
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/sdk/restore-backup', async (_req, res) => {
  try {
    res.json(await ecosystem.restoreSdkBackup());
  } catch (err) {
    fail(res, err);
  }
});

async function streamUploadToFile(req, { ext, maxBytes }) {
  const destDir = path.join(os.tmpdir(), 'spid3r-uploads');
  await fs.mkdir(destDir, { recursive: true });
  const tmpFile = path.join(destDir, `upload-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}.${ext}`);
  const hasher = crypto.createHash('sha256');
  let total = 0;
  let aborted = false;

  await new Promise((resolve, reject) => {
    const out = createWriteStream(tmpFile);
    const failStream = (err) => {
      if (aborted) return;
      aborted = true;
      try {
        out.destroy();
      } catch {
        /* ignore */
      }
      fs.rm(tmpFile, { force: true }).catch(() => {});
      reject(err);
    };
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        failStream(withStatus(`Uploaded archive exceeds limit (${maxBytes} bytes).`, 413));
        return;
      }
      hasher.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => {
      if (!aborted) out.end();
    });
    req.on('aborted', () => failStream(withStatus('Upload aborted by client.', 400)));
    req.on('error', failStream);
    out.on('error', failStream);
    out.on('finish', () => {
      if (!aborted) resolve();
    });
  });

  if (total === 0) {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
    throw withStatus('Missing raw binary archive body (Content-Type: application/octet-stream).', 400);
  }
  return { filePath: tmpFile, sha256: hasher.digest('hex').toLowerCase(), size: total };
}

app.post('/api/ecosystem/sdk/upload', async (req, res) => {
  let staged = null;
  try {
    const id = String(req.query.id || '');
    const filename = String(req.query.filename || 'sdk.tar.gz');
    const version = req.query.version ? String(req.query.version) : undefined;
    const ext = filename.toLowerCase().endsWith('.zip') ? 'zip' : 'tar.gz';
    staged = await streamUploadToFile(req, { ext, maxBytes: 260 * 1024 * 1024 });
    res.json(await ecosystem.uploadSdkArchive({ id, filename, version, filePath: staged.filePath, sha256: staged.sha256 }));
  } catch (err) {
    fail(res, err);
  } finally {
    if (staged?.filePath) await fs.rm(staged.filePath, { force: true }).catch(() => {});
  }
});

app.post('/api/ecosystem/sdk/link', async (req, res) => {
  try {
    const { id, target, version } = req.body || {};
    res.json(await ecosystem.linkSdk({ id, target, version }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/sdk/switch', async (req, res) => {
  try {
    const { id, version } = req.body || {};
    res.json(await ecosystem.switchSdkVersion({ id, version }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/sdk/delete', async (req, res) => {
  try {
    const { id, version } = req.body || {};
    res.json(await ecosystem.deleteSdk({ id, version }));
  } catch (err) {
    fail(res, err);
  }
});

// Unified IDE Storage Management (inside IDE by default + relocate / migrate / purge)

app.get('/api/storage/status', async (_req, res) => {
  try {
    res.json(await ecosystem.getStorageStatus());
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/storage/relocate', async (req, res) => {
  try {
    const { targetRoot, target = 'all', moveFiles = true } = req.body || {};
    if (moveFiles && (target === 'all' || target === 'models')) {
      await aiRuntime.stop();
      await aiPool.shutdown();
    }
    const result = await ecosystem.relocateStorage({ targetRoot, target, moveFiles });
    if (target === 'all' || target === 'toolchain') {
      resetSpid3rBinCache();
    }
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/storage/reset-inside-ide', async (req, res) => {
  try {
    const { moveFiles = true } = req.body || {};
    if (moveFiles) {
      await aiRuntime.stop();
      await aiPool.shutdown();
    }
    const result = await ecosystem.resetStorageInsideIde({ moveFiles });
    resetSpid3rBinCache();
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/storage/migrate-legacy', async (req, res) => {
  try {
    const { deleteSource = false } = req.body || {};
    if (deleteSource) {
      await aiRuntime.stop();
      await aiPool.shutdown();
    }
    res.json(await ecosystem.migrateLegacyModels({ deleteSource }));
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/storage/discover-models', async (req, res) => {
  try {
    const customDir = typeof req.query.dir === 'string' ? req.query.dir : '';
    res.json(await ecosystem.discoverExternalModels({ customDir }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/storage/adopt-model', async (req, res) => {
  try {
    const { sourcePath, modelId = null, mode, overwrite = false } = req.body || {};
    if (mode === 'move' || mode === 'use-in-place') {
      await aiRuntime.stop();
      await aiPool.shutdown();
    }
    const adopted = await ecosystem.adoptDiscoveredModel({ sourcePath, modelId, mode, overwrite });
    const storage = await ecosystem.getStorageStatus();
    res.json({ ...adopted, storage });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/storage/purge', async (req, res) => {
  try {
    const { includeModels = true, includeSdks = true, includeToolchain = false, includeCache = true, includeLegacy = false } = req.body || {};
    if (includeModels) {
      await aiRuntime.stop();
      await aiPool.shutdown();
    }
    const result = await ecosystem.purgeAllIdeData({ includeModels, includeSdks, includeToolchain, includeCache, includeLegacy });
    if (includeToolchain) {
      resetSpid3rBinCache();
    }
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

// Spid3r Language Toolchain Bootstrapper (auto-install / upload / link / rescan)

app.get('/api/toolchain/status', async (_req, res) => {
  try {
    res.json(await toolchain.getStatus());
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/toolchain/rescan', async (_req, res) => {
  try {
    res.json(await toolchain.rescan());
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/toolchain/check', async (req, res) => {
  try {
    const { indexUrl } = req.body || {};
    res.json(await toolchain.checkLatest({ indexUrl }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/toolchain/install', async (req, res) => {
  try {
    const { url, version, sha256, indexUrl } = req.body || {};
    res.json(await toolchain.installFromUrl({ url, version, sha256, indexUrl }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/toolchain/upload', async (req, res) => {
  let staged = null;
  try {
    const filename = String(req.query.filename || 'spid3r.tar.gz');
    const version = req.query.version ? String(req.query.version) : undefined;
    const ext = filename.toLowerCase().endsWith('.zip') ? 'zip' : 'tar.gz';
    staged = await streamUploadToFile(req, { ext, maxBytes: 400 * 1024 * 1024 });
    res.json(await toolchain.installUploadedArchive({ filename, version, filePath: staged.filePath, sha256: staged.sha256 }));
  } catch (err) {
    fail(res, err);
  } finally {
    if (staged?.filePath) await fs.rm(staged.filePath, { force: true }).catch(() => {});
  }
});

app.post('/api/toolchain/link', async (req, res) => {
  try {
    const { targetPath } = req.body || {};
    res.json(await toolchain.linkLocalBinary({ targetPath }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/toolchain/switch', async (req, res) => {
  try {
    const { version } = req.body || {};
    res.json(await toolchain.switchVersion({ version }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/toolchain/delete', async (req, res) => {
  try {
    const { version } = req.body || {};
    res.json(await toolchain.deleteVersion({ version }));
  } catch (err) {
    fail(res, err);
  }
});

function readRawRequestBody(req, maxBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(withStatus('Proxied request body too large.', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function rewritePreviewHtml(html, prefix) {
  const baseTag = `<base href="${prefix}/">`;
  let out = html.replace(
    /(\b(?:href|src|action|poster)\s*=\s*["'])\/(?!\/|eco-preview\/)/gi,
    `$1${prefix}/`
  );
  if (/<head\b[^>]*>/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, (m) => `${m}\n    ${baseTag}`);
  } else {
    out = `${baseTag}\n${out}`;
  }
  return out;
}

function rewritePreviewCss(css, prefix) {
  return css.replace(/url\(\s*(['"]?)\/(?!\/|eco-preview\/)/gi, `url($1${prefix}/`);
}

// Same-origin iframe proxy for Live Preview so Spid3rWeb's `frame-ancestors 'none'`
// security header stays intact in standalone mode while still rendering inside the IDE.
app.use('/eco-preview/:target', async (req, res) => {
  try {
    const statuses = ecosystem.getServerStatuses();
    const target = req.params.target;
    const prefix = `/eco-preview/${target}`;

    // Never allow PWA Service Workers from mobile-preview to cache across IDE projects.
    if (target === 'mobile-preview' && req.path === '/sw.js') {
      return res
        .status(200)
        .type('application/javascript')
        .set('Cache-Control', 'no-store')
        .send(
          'self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.registration.unregister()));'
        );
    }

    const info = target === 'web' ? statuses.web : target === 'mobile-preview' ? statuses.mobilePreview : null;
    if (!info?.running || !info.port) {
      return res.status(503).type('html').send('<p style="font-family:sans-serif;padding:16px">Preview server is not running.</p>');
    }
    const upstreamPath = req.url && req.url.startsWith('/') ? req.url : `/${req.url || ''}`;
    const upstreamUrl = `http://127.0.0.1:${info.port}${upstreamPath}`;
    const headers = { ...req.headers };
    delete headers.host;
    delete headers['accept-encoding'];
    delete headers['content-length'];
    delete headers.connection;
    delete headers['transfer-encoding'];

    const init = {
      method: req.method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const rawBody = await readRawRequestBody(req);
      if (rawBody.length > 0) init.body = rawBody;
    }

    const up = await fetch(upstreamUrl, init);
    res.status(up.status);
    up.headers.forEach((val, key) => {
      const k = key.toLowerCase();
      if (
        k === 'x-frame-options' ||
        k === 'content-length' ||
        k === 'content-encoding' ||
        k === 'transfer-encoding' ||
        k === 'cross-origin-opener-policy' ||
        k === 'set-cookie'
      ) {
        return;
      }
      if (k === 'content-security-policy') {
        const relaxed = val
          .replace(/frame-ancestors\s+'none'/gi, "frame-ancestors 'self'")
          .replace(/base-uri\s+'none'/gi, "base-uri 'self'")
          .replace(/cross-origin-opener-policy[^;]*;?/gi, '');
        res.setHeader(key, relaxed);
        return;
      }
      if (k === 'location' && val.startsWith('/') && !val.startsWith('//') && !val.startsWith('/eco-preview/')) {
        res.setHeader(key, `${prefix}${val}`);
        return;
      }
      res.setHeader(key, val);
    });
    const setCookies = typeof up.headers.getSetCookie === 'function' ? up.headers.getSetCookie() : [];
    for (const cookie of setCookies) {
      res.append('Set-Cookie', cookie);
    }

    const ctype = (up.headers.get('content-type') || '').toLowerCase();
    const rawBuf = Buffer.from(await up.arrayBuffer());
    if (ctype.includes('text/html')) {
      const rewritten = rewritePreviewHtml(rawBuf.toString('utf8'), prefix);
      res.send(Buffer.from(rewritten, 'utf8'));
      return;
    }
    if (ctype.includes('text/css')) {
      const rewritten = rewritePreviewCss(rawBuf.toString('utf8'), prefix);
      res.send(Buffer.from(rewritten, 'utf8'));
      return;
    }
    res.send(rawBuf);
  } catch (err) {
    res.status(err?.statusCode || 502).type('text').send(`Preview proxy error: ${err?.message || err}`);
  }
});

app.get('/api/ai/status', async (_req, res) => {
  try {
    res.json({ ok: true, status: aiRuntime.status(), pool: aiPool.status(), ...(await aiSummary()) });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/ai/settings', (_req, res) => {
  try {
    const cfg = getConfig();
    res.json({
      ok: true,
      settings: {
        threads: cfg.threads ?? null,
        contextTokens: cfg.contextTokens,
        temperatureChat: cfg.temperatureChat,
        temperatureCode: cfg.temperatureCode,
        gpuLayers: Number(cfg.gpuLayers ?? 0),
        idleStopMinutes: cfg.idleStopMinutes,
        autoRepair: cfg.autoRepair !== false,
      },
    });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ai/settings', (req, res) => {
  try {
    const body = req.body || {};
    const patch = {};
    if ('threads' in body) {
      if (body.threads === null || body.threads === '' || body.threads === 'auto') {
        patch.threads = null;
      } else {
        const t = Math.round(Number(body.threads));
        if (!Number.isFinite(t) || t < 1 || t > 64) throw new Error('threads must be between 1 and 64');
        patch.threads = t;
      }
    }
    if ('contextTokens' in body) {
      const c = Math.round(Number(body.contextTokens));
      if (!Number.isFinite(c) || c < 1024 || c > 131072) throw new Error('contextTokens must be between 1024 and 131072');
      patch.contextTokens = c;
    }
    if ('temperatureChat' in body) {
      const temp = Number(body.temperatureChat);
      if (!Number.isFinite(temp) || temp < 0 || temp > 2) throw new Error('temperatureChat must be between 0 and 2');
      patch.temperatureChat = Math.round(temp * 100) / 100;
    }
    if ('temperatureCode' in body) {
      const temp = Number(body.temperatureCode);
      if (!Number.isFinite(temp) || temp < 0 || temp > 2) throw new Error('temperatureCode must be between 0 and 2');
      patch.temperatureCode = Math.round(temp * 100) / 100;
    }
    if ('gpuLayers' in body) {
      const g = Math.round(Number(body.gpuLayers));
      if (!Number.isFinite(g) || g < 0 || g > 256) throw new Error('gpuLayers must be between 0 and 256');
      patch.gpuLayers = g;
    }
    if ('idleStopMinutes' in body) {
      const m = Math.round(Number(body.idleStopMinutes));
      if (!Number.isFinite(m) || m < 1 || m > 240) throw new Error('idleStopMinutes must be between 1 and 240');
      patch.idleStopMinutes = m;
    }
    if ('autoRepair' in body) {
      patch.autoRepair = Boolean(body.autoRepair);
    }
    const next = setConfigOverride(patch);
    res.json({
      ok: true,
      settings: {
        threads: next.threads ?? null,
        contextTokens: next.contextTokens,
        temperatureChat: next.temperatureChat,
        temperatureCode: next.temperatureCode,
        gpuLayers: Number(next.gpuLayers ?? 0),
        idleStopMinutes: next.idleStopMinutes,
        autoRepair: next.autoRepair !== false,
      },
    });
  } catch (err) {
    fail(res, err, 400);
  }
});

app.post('/api/ai/providers/delete', async (req, res) => {
  try {
    const targetId = String(req.body?.providerId ?? '').trim();
    if (!targetId) throw new Error('providerId is required');
    const st = aiRuntime.status();
    const wasResident = st.endpoint?.id === targetId || st.model?.id === targetId;
    const provider = deleteProvider(targetId);
    if (wasResident) await aiRuntime.stop();
    if (getConfig().chatModelId === provider.id) setConfigOverride({ chatModelId: null });
    res.json({ ok: true, provider, providers: publicProviders(), status: aiRuntime.status(), ...(await aiSummary()) });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ai/patch', async (req, res) => {
  try {
    const { baseline, proposed, hintStart, hintEnd, mode } = req.body || {};
    const result = applyPatch(String(baseline ?? ''), String(proposed ?? ''), { hintStart, hintEnd, mode });
    res.status(result.ok ? 200 : 422).json(result);
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------- filesystem

/**
 * Directory browser for the Open Project Folder dialog.
 *
 * Unlike `/api/fs/*` this endpoint is intentionally not scoped to the active
 * workspace: the user is picking a folder anywhere on the machine. It only
 * lists directories (never file contents), is reachable only from loopback
 * (Host/Origin guard above), and refuses UNC targets.
 */
app.get('/api/fs/browse', async (req, res) => {
  try {
    const raw = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    if (raw.includes('\0')) throw withStatus('path contains a NUL byte', 403);
    if (/^[a-zA-Z]:(?![\\/])/.test(raw)) throw withStatus('drive-relative paths are not allowed', 403);
    if (/^[\\/]{2}/.test(raw)) throw withStatus('UNC paths are not allowed', 403);

    const platform = process.platform;
    const home = realpathNearest(os.homedir());
    const roots = [];
    if (platform === 'win32') {
      for (let code = 65; code <= 90; code += 1) {
        const letter = String.fromCharCode(code);
        const rootPath = `${letter}:\\`;
        const st = await fs.stat(rootPath).catch(() => null);
        if (st?.isDirectory()) roots.push({ name: `Local Disk (${letter}:)`, path: rootPath, kind: 'drive' });
      }
    } else {
      roots.push({ name: platform === 'darwin' ? 'Macintosh HD' : 'File System', path: '/', kind: 'root' });
    }

    const shortcutCandidates = [
      { name: 'Home', icon: 'home', candidates: [home] },
      {
        name: 'Desktop',
        icon: 'device-desktop',
        candidates: [path.join(home, 'Desktop'), path.join(home, 'OneDrive', 'Desktop')],
      },
      {
        name: 'Documents',
        icon: 'file',
        candidates: [path.join(home, 'Documents'), path.join(home, 'OneDrive', 'Documents')],
      },
      { name: 'Downloads', icon: 'cloud-download', candidates: [path.join(home, 'Downloads')] },
      { name: 'Current Workspace', icon: 'folder-opened', candidates: [ecosystem.getWorkspaceRoot()] },
    ];
    const shortcuts = [];
    for (const item of shortcutCandidates) {
      for (const candidate of item.candidates) {
        if (!candidate) continue;
        const st = await fs.stat(candidate).catch(() => null);
        if (st?.isDirectory()) {
          shortcuts.push({ name: item.name, path: realpathNearest(candidate), icon: item.icon });
          break;
        }
      }
    }

    const requested = raw ? path.resolve(raw) : home;
    const resolved = realpathNearest(requested);
    let st;
    try {
      st = await fs.stat(resolved);
    } catch (err) {
      if (err?.code === 'ENOENT') throw withStatus(`Folder not found: ${raw || requested}`, 404);
      throw err;
    }
    if (!st.isDirectory()) throw withStatus(`Not a folder: ${raw || requested}`, 400);

    let entries;
    try {
      entries = await fs.readdir(resolved, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'EACCES' || err?.code === 'EPERM') throw withStatus(`Permission denied: ${resolved}`, 403);
      throw err;
    }
    const MAX_BROWSE_DIRS = 1000;
    const dirs = [];
    let truncated = false;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (dirs.length >= MAX_BROWSE_DIRS) {
        truncated = true;
        break;
      }
      dirs.push({ name: entry.name, path: path.join(resolved, entry.name) });
    }
    dirs.sort((a, b) => {
      const ah = a.name.startsWith('.');
      const bh = b.name.startsWith('.');
      if (ah !== bh) return ah ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    const parentDir = path.dirname(resolved);
    res.json({
      ok: true,
      platform,
      path: resolved,
      parent: sameFsPath(parentDir, resolved) ? null : parentDir,
      home,
      roots,
      shortcuts,
      dirs,
      truncated,
    });
  } catch (err) {
    fail(res, err, 404);
  }
});

app.get('/api/fs/list', async (req, res) => {
  try {
    const realRoot = canonicalWorkspaceRoot();
    const dir = safeResolve(req.query.path || '.');
    const showHidden = req.query.showHidden === '1' || req.query.showHidden === 'true';
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const items = await Promise.all(
      entries
        .filter((e) => e.name !== '.git' && e.name !== 'node_modules' && (showHidden || !e.name.startsWith('.')))
        .map(async (e) => {
          const full = path.join(dir, e.name);
          let size = 0;
          let mtime = 0;
          try {
            const st = await fs.stat(full);
            size = st.size;
            mtime = st.mtimeMs;
          } catch {
            /* race with delete */
          }
          return {
            name: e.name,
            path: path.relative(realRoot, full).split(path.sep).join('/'),
            isDir: e.isDirectory(),
            size,
            mtime,
          };
        })
    );
    items.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    res.json({ ok: true, path: path.relative(realRoot, dir).split(path.sep).join('/'), items });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/fs/files', async (req, res) => {
  try {
    const realRoot = canonicalWorkspaceRoot();
    const showHidden = req.query.showHidden === '1' || req.query.showHidden === 'true';
    const files = [];
    const MAX_INDEX_FILES = 3000;
    let truncated = false;

    async function walk(dir) {
      if (files.length >= MAX_INDEX_FILES) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (files.length >= MAX_INDEX_FILES) {
          truncated = true;
          return;
        }
        if (SEARCH_SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith('.') && !showHidden && entry.name !== '.env' && entry.name !== '.env.example' && entry.name !== '.gitignore') {
          if (entry.isDirectory() || entry.name.startsWith('.')) continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const relPath = path.relative(realRoot, full).split(path.sep).join('/');
          files.push({ path: relPath, name: entry.name });
        }
      }
    }

    await walk(realRoot);
    res.json({ ok: true, files, truncated });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/fs/read', async (req, res) => {
  try {
    const file = safeResolve(req.query.path);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (err) {
      if (err?.code === 'ENOENT') throw withStatus(`file not found: ${req.query.path}`, 404);
      throw err;
    }
    if (!stat.isFile()) throw withStatus(`not a file: ${req.query.path}`, 400);
    if (stat.size > 8 * 1024 * 1024) throw withStatus('file too large to open (>8 MB)', 413);
    const buf = await fs.readFile(file);
    const sample = buf.subarray(0, 8192);
    if (sample.includes(0)) throw withStatus('binary files cannot be opened as UTF-8 text', 415);
    res.json({ ok: true, path: req.query.path, content: buf.toString('utf8') });
  } catch (err) {
    fail(res, err, 404);
  }
});

/**
 * Streams previewable media (images, audio, video, PDF) for the tab viewers.
 *
 * `/api/fs/read` intentionally rejects binaries; the media viewer needs raw
 * bytes instead. Only an allow-list of extensions is served, with `nosniff`
 * and (for SVG, which can carry script) a sandbox CSP so opening the URL
 * directly can never execute workspace content in the bridge's origin.
 * Range requests are honoured so `<video>`/`<audio>` can seek.
 */
const MEDIA_MIME_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.ico', 'image/x-icon'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.oga', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'],
  ['.flac', 'audio/flac'],
  ['.opus', 'audio/ogg'],
  ['.weba', 'audio/webm'],
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.ogv', 'video/ogg'],
  ['.mov', 'video/quicktime'],
  ['.mkv', 'video/x-matroska'],
  ['.pdf', 'application/pdf'],
]);

app.get('/api/fs/media', async (req, res) => {
  try {
    const file = safeResolve(req.query.path);
    const ext = path.extname(file).toLowerCase();
    const mime = MEDIA_MIME_TYPES.get(ext);
    if (!mime) throw withStatus(`unsupported media type: ${ext || '(none)'}`, 415);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (err) {
      if (err?.code === 'ENOENT') throw withStatus(`file not found: ${req.query.path}`, 404);
      throw err;
    }
    if (!stat.isFile()) throw withStatus(`not a file: ${req.query.path}`, 400);

    res.setHeader('Content-Type', mime);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    if (ext === '.svg') {
      // An SVG opened directly in a browser tab is a same-origin document;
      // sandboxing it keeps any embedded script from calling the bridge API.
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }

    const pipe = (stream) => {
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
      if (match && (match[1] || match[2])) {
        let start;
        let end;
        if (match[1] === '') {
          const suffix = Number(match[2]);
          start = Math.max(0, stat.size - suffix);
          end = stat.size - 1;
        } else {
          start = Number(match[1]);
          end = match[2] === '' ? stat.size - 1 : Math.min(Number(match[2]), stat.size - 1);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
          res.status(416);
          res.setHeader('Content-Range', `bytes */${stat.size}`);
          res.end();
          return;
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        res.setHeader('Content-Length', String(end - start + 1));
        pipe(createReadStream(file, { start, end }));
        return;
      }
    }

    res.setHeader('Content-Length', String(stat.size));
    pipe(createReadStream(file));
  } catch (err) {
    if (!res.headersSent) fail(res, err, 404);
    else res.end();
  }
});

const BINARY_PREVIEW_BYTES = 1024;

/**
 * Metadata + hex preview for files `/api/fs/read` refuses as UTF-8 text.
 * Reads only the first KiB so multi-megabyte binaries (.wasm, .exe, archives)
 * stay cheap to inspect in the binary tab.
 */
app.get('/api/fs/binary', async (req, res) => {
  try {
    const file = safeResolve(req.query.path);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (err) {
      if (err?.code === 'ENOENT') throw withStatus(`file not found: ${req.query.path}`, 404);
      throw err;
    }
    if (!stat.isFile()) throw withStatus(`not a file: ${req.query.path}`, 400);
    const length = Math.min(stat.size, BINARY_PREVIEW_BYTES);
    const buf = Buffer.alloc(length);
    if (length > 0) {
      const handle = await fs.open(file, 'r');
      try {
        await handle.read(buf, 0, length, 0);
      } finally {
        await handle.close();
      }
    }
    res.json({
      ok: true,
      path: req.query.path,
      name: path.basename(file),
      size: stat.size,
      previewBase64: buf.toString('base64'),
      previewLength: length,
      truncated: stat.size > length,
    });
  } catch (err) {
    fail(res, err, 404);
  }
});

/** Raw byte download for binary files the text viewer cannot render. */
app.get('/api/fs/download', async (req, res) => {
  try {
    const file = safeResolve(req.query.path);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (err) {
      if (err?.code === 'ENOENT') throw withStatus(`file not found: ${req.query.path}`, 404);
      throw err;
    }
    if (!stat.isFile()) throw withStatus(`not a file: ${req.query.path}`, 400);
    const name = path.basename(file);
    const asciiName = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Content-Length', String(stat.size));
    const stream = createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch (err) {
    if (!res.headersSent) fail(res, err, 404);
    else res.end();
  }
});

app.post('/api/fs/write', async (req, res) => {
  try {
    const body = req.body || {};
    const file = assertWritable(safeResolve(body.path));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body.content ?? '', 'utf8');
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/mkdir', async (req, res) => {
  try {
    const body = req.body || {};
    await fs.mkdir(assertWritable(safeResolve(body.path)), { recursive: true });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/rename', async (req, res) => {
  try {
    const body = req.body || {};
    const from = assertWritable(safeResolve(body.from));
    const to = assertWritable(safeResolve(body.to));
    await fs.rename(from, to);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/delete', async (req, res) => {
  try {
    const body = req.body || {};
    const target = assertWritable(safeResolve(body.path));
    // Deleting the workspace root would take the whole project with it.
    if (sameFsPath(target, canonicalWorkspaceRoot())) {
      throw withStatus('refusing to delete the workspace root', 403);
    }
    await fs.rm(target, { recursive: true, force: false });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

const SEARCH_SKIP_DIRS = new Set(['.git', 'node_modules', '.spid3r-data', '.sdk-backup', 'dist', 'build']);
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_MATCHES = 200;
const MAX_SEARCH_PER_FILE = 20;

function globToRegExp(glob) {
  const normalized = String(glob || '').trim().replace(/\\/g, '/');
  if (!normalized) return null;
  let re = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        re += '.*';
        i += 1;
        if (normalized[i + 1] === '/') i += 1;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`(?:^|/)${re}$`, 'i');
}

function parseGlobList(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => globToRegExp(s))
    .filter(Boolean);
}

function matchesSearchFilters(relPath, includeRes, excludeRes) {
  if (includeRes.length > 0 && !includeRes.some((r) => r.test(relPath))) return false;
  if (excludeRes.length > 0 && excludeRes.some((r) => r.test(relPath))) return false;
  return true;
}

function buildSearchRegex(query, { caseSensitive = false, wholeWord = false, regex = false } = {}) {
  const escaped = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wrapped = wholeWord ? `\\b(?:${escaped})\\b` : escaped;
  try {
    return new RegExp(wrapped, caseSensitive ? 'g' : 'gi');
  } catch (err) {
    throw withStatus(`invalid regular expression: ${err?.message || err}`, 400);
  }
}

app.get('/api/fs/search', async (req, res) => {
  try {
    const query = String(req.query.q ?? '').trim();
    if (!query) {
      return res.json({ ok: true, query: '', matches: [], truncated: false });
    }
    const caseSensitive = req.query.case === '1' || req.query.case === 'true';
    const wholeWord = req.query.word === '1' || req.query.word === 'true';
    const regex = req.query.regex === '1' || req.query.regex === 'true';
    const includeRes = parseGlobList(req.query.include);
    const excludeRes = parseGlobList(req.query.exclude);
    const matcher = buildSearchRegex(query, { caseSensitive, wholeWord, regex });

    const realRoot = canonicalWorkspaceRoot();
    const matches = [];
    let truncated = false;

    async function walk(dir) {
      if (matches.length >= MAX_SEARCH_MATCHES) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (matches.length >= MAX_SEARCH_MATCHES) {
          truncated = true;
          return;
        }
        if (entry.name.startsWith('.') && entry.name !== '.env' && entry.name !== '.env.example') {
          if (SEARCH_SKIP_DIRS.has(entry.name) || entry.isDirectory()) continue;
        }
        if (SEARCH_SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const relPath = path.relative(realRoot, full).split(path.sep).join('/');
          if (!matchesSearchFilters(relPath, includeRes, excludeRes)) continue;
          let st;
          try {
            st = await fs.stat(full);
          } catch {
            continue;
          }
          if (st.size > MAX_SEARCH_FILE_BYTES) continue;
          let buf;
          try {
            buf = await fs.readFile(full);
          } catch {
            continue;
          }
          if (buf.includes(0)) continue; // skip binary files
          const lines = buf.toString('utf8').split(/\r?\n/);
          let fileHits = 0;
          for (let i = 0; i < lines.length; i += 1) {
            const lineText = lines[i];
            matcher.lastIndex = 0;
            const m = matcher.exec(lineText);
            if (m && m[0].length > 0) {
              matches.push({
                path: relPath,
                line: i + 1,
                col: m.index + 1,
                text: lineText.slice(0, 260),
              });
              fileHits += 1;
              if (fileHits >= MAX_SEARCH_PER_FILE || matches.length >= MAX_SEARCH_MATCHES) {
                truncated = true;
                break;
              }
            }
          }
        }
      }
    }

    await walk(realRoot);
    res.json({ ok: true, query, matches, truncated });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/replace', async (req, res) => {
  try {
    const body = req.body || {};
    const query = String(body.query ?? '');
    if (!query.trim()) throw withStatus('query is required', 400);
    const replacement = String(body.replacement ?? '');
    const caseSensitive = Boolean(body.caseSensitive);
    const wholeWord = Boolean(body.wholeWord);
    const regex = Boolean(body.regex);
    const includeRes = parseGlobList(body.include);
    const excludeRes = parseGlobList(body.exclude);
    const matcher = buildSearchRegex(query, { caseSensitive, wholeWord, regex });

    const realRoot = canonicalWorkspaceRoot();
    const MAX_REPLACE_FILES = 500;
    const updatedPaths = [];
    let replacements = 0;

    async function tryReplaceFile(full) {
      if (updatedPaths.length >= MAX_REPLACE_FILES) return;
      assertWritable(full);
      const relPath = path.relative(realRoot, full).split(path.sep).join('/');
      if (!matchesSearchFilters(relPath, includeRes, excludeRes)) return;
      let st;
      try {
        st = await fs.stat(full);
      } catch {
        return;
      }
      if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return;
      const buf = await fs.readFile(full);
      if (buf.includes(0)) return;
      const original = buf.toString('utf8');
      matcher.lastIndex = 0;
      let fileCount = 0;
      const updated = original.replace(matcher, (...args) => {
        const matchStr = args[0];
        if (!matchStr) return matchStr;
        fileCount += 1;
        return regex ? matchStr.replace(new RegExp(matcher.source, matcher.flags.replace('g', '')), replacement) : replacement;
      });
      if (fileCount > 0 && updated !== original) {
        await fs.writeFile(full, updated, 'utf8');
        replacements += fileCount;
        updatedPaths.push(relPath);
      }
    }

    if (Array.isArray(body.paths) && body.paths.length > 0) {
      for (const rel of body.paths) {
        if (updatedPaths.length >= MAX_REPLACE_FILES) break;
        const full = assertWritable(safeResolve(rel));
        await tryReplaceFile(full);
      }
    } else {
      async function walk(dir) {
        if (updatedPaths.length >= MAX_REPLACE_FILES) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (updatedPaths.length >= MAX_REPLACE_FILES) return;
          if (SEARCH_SKIP_DIRS.has(entry.name)) continue;
          if (entry.name.startsWith('.') && entry.name !== '.env' && entry.name !== '.env.example') {
            if (entry.isDirectory()) continue;
          }
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) await walk(full);
          else if (entry.isFile()) await tryReplaceFile(full);
        }
      }
      await walk(realRoot);
    }

    res.json({ ok: true, filesChanged: updatedPaths.length, replacements, updatedPaths });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/reveal', async (req, res) => {
  try {
    const abs = safeResolve(req.body?.path || '.');
    const rel = path.relative(canonicalWorkspaceRoot(), abs).split(path.sep).join('/') || '.';
    if (process.env.SPID3R_NO_OPEN !== '1') {
      const target = existsSync(abs) ? abs : path.dirname(abs);
      if (process.platform === 'win32') {
        const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
      } else if (process.platform === 'darwin') {
        const child = spawn('open', [target], { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        const child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore' });
        child.unref();
      }
    }
    res.json({ ok: true, path: rel, abs });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------- exec (buffered)

/**
 * Maps a logical action to real spid3r argv.
 * Order matters: options must precede the script path.
 */
function buildArgs({ action, file, engine, jit, extra }) {
  const safeExtra = Array.isArray(extra) ? extra.map(String) : [];
  const eng = engine || 'vm';
  // --jit is a VM-only modifier and is silently ignored under --prof/--coverage,
  // so it is only emitted for a plain run on the vm engine.
  const jitFlag = eng === 'vm' && jit ? [`--jit=${jit}`] : [];

  switch (action) {
    case 'run':
      return ['run', `--engine=${eng}`, ...jitFlag, ...safeExtra, file];
    case 'run-prof':
      // Opcode profiling requires the VM engine (--tree/--native do not emit opcode tables).
      return ['run', '--engine=vm', '--prof', ...safeExtra, file];
    case 'run-coverage':
      // Line coverage is supported strictly by the VM engine.
      return ['run', '--engine=vm', '--coverage', ...safeExtra, file];
    case 'check':
      return ['check', file, '--json'];
    case 'fmt':
      return ['fmt', file];
    case 'build':
      return ['build', file, '--release', ...safeExtra];
    case 'compile':
      return ['compile', file, ...safeExtra];
    case 'disasm':
      return ['disasm', file];
    case 'bundle-wasm':
      return ['bundle', file, '--target', 'wasm', ...safeExtra];
    case 'test':
      return ['test', '--format', 'json', ...safeExtra];
    case 'version':
      return ['--version'];
    default:
      throw new Error(`unknown action: ${action}`);
  }
}

const FILELESS_ACTIONS = new Set(['test', 'version']);

/**
 * Actions that read an existing source file. For these a missing path is an
 * error worth explaining, not something to forward to the compiler.
 */
const NEEDS_EXISTING_FILE = new Set([
  'run',
  'run-prof',
  'run-coverage',
  'check',
  'fmt',
  'build',
  'compile',
  'disasm',
  'bundle-wasm',
]);

/**
 * Refuses to hand the compiler a path that does not exist, and names the file
 * the user almost certainly meant.
 *
 * `spid3r run yamin.matrix` in a workspace that holds `yamin.mt` used to reach
 * the compiler and come back as `usage error: '…yamin.matrix' is not a file`:
 * true, and useless — it repeats the path that was typed instead of pointing at
 * the one that exists. A wrong extension is the mistake in almost every one of
 * these, so a sibling with the same stem is suggested by name.
 */
function assertRunnableFile(abs) {
  let stat = null;
  try {
    stat = statSync(abs);
  } catch {
    stat = null;
  }
  if (stat) {
    if (stat.isFile()) return abs;
    throw new Error(`${path.basename(abs)} is a directory, not a file`);
  }
  const dir = path.dirname(abs);
  const stem = path.basename(abs, path.extname(abs));
  let siblings = [];
  try {
    siblings = readdirSync(dir).filter((name) => path.basename(name, path.extname(name)) === stem);
  } catch {
    /* the directory itself is gone */
  }
  const hint = siblings.length ? ` Did you mean ${siblings.slice(0, 3).join(' or ')}?` : '';
  throw new Error(`${path.relative(ecosystem.getWorkspaceRoot(), abs) || path.basename(abs)} does not exist.${hint}`);
}

const BLOCKED_USER_ENV = new Set(['PATH', 'COMSPEC', 'NODE_OPTIONS', 'SPID3R_BIN', 'LD_PRELOAD', 'LD_LIBRARY_PATH']);

function sanitizeUserEnv(rawEnv) {
  const out = {};
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return out;
  for (const [k, v] of Object.entries(rawEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    if (BLOCKED_USER_ENV.has(k.toUpperCase())) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = String(v);
    }
  }
  return out;
}

app.post('/api/exec', async (req, res) => {
  try {
    const wsRoot = ecosystem.getWorkspaceRoot();
    const { action, file, engine, jit, extra, env } = req.body || {};
    if (!FILELESS_ACTIONS.has(action) && !file) throw new Error('file is required');
    const resolved = file ? safeResolve(file) : undefined;
    if (resolved && NEEDS_EXISTING_FILE.has(action)) assertRunnableFile(resolved);
    const args = buildArgs({ action, file: resolved, engine, jit, extra });
    const started = Date.now();
    const result = await runSpid3rBuffered(args, {
      cwd: wsRoot,
      env: { ...ecosystem.buildSpid3rEnv(wsRoot), ...sanitizeUserEnv(env) },
      timeout: 60000,
    });
    res.json({ ok: true, ...result, durationMs: Date.now() - started, argv: args });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------- git / source control

app.get('/api/git/status', async (_req, res) => {
  try {
    const status = await getGitStatus(ecosystem.getWorkspaceRoot());
    res.json(status);
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/git/diff', async (req, res) => {
  try {
    const relPath = String(req.query.path || '');
    const staged = req.query.staged === '1' || req.query.staged === 'true';
    const result = await getGitDiff(ecosystem.getWorkspaceRoot(), safeResolve, relPath, staged);
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/git/stage', async (req, res) => {
  try {
    const { paths, path: singlePath, all } = req.body || {};
    const status = await gitStage(ecosystem.getWorkspaceRoot(), safeResolve, paths ?? singlePath, Boolean(all));
    res.json(status);
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/git/unstage', async (req, res) => {
  try {
    const { paths, path: singlePath, all } = req.body || {};
    const status = await gitUnstage(ecosystem.getWorkspaceRoot(), safeResolve, paths ?? singlePath, Boolean(all));
    res.json(status);
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/git/discard', async (req, res) => {
  try {
    const target = req.body?.path;
    const status = await gitDiscard(ecosystem.getWorkspaceRoot(), safeResolve, target);
    res.json(status);
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/git/commit', async (req, res) => {
  try {
    const status = await gitCommit(ecosystem.getWorkspaceRoot(), req.body?.message);
    res.json(status);
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/git/init', async (_req, res) => {
  try {
    const status = await gitInit(ecosystem.getWorkspaceRoot());
    res.json(status);
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------- static

const DIST = path.join(PROJECT_ROOT, 'dist');
let lastGoodIndexHtml = null;
app.use(
  express.static(DIST, {
    index: false,
    setHeaders(res, filePath) {
      const normalized = filePath.replace(/\\/g, '/');
      if (/\/assets\/[^/]+-[a-zA-Z0-9_-]{6,}\.[a-z0-9]+$/i.test(normalized)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
      }
    },
  })
);
app.get(/^\/(?!api\/).*/, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  try {
    const html = await fs.readFile(path.join(DIST, 'index.html'), 'utf8');
    lastGoodIndexHtml = html;
    res.type('html').send(html);
  } catch {
    if (lastGoodIndexHtml) {
      res.type('html').send(lastGoodIndexHtml);
      return;
    }
    res
      .status(503)
      .type('html')
      .send(
        '<h1>ANSNEW IDE</h1><p>The frontend has not been built yet. Run <code>npm run dev</code> for development, or <code>npm run build</code> first.</p>'
      );
  }
});

// ---------------------------------------------------------------- websockets

const server = createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  /**
   * One frame cannot be allowed to cost unbounded memory. The largest real
   * payload is an `agent`/`propose` frame carrying a whole file, and a 5 MB
   * source file is already extreme — 16 MB leaves a wide margin while keeping
   * a single hostile frame from allocating gigabytes.
   */
  maxPayload: 16 * 1024 * 1024,
});

/**
 * Single-instance enforcement.
 *
 * start.bat already probes /api/info before launching, but that check races the
 * listen: two launches a second apart both see "no bridge", both start, and the
 * loser died with an uncaught EADDRINUSE stack trace (the `uncaughtException`
 * handler printed "FATAL" and start.bat reported a failed launch). The bridge
 * must refuse to be a duplicate on its own: if a healthy instance already owns
 * the port, say so and exit 0 — the IDE is up, which is what the launcher
 * asked for, and a second instance must never reap the first one's engines or
 * swap the served build underneath a live page.
 */
async function probeExistingBridge() {
  try {
    const res = await fetch(`http://${HOST}:${PORT}/api/info`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    if (body && body.ok && body.pid) return body;
  } catch {
    /* nothing there, or not an HTTP server — both mean "not my bridge" */
  }
  return null;
}

const existing = await probeExistingBridge();
if (existing && existing.pid !== process.pid) {
  console.log(
    `\n  [bridge] another Spid3r Studio bridge is already running on http://${HOST}:${PORT}` +
      ` (pid ${existing.pid}${existing.workspace ? `, workspace ${existing.workspace}` : ''}).` +
      `\n           This instance will exit; open the running one instead.\n`
  );
  process.exit(0);
}

// The AI runtime is a singleton shared by every /ai socket: one llama-server
// child, one model per task, idle-stopped after ten minutes (see runtime.js).
// A hard kill of a previous bridge leaves that child running (Windows does not
// take children with the parent), so clear those before starting another.
//
// The sweep runs in the BACKGROUND rather than before `listen`. On a busy
// machine the PowerShell process enumeration can take several seconds, and
// blocking the bind that long makes a perfectly healthy bridge invisible to
// start.bat's 3 s health check — which then launches a second bridge. Listening
// first lets the page load immediately; `warmChatEngine` awaits this promise,
// so no engine is spawned while an orphan is still holding RAM and a port.
const reapPromise = reapOrphanedModelServers()
  .then((reaped) => {
    if (reaped.length) {
      console.log(`  [bridge] reclaimed ${reaped.length} orphaned model server(s): ${reaped.join(', ')}`);
    }
    return reaped;
  })
  .catch(() => []);

const aiRuntime = new AiRuntime({ onLog: (msg) => console.log(msg) });
const aiPool = new DualModelPool({ onLog: (msg) => console.log(msg) });
// Every path out of this process must take the inference server with it.
// 'exit' covers graceful termination; SIGINT is Ctrl+C; SIGHUP/SIGBREAK are
// what Windows delivers on console close (the launcher's window). A hard
// TerminateProcess bypasses all of them — that residual is recorded in
// plan §14 Phase 9, and the graceful paths are what the launcher and tests use.
const fsWatchClients = new Set();
const activeDisposers = new Set();
const pendingWatchPaths = new Set();
let activeFsWatcher = null;
let fsWatchTimer = null;
let watchedRoot = '';

function registerDisposer(fn) {
  activeDisposers.add(fn);
  return () => activeDisposers.delete(fn);
}

function shouldIgnoreWatchPath(relPath) {
  if (!relPath) return false;
  const normalized = String(relPath).split(/[\\/]/).filter(Boolean);
  return normalized.some(
    (seg) =>
      seg === '.git' ||
      seg === 'node_modules' ||
      seg === '.spid3r-data' ||
      seg === '.spid3r-ai' ||
      seg === '.sdk-backup'
  );
}

function broadcastFsChange(relPath) {
  const payload = JSON.stringify({ type: 'fs:changed', path: relPath || '' });
  for (const client of fsWatchClients) {
    if (client.readyState === 1) {
      client.send(payload);
    }
  }
}

function closeWorkspaceWatcher() {
  if (fsWatchTimer) {
    clearTimeout(fsWatchTimer);
    fsWatchTimer = null;
  }
  pendingWatchPaths.clear();
  if (activeFsWatcher) {
    try {
      activeFsWatcher.close();
    } catch {
      /* ignore */
    }
    activeFsWatcher = null;
  }
  watchedRoot = '';
}

function bindWorkspaceWatcher() {
  const wsRoot = ecosystem.getWorkspaceRoot();
  if (watchedRoot === wsRoot && activeFsWatcher) return;
  closeWorkspaceWatcher();
  watchedRoot = wsRoot;
  if (!existsSync(wsRoot)) return;
  try {
    activeFsWatcher = fsWatch(wsRoot, { recursive: true }, (_eventType, filename) => {
      const rel = filename ? String(filename).split(path.sep).join('/') : '';
      if (shouldIgnoreWatchPath(rel)) return;
      pendingWatchPaths.add(rel);
      if (fsWatchTimer) clearTimeout(fsWatchTimer);
      fsWatchTimer = setTimeout(() => {
        fsWatchTimer = null;
        const batch = [...pendingWatchPaths];
        pendingWatchPaths.clear();
        if (batch.length === 0) {
          broadcastFsChange('');
          return;
        }
        for (const changed of batch) {
          broadcastFsChange(changed);
          if (changed) void invalidateWorkspaceSymbolGraph(wsRoot, changed);
        }
      }, 250);
    });
    activeFsWatcher.on('error', () => {
      /* keep bridge resilient if directory vanishes */
    });
  } catch {
    activeFsWatcher = null;
  }
}

const stopAi = () => {
  aiRuntime.shutdown();
  aiPool.shutdown();
  void ecosystem.stopAllEcosystemServers();
  for (const dispose of [...activeDisposers]) {
    try {
      dispose();
    } catch {
      /* ignore */
    }
  }
  activeDisposers.clear();
  if (fsWatchTimer) {
    clearTimeout(fsWatchTimer);
    fsWatchTimer = null;
  }
  pendingWatchPaths.clear();
  if (activeFsWatcher) {
    try {
      activeFsWatcher.close();
    } catch {
      /* ignore */
    }
    activeFsWatcher = null;
  }
};
process.on('exit', stopAi);
process.on('SIGINT', () => {
  stopAi();
  process.exit(0);
});
// A dying bridge used to vanish without a trace — the launcher window closed
// and the user only saw a dead IDE. These handlers make the cause visible.
// unhandledRejection logs and keeps serving (a failed background promise must
// not take the IDE down); uncaughtException logs and exits, so start.bat's
// `pause` keeps the real error on screen instead of a mystery.
process.on('unhandledRejection', (reason) => {
  console.error(`\n  [bridge] unhandled rejection (kept running): ${reason?.stack || reason}\n`);
});
process.on('uncaughtException', (err) => {
  console.error(`\n  [bridge] FATAL: ${err?.stack || err}\n  The bridge cannot continue. start.bat will keep this message visible.\n`);
  stopAi();
  process.exit(1);
});
process.on('SIGHUP', () => {
  stopAi();
  process.exit(0);
});
process.on('SIGBREAK', () => {
  stopAi();
  process.exit(0);
});

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  // Same trust boundary as the REST surface: a WebSocket that spawns a shell
  // must not be reachable from a page on another origin.
  if (!isLoopbackHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
    console.warn(`[ws] rejected upgrade ${pathname}: host=${req.headers.host} origin=${req.headers.origin}`);
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  if (pathname.startsWith('/eco-preview/')) {
    const match = /^\/eco-preview\/(web|mobile-preview)(?:\/(.*))?$/.exec(pathname);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const target = match[1];
    const statuses = ecosystem.getServerStatuses();
    const info = target === 'web' ? statuses.web : statuses.mobilePreview;
    if (!info?.running || !info.port) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const prefix = `/eco-preview/${target}`;
    const rawUrl = req.url || '/';
    const strippedUrl = rawUrl.startsWith(prefix) ? rawUrl.slice(prefix.length) || '/' : '/';
    const upstreamPath = strippedUrl.startsWith('/') ? strippedUrl : `/${strippedUrl}`;

    const upstream = net.connect(info.port, '127.0.0.1');
    upstream.on('connect', () => {
      const lines = [`${req.method || 'GET'} ${upstreamPath} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (name.toLowerCase() === 'host') {
          lines.push(`${name}: 127.0.0.1:${info.port}`);
        } else {
          lines.push(`${name}: ${value}`);
        }
      }
      lines.push('', '');
      upstream.write(lines.join('\r\n'));
      if (head && head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    const tearDown = () => {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      try {
        upstream.destroy();
      } catch {
        /* ignore */
      }
    };
    upstream.on('error', () => {
      try {
        socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch {
        /* ignore */
      }
      tearDown();
    });
    socket.on('error', tearDown);
    socket.on('close', tearDown);
    upstream.on('close', tearDown);
    return;
  }

  if (!['/lsp', '/dap', '/exec', '/term', '/ai', '/fs'].includes(pathname)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, pathname);
  });
});

wss.on('connection', (ws, req, pathname) => {
  const { bin } = resolveSpid3rBin();
  const wsRoot = ecosystem.getWorkspaceRoot();
  const spid3rEnv = ecosystem.buildSpid3rEnv(wsRoot);

  if (pathname === '/lsp') {
    const proxy = attachJsonRpcProxy(ws, { bin, args: ['lsp'], cwd: wsRoot, env: spid3rEnv, label: 'lsp' });
    const unregister = registerDisposer(() => proxy.dispose());
    ws.on('close', unregister);
    ws.on('error', unregister);
    return;
  }

  if (pathname === '/dap') {
    const proxy = attachJsonRpcProxy(ws, { bin, args: ['debug', '--dap'], cwd: wsRoot, env: spid3rEnv, label: 'dap' });
    const unregister = registerDisposer(() => proxy.dispose());
    ws.on('close', unregister);
    ws.on('error', unregister);
    return;
  }

  if (pathname === '/exec') {
    handleExecSocket(ws);
    return;
  }

  if (pathname === '/term') {
    handleTermSocket(ws, req);
    return;
  }

  if (pathname === '/fs') {
    bindWorkspaceWatcher();
    fsWatchClients.add(ws);
    ws.on('close', () => fsWatchClients.delete(ws));
    ws.on('error', () => fsWatchClients.delete(ws));
    return;
  }

  if (pathname === '/ai') {
    warmChatEngine();
    handleAiSocket(ws, aiRuntime, { workspaceRoot: wsRoot, spid3rBin: bin, modelPool: aiPool });
  }
});

/**
 * Starts the preferred chat model in the background, once per bridge life.
 * Deliberately failure-tolerant: a missing vendor binary or undownloaded
 * weight must not break the IDE — the pane already reports what is missing.
 */
let chatWarmed = false;
function warmChatEngine() {
  if (chatWarmed || process.env.SPID3R_NO_WARM === '1') return;
  chatWarmed = true;
  const cfg = getConfig();
  const rec = recommendLocalAi();
  const effectiveEnabled = cfg.localAiEnabled ?? rec.defaultEnabled;
  if (!effectiveEnabled && !isCustomModelId(cfg.chatModelId)) {
    console.log(`[ai] warm start skipped: ${rec.reason}`);
    return;
  }
  // Wait for the orphan sweep first: spawning an engine while an orphaned one
  // still holds its port and its RAM is the exact duplicate the sweep exists to
  // prevent. The wait is bounded by reap.js's own timeout.
  reapPromise
    .then(() => aiRuntime.ensureStarted('chat'))
    .then((st) => console.log(`[ai] warm start: ${st.model?.id ?? 'chat model'} ready in background`))
    .catch((err) => console.log(`[ai] warm start skipped (non-fatal): ${err.message}`));
}

/** Streaming command execution with cancellation. */
function handleExecSocket(ws) {
  let current = null;
  const cleanup = () => {
    try {
      current?.kill();
    } catch {
      /* ignore */
    }
    current = null;
  };
  const unregister = registerDisposer(cleanup);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'kill') {
      cleanup();
      return;
    }

    if (msg.type !== 'start') return;
    const { bin } = resolveSpid3rBin();
    if (!bin) {
      ws.send(JSON.stringify({ type: 'stderr', data: 'spid3r executable not found.\n' }));
      ws.send(JSON.stringify({ type: 'exit', code: -1 }));
      return;
    }

    let args;
    try {
      if (!FILELESS_ACTIONS.has(msg.action) && !msg.file) {
        throw new Error('file is required');
      }
      const resolved = msg.file ? safeResolve(msg.file) : undefined;
      if (resolved && NEEDS_EXISTING_FILE.has(msg.action)) assertRunnableFile(resolved);
      args = buildArgs({
        action: msg.action,
        file: resolved,
        engine: msg.engine,
        jit: msg.jit,
        extra: msg.extra,
      });
    } catch (err) {
      ws.send(JSON.stringify({ type: 'stderr', data: `error: ${err.message}\n` }));
      // 2, not -1: this is a usage error, and the pane already renders a
      // non-zero exit the same way it renders the compiler's own exit 2.
      ws.send(JSON.stringify({ type: 'exit', code: 2 }));
      return;
    }

    const started = Date.now();
    // A second `start` without an intervening `kill` would overwrite `current`
    // and leave the first child running with no handle to stop it — it would
    // keep writing to this socket and burn CPU until the process group died.
    // Kill the previous run first; the client treats that exit as stale.
    cleanup();
    ws.send(JSON.stringify({ type: 'start', argv: args }));

    const wsRoot = ecosystem.getWorkspaceRoot();
    const child = spawn(bin, args, {
      cwd: wsRoot,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', ...ecosystem.buildSpid3rEnv(wsRoot), ...sanitizeUserEnv(msg.env) },
    });
    current = child;

    child.stdout.on('data', (d) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'stdout', data: d.toString() })));
    child.stderr.on('data', (d) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'stderr', data: d.toString() })));
    child.on('error', (err) => {
      if (current === child) current = null;
      ws.readyState === 1 && ws.send(JSON.stringify({ type: 'stderr', data: `spawn error: ${err.message}\n` }));
    });
    child.on('close', (code) => {
      if (current === child) current = null;
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'exit', code, durationMs: Date.now() - started }));
      }
    });
  });

  ws.on('close', () => {
    unregister();
    cleanup();
  });
  // Without an error listener, a socket reset becomes an unhandled 'error'
  // event and takes the bridge down with it.
  ws.on('error', () => {
    unregister();
    cleanup();
  });
}

/**
 * Terminal. Uses a real ConPTY via node-pty so ANSI, progress bars, colours and
 * interactive programs (spid3r repl, spid3r debug) all behave normally.
 * Falls back to a line-based shell if node-pty is unavailable.
 */
function resolveShellBinary(shellOpt) {
  const isWin = process.platform === 'win32';
  const defaultShell = isWin ? process.env.COMSPEC || 'cmd.exe' : process.env.SHELL || '/bin/bash';
  const requested = String(shellOpt || 'default').toLowerCase();
  if (isWin) {
    if (requested === 'powershell') return 'powershell.exe';
    if (requested === 'cmd') return 'cmd.exe';
    if (requested === 'bash') {
      const candidates = [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      ];
      return candidates.find((p) => existsSync(p)) || defaultShell;
    }
    return defaultShell;
  }
  if (requested === 'bash') return '/bin/bash';
  if (requested === 'powershell') return 'pwsh';
  return defaultShell;
}

async function handleTermSocket(ws, req) {
  let cwd = ecosystem.getWorkspaceRoot();
  const spid3rEnv = ecosystem.buildSpid3rEnv(cwd);
  const send = (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
  let shellOpt = 'default';
  try {
    const parsedUrl = new URL(req?.url || '/term', 'http://localhost');
    shellOpt = parsedUrl.searchParams.get('shell') || 'default';
    const cwdParam = parsedUrl.searchParams.get('cwd');
    if (cwdParam) {
      const candidate = safeResolve(cwdParam);
      const st = await fs.stat(candidate).catch(() => null);
      if (st?.isDirectory()) cwd = candidate;
    }
  } catch {
    shellOpt = 'default';
  }

  let pty = null;
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    pty = require('node-pty');
  } catch {
    pty = null;
  }

  if (!pty) {
    return handleLineShell(ws, shellOpt, cwd);
  }

  // The socket may have closed during the await above. Registering handlers on a
  // dead socket would spawn a PTY that nobody can ever kill.
  if (ws.readyState !== 1) return;

  const defaultShell = process.platform === 'win32' ? process.env.COMSPEC || 'cmd.exe' : process.env.SHELL || '/bin/bash';
  const requestedShell = resolveShellBinary(shellOpt);

  let proc;
  try {
    proc = pty.spawn(requestedShell, [], {
      name: 'xterm-256color',
      cols: 100,
      rows: 24,
      cwd,
      env: { ...process.env, TERM: 'xterm-256color', ...spid3rEnv },
    });
  } catch (firstErr) {
    if (requestedShell !== defaultShell) {
      try {
        proc = pty.spawn(defaultShell, [], {
          name: 'xterm-256color',
          cols: 100,
          rows: 24,
          cwd,
          env: { ...process.env, TERM: 'xterm-256color', ...spid3rEnv },
        });
      } catch (err) {
        send({ type: 'stderr', data: `terminal unavailable: ${err.message}\n` });
        return handleLineShell(ws, shellOpt, cwd);
      }
    } else {
      // A bad COMSPEC or a missing ConPTY must not take the whole bridge down.
      send({ type: 'stderr', data: `terminal unavailable: ${firstErr.message}\n` });
      return handleLineShell(ws, shellOpt, cwd);
    }
  }

  let exited = false;
  let killed = false;
  send({ type: 'ready', cwd, pty: true });

  proc.onData((data) => send({ type: 'stdout', data }));
  proc.onExit(({ exitCode }) => {
    exited = true;
    send({ type: 'exit', code: exitCode });
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  });

  ws.on('message', (raw) => {
    if (exited || killed) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === 'input' && typeof msg.data === 'string') {
      try {
        proc.write(msg.data);
      } catch {
        /* pty already gone */
      }
    } else if (msg.type === 'resize' && msg.cols > 0 && msg.rows > 0) {
      try {
        proc.resize(msg.cols, msg.rows);
      } catch {
        /* pty already gone */
      }
    }
  });

  // Bypass node-pty's Win32 _getConsoleProcessList() fork (conpty_console_list_agent.js),
  // which throws "Error: AttachConsole failed" on Node 26 / Windows when killing ConPTY.
  const killProc = () => {
    if (killed) return;
    killed = true;
    if (process.platform === 'win32') {
      if (!exited && proc.pid > 0) {
        try {
          const tk = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          tk.on('error', () => {});
        } catch {
          /* ignore */
        }
      }
      const agent = proc._agent;
      if (agent && agent._useConpty && !agent._useConptyDll) {
        try {
          agent._inSocket?.destroy?.();
        } catch {}
        try {
          agent._outSocket?.destroy?.();
        } catch {}
        try {
          agent._ptyNative?.kill?.(agent._pty, false);
        } catch {}
        try {
          agent._conoutSocketWorker?.dispose?.();
        } catch {}
        return;
      }
    }
    if (!exited) {
      try {
        proc.kill();
      } catch {
        /* already dead */
      }
    }
  };
  const unregister = registerDisposer(killProc);
  ws.on('close', () => {
    unregister();
    killProc();
  });
  ws.on('error', () => {
    unregister();
    killProc();
  });
}

/** Dependency-free fallback: one shell per command, no ANSI. */
function handleLineShell(ws, shellOpt = 'default', initialCwd = null) {
  let cwd = initialCwd || ecosystem.getWorkspaceRoot();
  const isWin = process.platform === 'win32';
  const send = (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));
  const children = new Set();

  const killChildren = () => {
    for (const child of children) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    children.clear();
  };
  const unregister = registerDisposer(killChildren);
  ws.on('close', () => {
    unregister();
    killChildren();
  });
  ws.on('error', () => {
    unregister();
    killChildren();
  });

  send({ type: 'ready', cwd, pty: false });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type !== 'line') return;

    const line = String(msg.data || '').trim();
    if (!line) {
      send({ type: 'prompt', cwd });
      return;
    }

    const cdMatch = /^cd(?:\s+(.+))?$/.exec(line);
    if (cdMatch) {
      const target = cdMatch[1] ? cdMatch[1].replace(/^["']|["']$/g, '') : ecosystem.getWorkspaceRoot();
      const next = path.resolve(cwd, target);
      fs.stat(next)
        .then((st) => {
          if (!st.isDirectory()) throw new Error('not a directory');
          cwd = next;
          send({ type: 'prompt', cwd });
        })
        .catch((err) => {
          send({ type: 'stderr', data: `cd: ${err.message}\n` });
          send({ type: 'prompt', cwd });
        });
      return;
    }

    const resolved = resolveShellBinary(shellOpt);
    const lower = resolved.toLowerCase();
    let args;
    if (isWin) {
      if (lower.includes('powershell') || lower.endsWith('pwsh')) args = ['-NoProfile', '-Command', line];
      else if (lower.includes('bash')) args = ['-c', line];
      else args = ['/d', '/s', '/c', line];
    } else {
      args = ['-c', line];
    }

    const child = spawn(resolved, args, { cwd, windowsHide: true, env: { ...process.env, ...ecosystem.buildSpid3rEnv(cwd) } });
    children.add(child);
    child.stdout.on('data', (d) => send({ type: 'stdout', data: d.toString() }));
    child.stderr.on('data', (d) => send({ type: 'stderr', data: d.toString() }));
    child.on('error', (err) => {
      children.delete(child);
      send({ type: 'stderr', data: `${err.message}\n` });
    });
    child.on('close', (code) => {
      children.delete(child);
      send({ type: 'exit', code });
      send({ type: 'prompt', cwd });
    });
  });
}

/**
 * A failed bind must be reported as a sentence, not as a stack trace from an
 * uncaught exception.
 *
 * EADDRINUSE has two very different meanings and the user needs to know which:
 *   - a healthy bridge already owns the port → we are the duplicate; exit 0 so
 *     start.bat and scripts treat "the IDE is already up" as success;
 *   - some other process owns it (a zombie node, a wedged listener, a VPN
 *     helper) → exit 1 with an instruction, because nothing will answer.
 */
server.on('error', async (err) => {
  if (err.code === 'EADDRINUSE') {
    const other = await probeExistingBridge();
    if (other && other.pid && other.pid !== process.pid) {
      console.log(
        `\n  [bridge] port ${PORT} is already served by bridge pid ${other.pid}` +
          `${other.workspace ? ` (workspace ${other.workspace})` : ''} — this instance will exit.\n`
      );
      process.exit(0);
    }
    console.error(
      `\n  [bridge] port ${PORT} is held by another process that is not answering /api/info.\n` +
        `           Close the other Spid3r Studio window, the leftover node process, or the\n` +
        `           VPN/firewall helper holding it, then start again.\n`
    );
    process.exit(1);
  }
  console.error(`\n  [bridge] cannot listen on ${HOST}:${PORT}: ${err.message}\n`);
  process.exit(1);
});

server.listen(PORT, HOST, async () => {
  // Resolve the toolchain version once, in the background, so the health
  // endpoint never has to spawn anything (see /api/info).
  primeSpid3rVersion();
  // Keep the local Spid3r docs/examples mirror fresh in the background
  // (unref'd timer; failures are swallowed and retried on the next tick).
  startReferenceAutoSync();
  await fs.mkdir(DEFAULT_WORKSPACE_ROOT, { recursive: true }).catch(() => {});
  bindWorkspaceWatcher();
  const { bin, source } = resolveSpid3rBin();
  console.log(`\n  Spid3r Studio bridge`);
  console.log(`  http://${HOST}:${PORT}`);
  console.log(`  workspace : ${ecosystem.getWorkspaceRoot()}`);
  console.log(`  spid3r    : ${bin || '(not found)'}${bin ? ` [${source}]` : ''}\n`);
  if (!bin) {
    console.warn('  ! spid3r was not found. Set SPID3R_BIN to its full path.\n');
  }
});
