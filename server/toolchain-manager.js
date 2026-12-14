/**
 * Spid3r Language Toolchain Bootstrapper & Manager.
 *
 * Handles missing-toolchain onboarding on worldwide client machines:
 *   - 1-click download/install into `.spid3r-data/toolchain/`
 *   - Offline archive upload (.zip / .tar.gz) with SHA-256 + traversal guard
 *   - Linking an existing `spid3r` binary or installation folder
 *   - System PATH re-scan + live cache reset without restarting the IDE
 *   - Clean version deletion / unlinking
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getActiveToolchainDir } from './storage-manager.js';
import { resolveSpid3rBin, spid3rVersion, resetSpid3rBinCache } from './spid3r-bin.js';
import { compareVersions } from './sdk-manager.js';
import { extractArchiveSafely } from './archive-utils.js';

const execFileAsync = promisify(execFile);

const EXE = process.platform === 'win32' ? 'spid3r.exe' : 'spid3r';
const MAX_ARCHIVE_BYTES = 400 * 1024 * 1024;
const OFFICIAL_REPO = 'https://github.com/needyamin/spid3r';
const RELEASES_URL = 'https://github.com/needyamin/spid3r/releases';
const DEFAULT_INDEX_URL = 'https://raw.githubusercontent.com/needyamin/ansnew-ide/main/ecosystem-index.json';

function sanitizeVersionDir(version) {
  const clean = String(version || '0.0.0')
    .trim()
    .replace(/^v/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64);
  return clean || '0.0.0';
}

function assertAllowedUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && isLoopback) return parsed;
  throw new Error(`Refusing insecure download protocol "${parsed.protocol}" (HTTPS required).`);
}

function syncDirSize(dir) {
  if (!dir || !existsSync(dir)) return 0;
  let total = 0;
  function walk(cur) {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      try {
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) total += statSync(full).size;
      } catch {
        /* ignore */
      }
    }
  }
  walk(dir);
  return total;
}

