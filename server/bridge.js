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
import fs from 'node:fs/promises';
import { realpathSync, readdirSync, statSync, watch as fsWatch, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { spawn } from 'node:child_process';
import { resolveSpid3rBin, spid3rVersion, primeSpid3rVersion, spid3rVersionCached, runSpid3rBuffered } from './spid3r-bin.js';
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
app.use(express.json({ limit: '16mb' }));

/**
 * The bridge can write files, spawn processes and open a shell, so it must only
 * be reachable from the local origin. Binding to loopback is not enough on its
 * own: DNS rebinding lets a page on any domain resolve to 127.0.0.1 and then
 * talk to us with its own Host and Origin. Both are checked.
 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function hostOf(value) {
  if (!value) return null;
  // Strip the port; handle bracketed IPv6.
  const bracketed = /^\[([^\]]+)\]/.exec(value);
  if (bracketed) return bracketed[1];
  const idx = value.lastIndexOf(':');
  return idx === -1 ? value : value.slice(0, idx);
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

function safeResolve(target) {
  const wsRoot = ecosystem.getWorkspaceRoot();
  if (typeof target !== 'string') throw new Error('path must be a string');
  if (target.includes('\0')) throw new Error('path contains a NUL byte');

  // Drive-relative ("C:foo") and UNC ("\\\\host\\share") forms.
  if (/^[a-zA-Z]:(?![\\/])/.test(target)) throw new Error('drive-relative paths are not allowed');
  if (/^[\\/]{2}/.test(target)) throw new Error('UNC paths are not allowed');

  const abs = path.resolve(wsRoot, target || '.');

  // Compare canonical paths so a symlink or a prefix-sibling cannot slip through.
  const realRoot = realpathNearest(wsRoot);
  const realAbs = realpathNearest(abs);

  const rel = path.relative(realRoot, realAbs);
  if (rel === '') return realAbs; // the workspace root itself
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('path escapes workspace root');
  }
  return realAbs;
}

/**
 * Top-level directories the editor never writes into.
 *
 * `.git` and `node_modules` are not project source. Writing
 * `.git/hooks/pre-commit` would turn "the model proposed a file" into code
 * execution on the next commit — a privilege no editor keystroke needs. The
 * tree already hides both, so nothing a user can click is affected.
 */
const WRITE_DENY = new Set(['.git', 'node_modules']);

/**
 * Refuses a write that lands inside a denied directory.
 *
 * Takes the already-resolved absolute path so the check runs on the same
 * canonical form `safeResolve` validated — a `..` segment or a symlinked
 * ancestor cannot smuggle the write past this.
 */
function assertWritable(abs) {
  const rel = path.relative(realpathNearest(ecosystem.getWorkspaceRoot()), abs);
  const first = rel.split(path.sep)[0];
  if (rel !== '' && WRITE_DENY.has(first)) {
    throw new Error(`${first} is read-only through the editor`);
  }
  return abs;
}

function fail(res, err, code = 400) {
  res.status(code).json({ ok: false, error: String(err?.message || err) });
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
    const { mode, name } = req.body || {};
    const out = await ecosystem.scaffoldProject({ mode, name });
    bindWorkspaceWatcher();
    res.json(out);
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/ecosystem/select', async (req, res) => {
  try {
    const { slug } = req.body || {};
    const out = await ecosystem.selectProject(slug);
    bindWorkspaceWatcher();
    res.json(out);
  } catch (err) {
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

app.post(
  '/api/ecosystem/sdk/upload',
  express.raw({ type: 'application/octet-stream', limit: '260mb' }),
  async (req, res) => {
    try {
      const id = String(req.query.id || '');
      const filename = String(req.query.filename || 'sdk.tar.gz');
      const version = req.query.version ? String(req.query.version) : undefined;
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return fail(res, new Error('Missing raw binary archive body (Content-Type: application/octet-stream).'));
      }
      res.json(await ecosystem.uploadSdkArchive({ id, filename, version, buffer: req.body }));
    } catch (err) {
      fail(res, err);
    }
  }
);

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
    }
    res.json(await ecosystem.relocateStorage({ targetRoot, target, moveFiles }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/storage/reset-inside-ide', async (req, res) => {
  try {
    const { moveFiles = true } = req.body || {};
    if (moveFiles) {
      await aiRuntime.stop();
    }
    res.json(await ecosystem.resetStorageInsideIde({ moveFiles }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/storage/migrate-legacy', async (req, res) => {
  try {
    const { deleteSource = false } = req.body || {};
    if (deleteSource) {
      await aiRuntime.stop();
    }
    res.json(await ecosystem.migrateLegacyModels({ deleteSource }));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/storage/purge', async (req, res) => {
  try {
    const { includeModels = true, includeSdks = true, includeToolchain = true, includeCache = true, includeLegacy = false } = req.body || {};
    if (includeModels) {
      await aiRuntime.stop();
    }
    res.json(await ecosystem.purgeAllIdeData({ includeModels, includeSdks, includeToolchain, includeCache, includeLegacy }));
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

app.post(
  '/api/toolchain/upload',
  express.raw({ type: 'application/octet-stream', limit: '400mb' }),
  async (req, res) => {
    try {
      const filename = String(req.query.filename || 'spid3r.tar.gz');
      const version = req.query.version ? String(req.query.version) : undefined;
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return fail(res, new Error('Missing raw binary archive body (Content-Type: application/octet-stream).'));
      }
      res.json(await toolchain.installUploadedArchive({ filename, version, buffer: req.body }));
    } catch (err) {
      fail(res, err);
    }
  }
);

app.post('/api/toolchain/link', async (req, res) => {
  try {
    const { targetPath } = req.body || {};
    res.json(await toolchain.linkLocalBinary({ targetPath }));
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

// Same-origin iframe proxy for Live Preview so Spid3rWeb's `frame-ancestors 'none'`
// security header stays intact in standalone mode while still rendering inside the IDE.
app.use('/eco-preview/:target', async (req, res) => {
  try {
    const statuses = ecosystem.getServerStatuses();
    const target = req.params.target;
    const info = target === 'web' ? statuses.web : target === 'mobile-preview' ? statuses.mobilePreview : null;
    if (!info?.running || !info.port) {
      return res.status(503).type('html').send('<p style="font-family:sans-serif;padding:16px">Preview server is not running.</p>');
    }
    const upstreamUrl = `http://127.0.0.1:${info.port}${req.url || '/'}`;
    const headers = { ...req.headers };
    delete headers.host;
    delete headers['accept-encoding'];
    const init = {
      method: req.method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    };
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body && Object.keys(req.body).length > 0) {
      init.body = JSON.stringify(req.body);
    }
    const up = await fetch(upstreamUrl, init);
    res.status(up.status);
    up.headers.forEach((val, key) => {
      const k = key.toLowerCase();
      if (k === 'x-frame-options' || k === 'content-length' || k === 'content-encoding' || k === 'transfer-encoding') return;
      if (k === 'content-security-policy') {
        const relaxed = val
          .replace(/frame-ancestors\s+'none'/gi, "frame-ancestors 'self'")
          .replace(/cross-origin-opener-policy/gi, 'cross-origin-opener-policy');
        res.setHeader(key, relaxed);
        return;
      }
      if (k === 'location' && val.startsWith('/')) {
        res.setHeader(key, `/eco-preview/${target}${val}`);
        return;
      }
      res.setHeader(key, val);
    });
    const buf = Buffer.from(await up.arrayBuffer());
    res.send(buf);
  } catch (err) {
    res.status(502).type('text').send(`Preview proxy error: ${err?.message || err}`);
  }
});

app.get('/api/ai/status', async (_req, res) => {
  try {
    res.json({ ok: true, status: aiRuntime.status(), ...(await aiSummary()) });
  } catch (err) {
    fail(res, err);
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
    res.json(applyPatch(String(baseline ?? ''), String(proposed ?? ''), { hintStart, hintEnd, mode }));
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------- filesystem

app.get('/api/fs/list', async (req, res) => {
  try {
    const dir = safeResolve(req.query.path || '.');
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const items = await Promise.all(
      entries
        .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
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
            path: path.relative(ecosystem.getWorkspaceRoot(), full).split(path.sep).join('/'),
            isDir: e.isDirectory(),
            size,
            mtime,
          };
        })
    );
    items.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    res.json({ ok: true, path: path.relative(ecosystem.getWorkspaceRoot(), dir).split(path.sep).join('/'), items });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/fs/read', async (req, res) => {
  try {
    const file = safeResolve(req.query.path);
    const stat = await fs.stat(file);
    if (stat.size > 8 * 1024 * 1024) throw new Error('file too large to open (>8 MB)');
    const content = await fs.readFile(file, 'utf8');
    res.json({ ok: true, path: req.query.path, content });
  } catch (err) {
    fail(res, err, 404);
  }
});

app.post('/api/fs/write', async (req, res) => {
  try {
    const file = assertWritable(safeResolve(req.body.path));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, req.body.content ?? '', 'utf8');
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/mkdir', async (req, res) => {
  try {
    await fs.mkdir(assertWritable(safeResolve(req.body.path)), { recursive: true });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/rename', async (req, res) => {
  try {
    const from = assertWritable(safeResolve(req.body.from));
    const to = assertWritable(safeResolve(req.body.to));
    await fs.rename(from, to);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/delete', async (req, res) => {
  try {
    const target = assertWritable(safeResolve(req.body.path));
    // Deleting the workspace root would take the whole project with it.
    if (path.resolve(target) === path.resolve(ecosystem.getWorkspaceRoot())) {
      throw new Error('refusing to delete the workspace root');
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

app.get('/api/fs/search', async (req, res) => {
  try {
    const query = String(req.query.q ?? '').trim();
    if (!query) {
      return res.json({ ok: true, query: '', matches: [] });
    }
    const wsRoot = ecosystem.getWorkspaceRoot();
    const needle = query.toLowerCase();
    const matches = [];

    async function walk(dir) {
      if (matches.length >= MAX_SEARCH_MATCHES) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (matches.length >= MAX_SEARCH_MATCHES) return;
        if (entry.name.startsWith('.') && entry.name !== '.env' && entry.name !== '.env.example') {
          if (SEARCH_SKIP_DIRS.has(entry.name) || entry.isDirectory()) continue;
        }
        if (SEARCH_SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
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
          const relPath = path.relative(wsRoot, full).split(path.sep).join('/');
          const lines = buf.toString('utf8').split(/\r?\n/);
          let fileHits = 0;
          for (let i = 0; i < lines.length; i += 1) {
            const lineText = lines[i];
            const idx = lineText.toLowerCase().indexOf(needle);
            if (idx !== -1) {
              matches.push({
                path: relPath,
                line: i + 1,
                col: idx + 1,
                text: lineText.slice(0, 260),
              });
              fileHits += 1;
              if (fileHits >= MAX_SEARCH_PER_FILE || matches.length >= MAX_SEARCH_MATCHES) break;
            }
          }
        }
      }
    }

    await walk(wsRoot);
    res.json({ ok: true, query, matches });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/fs/reveal', async (req, res) => {
  try {
    const abs = safeResolve(req.body?.path || '.');
    const rel = path.relative(ecosystem.getWorkspaceRoot(), abs).split(path.sep).join('/') || '.';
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
function buildArgs({ action, file, engine, jit, extra = [] }) {
  const eng = engine || 'vm';
  // --jit is a VM-only modifier and is silently ignored under --prof/--coverage,
  // so it is only emitted for a plain run on the vm engine.
  const jitFlag = eng === 'vm' && jit ? [`--jit=${jit}`] : [];

  switch (action) {
    case 'run':
      return ['run', `--engine=${eng}`, ...jitFlag, ...extra, file];
    case 'run-prof':
      // Opcode profiling requires the VM engine (--tree/--native do not emit opcode tables).
      return ['run', '--engine=vm', '--prof', ...extra, file];
    case 'run-coverage':
      // Line coverage is supported strictly by the VM engine.
      return ['run', '--engine=vm', '--coverage', ...extra, file];
    case 'check':
      return ['check', file, '--json'];
    case 'fmt':
      return ['fmt', file];
    case 'build':
      return ['build', file, '--release', ...extra];
    case 'compile':
      return ['compile', file, ...extra];
    case 'disasm':
      return ['disasm', file];
    case 'bundle-wasm':
      return ['bundle', file, '--target', 'wasm', ...extra];
    case 'test':
      return ['test', '--format', 'json'];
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

app.post('/api/exec', async (req, res) => {
  try {
    const wsRoot = ecosystem.getWorkspaceRoot();
    const { action, file, engine, jit, extra } = req.body || {};
    if (!FILELESS_ACTIONS.has(action) && !file) throw new Error('file is required');
    const resolved = file ? safeResolve(file) : undefined;
    if (resolved && NEEDS_EXISTING_FILE.has(action)) assertRunnableFile(resolved);
    const args = buildArgs({ action, file: resolved, engine, jit, extra });
    const started = Date.now();
    const result = await runSpid3rBuffered(args, {
      cwd: wsRoot,
      env: ecosystem.buildSpid3rEnv(wsRoot),
      timeout: 60000,
    });
    res.json({ ok: true, ...result, durationMs: Date.now() - started, argv: args });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------- static

const DIST = path.join(PROJECT_ROOT, 'dist');
app.use(express.static(DIST));
app.get(/^\/(?!api\/).*/, async (_req, res) => {
  try {
    const html = await fs.readFile(path.join(DIST, 'index.html'), 'utf8');
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(html);
  } catch {
    res
      .status(503)
      .type('html')
      .send(
        '<h1>Spid3r Studio</h1><p>The frontend has not been built yet. Run <code>npm run dev</code> for development, or <code>npm run build</code> first.</p>'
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
let activeFsWatcher = null;
let fsWatchTimer = null;
let watchedRoot = '';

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

function bindWorkspaceWatcher() {
  const wsRoot = ecosystem.getWorkspaceRoot();
  if (watchedRoot === wsRoot && activeFsWatcher) return;
  if (activeFsWatcher) {
    try {
      activeFsWatcher.close();
    } catch {
      /* ignore */
    }
    activeFsWatcher = null;
  }
  watchedRoot = wsRoot;
  if (!existsSync(wsRoot)) return;
  try {
    activeFsWatcher = fsWatch(wsRoot, { recursive: true }, (_eventType, filename) => {
      const rel = filename ? String(filename).split(path.sep).join('/') : '';
      if (shouldIgnoreWatchPath(rel)) return;
      if (fsWatchTimer) clearTimeout(fsWatchTimer);
      fsWatchTimer = setTimeout(() => {
        fsWatchTimer = null;
        broadcastFsChange(rel);
        if (rel) void invalidateWorkspaceSymbolGraph(wsRoot, rel);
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
  const { pathname } = new URL(req.url, 'http://localhost');

  // Same trust boundary as the REST surface: a WebSocket that spawns a shell
  // must not be reachable from a page on another origin.
  if (!isLoopbackHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
    console.warn(`[ws] rejected upgrade ${pathname}: host=${req.headers.host} origin=${req.headers.origin}`);
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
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
    attachJsonRpcProxy(ws, { bin, args: ['lsp'], cwd: wsRoot, env: spid3rEnv, label: 'lsp' });
    return;
  }

  if (pathname === '/dap') {
    attachJsonRpcProxy(ws, { bin, args: ['debug', '--dap'], cwd: wsRoot, env: spid3rEnv, label: 'dap' });
    return;
  }

  if (pathname === '/exec') {
    handleExecSocket(ws, bin);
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
function handleExecSocket(ws, bin) {
  let current = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'kill') {
      current?.kill();
      current = null;
      return;
    }

    if (msg.type !== 'start') return;
    if (!bin) {
      ws.send(JSON.stringify({ type: 'stderr', data: 'spid3r executable not found.\n' }));
      ws.send(JSON.stringify({ type: 'exit', code: -1 }));
      return;
    }

    let args;
    try {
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
    if (current) {
      current.kill();
      current = null;
    }
    ws.send(JSON.stringify({ type: 'start', argv: args }));

    const wsRoot = ecosystem.getWorkspaceRoot();
    const child = spawn(bin, args, {
      cwd: wsRoot,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1', ...ecosystem.buildSpid3rEnv(wsRoot) },
    });
    current = child;

    child.stdout.on('data', (d) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'stdout', data: d.toString() })));
    child.stderr.on('data', (d) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'stderr', data: d.toString() })));
    child.on('error', (err) => {
      ws.readyState === 1 && ws.send(JSON.stringify({ type: 'stderr', data: `spawn error: ${err.message}\n` }));
    });
    child.on('close', (code) => {
      current = null;
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'exit', code, durationMs: Date.now() - started }));
      }
    });
  });

  ws.on('close', () => current?.kill());
  // Without an error listener, a socket reset becomes an unhandled 'error'
  // event and takes the bridge down with it.
  ws.on('error', () => current?.kill());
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
        'bash.exe',
      ];
      return candidates.find((p) => p === 'bash.exe' || existsSync(p)) || defaultShell;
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
    return handleLineShell(ws);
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
        send({ type: 'ready', cwd, pty: false });
        return handleLineShell(ws);
      }
    } else {
      // A bad COMSPEC or a missing ConPTY must not take the whole bridge down.
      send({ type: 'stderr', data: `terminal unavailable: ${firstErr.message}\n` });
      send({ type: 'ready', cwd, pty: false });
      return handleLineShell(ws);
    }
  }

  send({ type: 'ready', cwd, pty: true });

  proc.onData((data) => send({ type: 'stdout', data }));
  proc.onExit(({ exitCode }) => {
    send({ type: 'exit', code: exitCode });
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === 'input') proc.write(msg.data);
    else if (msg.type === 'resize' && msg.cols > 0 && msg.rows > 0) {
      try {
        proc.resize(msg.cols, msg.rows);
      } catch {
        /* pty already gone */
      }
    }
  });

  const killProc = () => {
    try {
      proc.kill();
    } catch {
      /* already dead */
    }
  };
  ws.on('close', killProc);
  ws.on('error', killProc);
}

/** Dependency-free fallback: one shell per command, no ANSI. */
function handleLineShell(ws) {
  let cwd = ecosystem.getWorkspaceRoot();
  const isWin = process.platform === 'win32';
  const send = (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj));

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

    const shell = isWin ? process.env.COMSPEC || 'cmd.exe' : process.env.SHELL || '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', line] : ['-c', line];

    const child = spawn(shell, args, { cwd, windowsHide: true, env: { ...process.env, ...ecosystem.buildSpid3rEnv(cwd) } });
    child.stdout.on('data', (d) => send({ type: 'stdout', data: d.toString() }));
    child.stderr.on('data', (d) => send({ type: 'stderr', data: d.toString() }));
    child.on('error', (err) => send({ type: 'stderr', data: `${err.message}\n` }));
    child.on('close', (code) => {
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
  bindWorkspaceWatcher();
  const { bin, source } = resolveSpid3rBin();
  await fs.mkdir(DEFAULT_WORKSPACE_ROOT, { recursive: true }).catch(() => {});
  console.log(`\n  Spid3r Studio bridge`);
  console.log(`  http://${HOST}:${PORT}`);
  console.log(`  workspace : ${ecosystem.getWorkspaceRoot()}`);
  console.log(`  spid3r    : ${bin || '(not found)'}${bin ? ` [${source}]` : ''}\n`);
  if (!bin) {
    console.warn('  ! spid3r was not found. Set SPID3R_BIN to its full path.\n');
  }
});