async function copyDirRecursive(src, dst) {
  const st = await fs.stat(src);
  if (st.isDirectory()) {
    await fs.mkdir(dst, { recursive: true });
    for (const entry of await fs.readdir(src)) {
      await copyDirRecursive(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
}

async function findExecutableRecursive(rootDir, maxDepth = 4) {
  async function search(dir, depth) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && e.name.toLowerCase() === EXE) {
        return path.join(dir, e.name);
      }
    }
    if (depth >= maxDepth) return null;
    for (const e of entries) {
      if (e.isDirectory()) {
        const hit = await search(path.join(dir, e.name), depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }
  return search(rootDir, 0);
}

function pickGithubAsset(assets = [], platform = process.platform, arch = process.arch) {
  const osTokens =
    platform === 'win32'
      ? ['win', 'windows']
      : platform === 'darwin'
        ? ['darwin', 'macos', 'osx', 'apple']
        : ['linux'];
  const archTokens = arch === 'arm64' ? ['arm64', 'aarch64'] : ['x64', 'x86_64', 'amd64'];
  const candidates = assets.filter((a) => {
    const name = String(a?.name || '').toLowerCase();
    if (!/\.(zip|tar\.gz|tgz)$/i.test(name)) return false;
    const osMatch = osTokens.some((t) => name.includes(t));
    const archMatch = archTokens.some((t) => name.includes(t)) || (!name.includes('arm64') && !name.includes('x64'));
    return osMatch && archMatch;
  });
  return candidates[0] || null;
}

export function createToolchainManager({ projectRoot, toolchainDir: explicitDir } = {}) {
  const getToolchainDir = () => (explicitDir ? path.resolve(explicitDir) : getActiveToolchainDir(projectRoot));
  const getStatePath = () => path.join(getToolchainDir(), 'state.json');
  const manifestPath = path.join(projectRoot, 'vendor', 'ecosystem', 'manifest.json');

  function readIndexUrl() {
    if (process.env.SPID3R_ECOSYSTEM_INDEX_URL) return process.env.SPID3R_ECOSYSTEM_INDEX_URL;
    try {
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
      return m.indexUrl || DEFAULT_INDEX_URL;
    } catch {
      return DEFAULT_INDEX_URL;
    }
  }

  function readStateSync() {
    try {
      const raw = readFileSync(getStatePath(), 'utf8');
      return JSON.parse(raw) || {};
    } catch {
      return {};
    }
  }

  async function writeState(nextState) {
    const dir = getToolchainDir();
    const stateFile = path.join(dir, 'state.json');
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, stateFile);
  }

  function listInstalledVersions() {
    const versionsDir = path.join(getToolchainDir(), 'versions');
    if (!existsSync(versionsDir)) return [];
    const { bin } = resolveSpid3rBin();
    const normBin = bin ? (process.platform === 'win32' ? path.resolve(bin).toLowerCase() : path.resolve(bin)) : '';
    try {
      return readdirSync(versionsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const full = path.join(versionsDir, d.name);
          const normDir = process.platform === 'win32' ? path.resolve(full).toLowerCase() : path.resolve(full);
          const dirPrefix = normDir.endsWith(path.sep) ? normDir : `${normDir}${path.sep}`;
          return {
            version: d.name,
            dir: full,
            bytes: syncDirSize(full),
            active: Boolean(normBin && (normBin === normDir || normBin.startsWith(dirPrefix))),
          };
        });
    } catch {
      return [];
    }
  }

  async function getStatus() {
    const resolved = resolveSpid3rBin();
    const available = Boolean(resolved.bin);
    const version = available ? await spid3rVersion() : null;
    const state = readStateSync();
    const platformKey = `${process.platform}-${process.arch}`;
    const latest = state.lastCheck?.latestRelease || null;
    const updateAvailable = Boolean(
      latest?.version && (!available || !version || compareVersions(latest.version, version) > 0)
    );

    return {
      ok: true,
      available,
      bin: resolved.bin,
      source: resolved.source,
      version,
      platform: process.platform,
      arch: process.arch,
      platformKey,
      toolchainDir: getToolchainDir(),
      linkedPath: state.active?.source === 'linked' ? state.active.binPath : null,
      installedVersions: listInstalledVersions(),
      latestRelease: latest,
      updateAvailable,
      offline: Boolean(state.lastCheck?.offline),
      lastCheckedAt: state.lastCheck?.checkedAt || null,
      lastCheckError: state.lastCheck?.error || null,
      officialRepo: OFFICIAL_REPO,
      releasesUrl: RELEASES_URL,
    };
  }

  async function rescan() {
    resetSpid3rBinCache();
    return getStatus();
  }

  async function checkLatest({ indexUrl: explicitUrl } = {}) {
    const state = readStateSync();
    const targetUrl = String(explicitUrl || readIndexUrl()).trim();
    const platformKey = `${process.platform}-${process.arch}`;
    const checkedAt = new Date().toISOString();

    let latestRelease = null;
    let errorReason = null;

    try {
      assertAllowedUrl(targetUrl);
      const res = await fetch(targetUrl, {
        headers: { Accept: 'application/json', 'User-Agent': 'Spid3rIDE-Toolchain' },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const json = await res.json();
        const tc = json?.toolchain;
        const plat = tc?.platforms?.[platformKey];
        if (plat?.archiveUrl) {
          latestRelease = {
            version: plat.version || tc.latest || '1.7.1',
            archiveUrl: plat.archiveUrl,
            sha256: plat.sha256 || '',
            source: 'index',
          };
        }
      } else {
        errorReason = `HTTP ${res.status} ${res.statusText}`;
      }
    } catch (err) {
      errorReason = err?.name === 'TimeoutError' ? 'Toolchain check timed out' : String(err?.message || err);
    }

    // Fallback to official GitHub releases API when custom test index wasn't explicitly specified
    if (!latestRelease && !explicitUrl) {
      try {
        const ghRes = await fetch('https://api.github.com/repos/needyamin/spid3r/releases/latest', {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Spid3rIDE-Toolchain' },
          signal: AbortSignal.timeout(8000),
        });
        if (ghRes.ok) {
          const rel = await ghRes.json();
          const asset = pickGithubAsset(rel.assets || []);
          const tag = String(rel.tag_name || '').replace(/^v/i, '');
          if (asset?.browser_download_url) {
            latestRelease = {
              version: tag || '1.7.1',
              archiveUrl: asset.browser_download_url,
              sha256: '',
              source: 'github-releases',
            };
            errorReason = null;
          }
        }
      } catch (err) {
        errorReason = errorReason || String(err?.message || err);
      }
    }

    state.lastCheck = latestRelease
      ? { checkedAt, offline: false, error: null, latestRelease }
      : {
          checkedAt,
          offline: true,
          error: errorReason || 'No matching release archive found for this OS/arch.',
          latestRelease: state.lastCheck?.latestRelease || null,
        };
    await writeState(state);
    return getStatus();
  }

  async function extractAndActivate({
    stagingDir,
    archiveName,
    extractedDir,
    versionLabel,
    source,
    shaDigest,
    sha256Verified = false,
  }) {
    await extractArchiveSafely({ stagingDir, archiveName, extractedDir, timeoutMs: 180000 });

    // Unwrap single top-level directory if archive wraps files inside one folder
    const topEntries = (await fs.readdir(extractedDir, { withFileTypes: true })).filter((e) => !e.name.startsWith('.'));
    const payloadRoot =
      topEntries.length === 1 && topEntries[0].isDirectory()
        ? path.join(extractedDir, topEntries[0].name)
        : extractedDir;

    const foundBin = await findExecutableRecursive(payloadRoot);
    if (!foundBin) {
      throw new Error(`Archive does not contain "${EXE}".`);
    }
    const relBin = path.relative(payloadRoot, foundBin);

    const cleanVer = String(versionLabel || '1.0.0').replace(/^v/i, '');
    const versionDir = path.join(getToolchainDir(), 'versions', sanitizeVersionDir(cleanVer));
    await fs.mkdir(path.dirname(versionDir), { recursive: true });
    await fs.rm(versionDir, { recursive: true, force: true });

    try {
      await fs.rename(payloadRoot, versionDir);
    } catch {
      await copyDirRecursive(payloadRoot, versionDir);
    }

    const finalBin = path.join(versionDir, relBin);
    if (process.platform !== 'win32') {
      await fs.chmod(finalBin, 0o755);
    }

    const state = readStateSync();
    state.active = {
      version: cleanVer,
      binPath: finalBin,
      dir: versionDir,
      source,
      sha256: shaDigest,
      sha256Verified,
      installedAt: new Date().toISOString(),
    };
    await writeState(state);
    resetSpid3rBinCache();

    return {
      ok: true,
      installed: state.active,
      status: await getStatus(),
    };
  }

  async function downloadArchive(url, destFile, expectedSha256) {
    const parsed = assertAllowedUrl(url);
    const res = await fetch(parsed.toString(), {
      headers: { 'User-Agent': 'Spid3rIDE-Toolchain' },
      signal: AbortSignal.timeout(180000),
    });
    if (!res.ok) {
      throw new Error(`Toolchain download failed: HTTP ${res.status} ${res.statusText}`);
    }
    const hasher = crypto.createHash('sha256');
    const chunks = [];
    let total = 0;

    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_ARCHIVE_BYTES) {
          throw new Error(`Archive exceeds ${MAX_ARCHIVE_BYTES} byte limit.`);
        }
        hasher.update(value);
        chunks.push(Buffer.from(value));
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > MAX_ARCHIVE_BYTES) {
        throw new Error(`Archive exceeds ${MAX_ARCHIVE_BYTES} byte limit.`);
      }
      hasher.update(buf);
      chunks.push(buf);
    }

    const digest = hasher.digest('hex').toLowerCase();
    const expected = String(expectedSha256 || '').trim().toLowerCase();
    if (!expected && process.env.SPID3R_REQUIRE_OTA_SHA256 === '1') {
      throw new Error('Toolchain download requires a non-empty SHA-256 checksum.');
    }
    if (expected && digest !== expected) {
      throw new Error(`SHA-256 checksum mismatch (expected ${expected.slice(0, 12)}..., got ${digest.slice(0, 12)}...)`);
    }
    await fs.writeFile(destFile, Buffer.concat(chunks));
    return { digest, sha256Verified: Boolean(expected) };
  }

  async function installFromUrl({ url, version, sha256, indexUrl } = {}) {
    let targetUrl = String(url || '').trim();
    let targetVersion = version;
    let targetSha = sha256;

    if (!targetUrl) {
      let state = readStateSync();
      if (!state.lastCheck?.latestRelease?.archiveUrl) {
        await checkLatest({ indexUrl });
        state = readStateSync();
      }
      const rel = state.lastCheck?.latestRelease;
      if (!rel?.archiveUrl) {
        throw new Error(
          `No automatic Spid3r release archive found for ${process.platform}-${process.arch}. You can upload an archive or link a local installation.`
        );
      }
      targetUrl = rel.archiveUrl;
      targetVersion = targetVersion || rel.version;
      targetSha = targetSha ?? rel.sha256;
    }

    const ts = `${Date.now()}-${process.pid}`;
    const stagingDir = path.join(getToolchainDir(), 'staging', `dl-${ts}`);
    const extractedDir = path.join(stagingDir, 'extracted');
    await fs.mkdir(extractedDir, { recursive: true });

    const cleanUrl = targetUrl.split('?')[0].toLowerCase();
    const archiveExt = cleanUrl.endsWith('.zip') ? 'zip' : 'tar.gz';
    const archiveName = `toolchain.${archiveExt}`;

    try {
      const { digest: shaDigest, sha256Verified } = await downloadArchive(
        targetUrl,
        path.join(stagingDir, archiveName),
        targetSha
      );
      let urlPath = targetUrl.split('?')[0];
      try {
        urlPath = new URL(targetUrl).pathname;
      } catch {
        /* fallback to raw string */
      }
      const urlBase = path.posix.basename(urlPath);
      const urlVerMatch = urlBase.match(/v?(\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)/i) || urlPath.match(/v?(\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)/i);
      const inferredVersion = String(targetVersion || '').trim() || urlVerMatch?.[1] || `custom-${Date.now()}`;
      return await extractAndActivate({
        stagingDir,
        archiveName,
        extractedDir,
        versionLabel: inferredVersion,
        source: 'ide-managed',
        shaDigest,
        sha256Verified,
      });
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function installUploadedArchive({ filename = 'spid3r.tar.gz', buffer, filePath, sha256, version } = {}) {
    if (!filePath && (!buffer || buffer.length === 0)) {
      throw new Error('Uploaded toolchain archive is empty.');
    }
    if (buffer && buffer.length > MAX_ARCHIVE_BYTES) {
      throw new Error(`Uploaded archive exceeds ${MAX_ARCHIVE_BYTES} byte limit.`);
    }
    const lower = String(filename || '').toLowerCase();
    const ext = lower.endsWith('.zip') ? 'zip' : 'tar.gz';
    const archiveName = `upload.${ext}`;
    const inferredVer =
      String(version || '')
        .trim()
        .replace(/^v/i, '') ||
      lower.match(/(\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)/i)?.[1] ||
      `custom-${Date.now()}`;

    const ts = `${Date.now()}-${process.pid}`;
    const stagingDir = path.join(getToolchainDir(), 'staging', `up-${ts}`);
    const extractedDir = path.join(stagingDir, 'extracted');
    await fs.mkdir(extractedDir, { recursive: true });

    try {
      let shaDigest = sha256 || '';
      const stagedFile = path.join(stagingDir, archiveName);
      if (filePath) {
        const st = await fs.stat(filePath);
        if (st.size === 0) throw new Error('Uploaded toolchain archive is empty.');
        if (st.size > MAX_ARCHIVE_BYTES) throw new Error(`Uploaded archive exceeds ${MAX_ARCHIVE_BYTES} byte limit.`);
        try {
          await fs.rename(filePath, stagedFile);
        } catch {
          await fs.copyFile(filePath, stagedFile);
        }
        if (!shaDigest) {
          shaDigest = crypto.createHash('sha256').update(await fs.readFile(stagedFile)).digest('hex').toLowerCase();
        }
      } else {
        shaDigest = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
        await fs.writeFile(stagedFile, buffer);
      }
      return await extractAndInstallCompat({
        stagingDir,
        archiveName,
        extractedDir,
        versionLabel: inferredVer,
        shaDigest,
        sha256Verified: true,
      });
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function extractAndInstallCompat(opts) {
    return extractAndActivate({ ...opts, source: 'uploaded' });
  }

  async function linkLocalBinary({ targetPath } = {}) {
    const raw = String(targetPath || '').trim();
    if (!raw) throw new Error('Enter the path to the spid3r executable or install folder.');
    const resolved = path.resolve(raw);
    if (!existsSync(resolved)) {
      throw new Error(`Path not found: ${resolved}`);
    }

    let binPath = resolved;
    const st = await fs.stat(resolved);
    if (st.isDirectory()) {
      const direct = path.join(resolved, EXE);
      const inBin = path.join(resolved, 'bin', EXE);
      if (existsSync(direct) && statSync(direct).isFile()) binPath = direct;
      else if (existsSync(inBin) && statSync(inBin).isFile()) binPath = inBin;
      else throw new Error(`No "${EXE}" executable found inside ${resolved}.`);
    } else if (!st.isFile()) {
      throw new Error(`Not a valid executable or directory: ${resolved}`);
    }

    if (process.platform !== 'win32') {
      await fs.chmod(binPath, 0o755).catch(() => {});
    }

    try {
      const { stdout, stderr } = await execFileAsync(binPath, ['--version'], {
        timeout: 5000,
        windowsHide: true,
      });
      if (!String(stdout || stderr || '').trim()) {
        throw new Error('empty --version output');
      }
    } catch (err) {
      throw new Error(`Selected file "${binPath}" is not a working executable (--version check failed: ${err.message}).`);
    }

    const state = readStateSync();
    state.active = {
      version: 'linked',
      binPath,
      dir: path.dirname(binPath),
      source: 'linked',
      linkedAt: new Date().toISOString(),
    };
    await writeState(state);
    resetSpid3rBinCache();

    return {
      ok: true,
      linked: binPath,
      status: await getStatus(),
    };
  }

  async function switchVersion({ version } = {}) {
    const cleanVer = sanitizeVersionDir(version);
    const versionDir = path.join(getToolchainDir(), 'versions', cleanVer);
    if (!existsSync(versionDir)) {
      throw new Error(`Toolchain version "${cleanVer}" is not installed.`);
    }
    const foundBin = await findExecutableRecursive(versionDir);
    if (!foundBin) {
      throw new Error(`No "${EXE}" executable found inside version directory ${versionDir}.`);
    }
    const state = readStateSync();
    state.active = {
      version: cleanVer,
      binPath: foundBin,
      dir: versionDir,
      source: 'ide-managed',
      switchedAt: new Date().toISOString(),
    };
    await writeState(state);
    resetSpid3rBinCache();
    return {
      ok: true,
      status: await getStatus(),
    };
  }

  async function deleteVersion({ version } = {}) {
    const state = readStateSync();
    let freedBytes = 0;

    if (version === 'linked' || (!version && state.active?.source === 'linked')) {
      delete state.active;
      await writeState(state);
      resetSpid3rBinCache();
      return { ok: true, freedBytes: 0, unlinked: true, status: await getStatus() };
    }

    if (!version || version === 'all') {
      const versionsRoot = path.join(getToolchainDir(), 'versions');
      freedBytes = syncDirSize(versionsRoot);
      await fs.rm(versionsRoot, { recursive: true, force: true });
      delete state.active;
      await writeState(state);
      resetSpid3rBinCache();
      return { ok: true, freedBytes, status: await getStatus() };
    }

    const versionDir = path.join(getToolchainDir(), 'versions', sanitizeVersionDir(version));
    freedBytes = syncDirSize(versionDir);
    await fs.rm(versionDir, { recursive: true, force: true });
    if (state.active?.dir && path.resolve(state.active.dir) === path.resolve(versionDir)) {
      delete state.active;
    }
    await writeState(state);
    resetSpid3rBinCache();
    return { ok: true, freedBytes, status: await getStatus() };
  }

  return {
    getToolchainDir,
    getStatus,
    rescan,
    checkLatest,
    installFromUrl,
    installUploadedArchive,
    linkLocalBinary,
    switchVersion,
    deleteVersion,
  };
}
