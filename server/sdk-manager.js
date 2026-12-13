/**
 * Worldwide Offline-First OTA SDK Manager for Spid3r IDE.
 *
 * Manages 3-tier resolution (env override -> user-local OTA -> bundled snapshot),
 * HTTPS + SHA-256 verified archive downloads, atomic state swaps without symlinks,
 * one-click rollback, release channels (stable/beta), and safe per-project upgrades.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getActiveSdkDir } from './storage-manager.js';

const execFileAsync = promisify(execFile);

const VALID_SDK_IDS = new Set(['appstudio', 'spid3r_web']);
const VALID_CHANNELS = new Set(['stable', 'beta']);
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024; // 256 MB safety cap
const DEFAULT_INDEX_URL = 'https://raw.githubusercontent.com/needyamin/ansnew-ide/main/ecosystem-index.json';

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

function parseSemver(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^v/i, '');
  const [corePart, prePart = ''] = cleaned.split('-', 2);
  const nums = corePart.split('.').map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });
  return {
    major: nums[0] || 0,
    minor: nums[1] || 0,
    patch: nums[2] || 0,
    pre: prePart ? prePart.split('.') : [],
  };
}

export function compareVersions(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1; // release > prerelease
  if (pb.pre.length === 0) return -1;
  const maxLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx > ny ? 1 : -1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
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

function validateSdkTree(id, dir) {
  if (!dir || !existsSync(dir)) return false;
  if (id === 'appstudio') {
    return existsSync(path.join(dir, 'studio.mt')) && existsSync(path.join(dir, 'frameworks', 'studio'));
  }
  if (id === 'spid3r_web') {
    return existsSync(path.join(dir, 'server.mt')) && existsSync(path.join(dir, 'routes'));
  }
  return false;
}

function sanitizeVersionDir(version) {
  const clean = String(version || '0.0.0')
    .trim()
    .replace(/^v/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64);
  return clean || '0.0.0';
}

async function copyDirFiltered(src, dst, skipNames = new Set(['.git', 'node_modules', 'build'])) {
  if (!existsSync(src)) return;
  const st = await fs.stat(src);
  if (st.isDirectory()) {
    await fs.mkdir(dst, { recursive: true });
    const entries = await fs.readdir(src);
    for (const entry of entries) {
      if (skipNames.has(entry)) continue;
      await copyDirFiltered(path.join(src, entry), path.join(dst, entry), skipNames);
    }
  } else {
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
}

async function verifyTreeNoTraversalOrLinks(rootDir) {
  const realRoot = await fs.realpath(rootDir);
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const lstat = await fs.lstat(full);
      if (lstat.isSymbolicLink()) {
        throw new Error(`Refusing archive containing symbolic link: ${entry.name}`);
      }
      const resolved = await fs.realpath(full);
      const rel = path.relative(realRoot, resolved);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Archive entry escapes target directory: ${entry.name}`);
      }
      if (lstat.isDirectory()) {
        await walk(full);
      }
    }
  }
  await walk(rootDir);
}

export function createSdkManager({ projectRoot, ideVersion: explicitIdeVersion, sdkHome: explicitSdkHome } = {}) {
  const getSdkHome = () => (explicitSdkHome ? path.resolve(explicitSdkHome) : getActiveSdkDir(projectRoot));
  const getStatePath = () => path.join(getSdkHome(), 'state.json');
  const manifestPath = path.join(projectRoot, 'vendor', 'ecosystem', 'manifest.json');

  function readManifest() {
    try {
      const raw = readFileSync(manifestPath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return {
        schemaVersion: 1,
        ideVersion: '0.1.0',
        indexUrl: DEFAULT_INDEX_URL,
        sdks: {
          appstudio: { name: 'AppStudio', version: '1.5.0', commit: '', entry: 'studio.mt', bundledPath: 'vendor/ecosystem/appstudio' },
          spid3r_web: { name: 'Spid3rWeb', version: '2.0.0', commit: '', entry: 'server.mt', bundledPath: 'vendor/ecosystem/spid3r_web' },
        },
      };
    }
  }

  function getIdeVersion() {
    if (explicitIdeVersion) return explicitIdeVersion;
    return readManifest().ideVersion || '0.1.0';
  }

  function defaultState() {
    return {
      schemaVersion: 1,
      channel: 'stable',
      lastCheck: null,
      sdks: {
        appstudio: { active: null, previous: null },
        spid3r_web: { active: null, previous: null },
      },
    };
  }

  function readStateSync() {
    try {
      const raw = readFileSync(getStatePath(), 'utf8');
      const parsed = JSON.parse(raw);
      return {
        ...defaultState(),
        ...parsed,
        channel: VALID_CHANNELS.has(parsed?.channel) ? parsed.channel : 'stable',
        sdks: {
          appstudio: { active: null, previous: null, ...(parsed?.sdks?.appstudio || {}) },
          spid3r_web: { active: null, previous: null, ...(parsed?.sdks?.spid3r_web || {}) },
        },
      };
    } catch {
      return defaultState();
    }
  }

  async function writeState(nextState) {
    const curHome = getSdkHome();
    const stateFile = path.join(curHome, 'state.json');
    await fs.mkdir(curHome, { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, stateFile);
  }

  function resolveSdk(id) {
    if (!VALID_SDK_IDS.has(id)) {
      throw new Error(`Unknown SDK id: ${id}`);
    }
    const manifest = readManifest();
    const meta = manifest.sdks?.[id] || {};
    const bundledPath = path.resolve(projectRoot, meta.bundledPath || path.join('vendor', 'ecosystem', id));
    const bundledVersion = meta.version || '1.0.0';
    const bundledCommit = meta.commit || '';

    // Tier 1: Explicit environment override (local dev repos)
    const envVar = id === 'appstudio' ? 'APPSTUDIO_SDK_PATH' : 'SPID3RWEB_SDK_PATH';
    const envOverride = process.env[envVar];
    if (envOverride && validateSdkTree(id, envOverride)) {
      return {
        id,
        name: meta.name || id,
        path: path.resolve(envOverride),
        source: 'env',
        version: 'local',
        commit: '',
        bundledVersion,
        hasPrevious: false,
      };
    }

    // Tier 2: User-local OTA / uploaded / linked installation tracked in state.json
    const state = readStateSync();
    const slot = state.sdks?.[id] || { active: null, previous: null };
    if (slot.active?.path && validateSdkTree(id, slot.active.path)) {
      const activeSource = ['linked', 'uploaded', 'ota'].includes(slot.active.source) ? slot.active.source : 'ota';
      return {
        id,
        name: meta.name || id,
        path: path.resolve(slot.active.path),
        source: activeSource,
        version: slot.active.version || bundledVersion,
        commit: slot.active.commit || '',
        sha256: slot.active.sha256 || '',
        installedAt: slot.active.installedAt || slot.active.linkedAt || null,
        bundledVersion,
        hasPrevious: Boolean(slot.previous?.path && validateSdkTree(id, slot.previous.path)),
        previousVersion: slot.previous?.version || bundledVersion,
      };
    }

    // Tier 3: Bundled offline-first snapshot inside IDE
    return {
      id,
      name: meta.name || id,
      path: bundledPath,
      source: 'bundled',
      version: bundledVersion,
      commit: bundledCommit,
      bundledVersion,
      hasPrevious: false,
    };
  }

  function listInstalledVersions(id) {
    if (!VALID_SDK_IDS.has(id)) return [];
    const versionsRoot = path.join(getSdkHome(), id, 'versions');
    const resolved = resolveSdk(id);
    if (!existsSync(versionsRoot)) return [];
    let dirs = [];
    try {
      dirs = readdirSync(versionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return [];
    }
    return dirs
      .map((d) => {
        const full = path.join(versionsRoot, d.name);
        return {
          version: d.name,
          path: full,
          valid: validateSdkTree(id, full),
          bytes: syncDirSize(full),
          active: resolved.source !== 'bundled' && path.resolve(resolved.path) === path.resolve(full),
        };
      })
      .filter((v) => v.valid);
  }

  function getSdkState() {
    const manifest = readManifest();
    const state = readStateSync();
    const channel = state.channel;
    const ideVersion = getIdeVersion();
    const lastSdks = state.lastCheck?.sdks || {};

    const sdks = {};
    for (const id of ['appstudio', 'spid3r_web']) {
      const resolved = resolveSdk(id);
      const cachedRelease = lastSdks[id]?.[channel] || lastSdks[id]?.stable || null;
      const compatible = cachedRelease?.minIdeVersion
        ? compareVersions(ideVersion, cachedRelease.minIdeVersion) >= 0
        : true;
      const updateAvailable = Boolean(
        cachedRelease?.version &&
          resolved.source !== 'env' &&
          resolved.source !== 'linked' &&
          compatible &&
          compareVersions(cachedRelease.version, resolved.version) > 0
      );
      const installedVersions = listInstalledVersions(id);
      sdks[id] = {
        ...resolved,
        available: validateSdkTree(id, resolved.path),
        bytes: installedVersions.reduce((acc, v) => acc + v.bytes, 0),
        installedVersions,
        latestVersion: cachedRelease?.version || null,
        latestReleaseNotes: cachedRelease?.releaseNotes || null,
        latestSha256: cachedRelease?.sha256 || '',
        compatible,
        updateAvailable,
      };
    }

    return {
      ok: true,
      ideVersion,
      sdkHome: getSdkHome(),
      channel,
      indexUrl: process.env.SPID3R_ECOSYSTEM_INDEX_URL || manifest.indexUrl || DEFAULT_INDEX_URL,
      offline: Boolean(state.lastCheck?.offline),
      lastCheckedAt: state.lastCheck?.checkedAt || null,
      lastCheckError: state.lastCheck?.error || null,
      sdks,
    };
  }

  async function setChannel(channel) {
    if (!VALID_CHANNELS.has(channel)) {
      throw new Error(`Invalid release channel "${channel}". Expected "stable" or "beta".`);
    }
    const state = readStateSync();
    state.channel = channel;
    await writeState(state);
    return getSdkState();
  }

  async function checkForUpdates({ indexUrl: explicitUrl } = {}) {
    const manifest = readManifest();
    const state = readStateSync();
    const targetUrl = String(
      explicitUrl || process.env.SPID3R_ECOSYSTEM_INDEX_URL || manifest.indexUrl || DEFAULT_INDEX_URL
    ).trim();
    const checkedAt = new Date().toISOString();

    let fetched = null;
    let errorReason = null;
    try {
      assertAllowedUrl(targetUrl);
      const res = await fetch(targetUrl, {
        headers: { Accept: 'application/json', 'User-Agent': `Spid3rIDE/${getIdeVersion()}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        errorReason = `HTTP ${res.status} ${res.statusText}`;
      } else {
        const json = await res.json();
        if (!json || typeof json !== 'object' || !json.sdks) {
          errorReason = 'Malformed ecosystem index payload';
        } else {
          fetched = json;
        }
      }
    } catch (err) {
      errorReason = err?.name === 'TimeoutError' ? 'Update check timed out' : String(err?.message || err);
    }

    if (fetched) {
      state.lastCheck = {
        checkedAt,
        offline: false,
        indexUrl: targetUrl,
        error: null,
        sdks: fetched.sdks,
      };
    } else {
      state.lastCheck = {
        checkedAt,
        offline: true,
        indexUrl: targetUrl,
        error: errorReason,
        sdks: state.lastCheck?.sdks || null,
      };
    }
    await writeState(state);
    return getSdkState();
  }

  async function downloadArchive(url, destFile, expectedSha256) {
    const parsed = assertAllowedUrl(url);
    const res = await fetch(parsed.toString(), {
      headers: { 'User-Agent': `Spid3rIDE/${getIdeVersion()}` },
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) {
      throw new Error(`Archive download failed: HTTP ${res.status} ${res.statusText}`);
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
          throw new Error(`Archive exceeds maximum allowed size (${MAX_ARCHIVE_BYTES} bytes).`);
        }
        hasher.update(value);
        chunks.push(Buffer.from(value));
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > MAX_ARCHIVE_BYTES) {
        throw new Error(`Archive exceeds maximum allowed size (${MAX_ARCHIVE_BYTES} bytes).`);
      }
      hasher.update(buf);
      chunks.push(buf);
    }

    const digest = hasher.digest('hex').toLowerCase();
    const expected = String(expectedSha256 || '').trim().toLowerCase();
    if (expected && digest !== expected) {
      throw new Error(`SHA-256 checksum mismatch (expected ${expected.slice(0, 12)}..., got ${digest.slice(0, 12)}...)`);
    }

    await fs.writeFile(destFile, Buffer.concat(chunks));
    return digest;
  }

  async function unwrapSingleRootDir(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const visible = entries.filter((e) => !e.name.startsWith('.'));
    if (visible.length === 1 && visible[0].isDirectory()) {
      const candidate = path.join(dir, visible[0].name);
      return candidate;
    }
    return dir;
  }

  async function extractAndInstallArchive({
    id,
    stagingDir,
    archiveName,
    extractedDir,
    versionLabel,
    source = 'ota',
    commit = '',
    shaDigest = '',
    channel = 'stable',
    releaseNotes = '',
  }) {
    // Run tar with cwd + relative paths to avoid Windows drive-letter colon misparsing in tar.
    await execFileAsync('tar', ['-xf', archiveName, '-C', 'extracted'], {
      cwd: stagingDir,
      windowsHide: true,
      timeout: 120000,
    });

    await verifyTreeNoTraversalOrLinks(extractedDir);

    let payloadRoot = extractedDir;
    if (!validateSdkTree(id, payloadRoot)) {
      payloadRoot = await unwrapSingleRootDir(extractedDir);
    }
    if (!validateSdkTree(id, payloadRoot)) {
      throw new Error(`Archive for ${id} failed structure validation (missing entry files).`);
    }

    const cleanVer = String(versionLabel || '0.0.1').replace(/^v/i, '');
    const versionDir = path.join(getSdkHome(), id, 'versions', sanitizeVersionDir(cleanVer));
    await fs.mkdir(path.dirname(versionDir), { recursive: true });
    await fs.rm(versionDir, { recursive: true, force: true });

    try {
      await fs.rename(payloadRoot, versionDir);
    } catch {
      await copyDirFiltered(payloadRoot, versionDir, new Set(['.git', 'node_modules', 'build']));
    }

    const freshState = readStateSync();
    const prevSlot = freshState.sdks[id] || { active: null, previous: null };
    const previous =
      prevSlot.active && path.resolve(prevSlot.active.path) !== path.resolve(versionDir)
        ? prevSlot.active
        : prevSlot.previous && path.resolve(prevSlot.previous.path) !== path.resolve(versionDir)
          ? prevSlot.previous
          : null;

    freshState.sdks[id] = {
      active: {
        version: cleanVer,
        commit,
        path: versionDir,
        source,
        sha256: shaDigest,
        installedAt: new Date().toISOString(),
        channel,
        releaseNotes,
      },
      previous,
    };
    await writeState(freshState);

    return {
      ok: true,
      id,
      installed: freshState.sdks[id].active,
      state: getSdkState(),
    };
  }

  async function installUpdate({ id, channel: explicitChannel, archiveUrl: explicitArchiveUrl, sha256: explicitSha256, version: explicitVersion, indexUrl } = {}) {
    if (!VALID_SDK_IDS.has(id)) {
      throw new Error(`Unknown SDK id: ${id}`);
    }
    let state = readStateSync();
    const channel = VALID_CHANNELS.has(explicitChannel) ? explicitChannel : state.channel;

    let releaseInfo = null;
    if (explicitArchiveUrl) {
      releaseInfo = {
        version: explicitVersion || '0.0.1',
        commit: '',
        archiveUrl: explicitArchiveUrl,
        sha256: explicitSha256 || '',
        minIdeVersion: '0.1.0',
        releaseNotes: 'Direct SDK package installation',
      };
    } else {
      let cached = state.lastCheck?.sdks?.[id]?.[channel] || state.lastCheck?.sdks?.[id]?.stable;
      if (!cached) {
        await checkForUpdates({ indexUrl });
        state = readStateSync();
        cached = state.lastCheck?.sdks?.[id]?.[channel] || state.lastCheck?.sdks?.[id]?.stable;
      }
      if (!cached?.archiveUrl) {
        throw new Error(`No downloadable ${channel} release found for ${id}. Check network connectivity.`);
      }
      releaseInfo = cached;
    }

    if (releaseInfo.minIdeVersion && compareVersions(getIdeVersion(), releaseInfo.minIdeVersion) < 0) {
      throw new Error(
        `${id} ${releaseInfo.version} requires Spid3r IDE >= ${releaseInfo.minIdeVersion} (current ${getIdeVersion()}).`
      );
    }

    const ts = `${Date.now()}-${process.pid}`;
    const stagingDir = path.join(getSdkHome(), 'staging', `${id}-${ts}`);
    const extractedDir = path.join(stagingDir, 'extracted');
    await fs.mkdir(extractedDir, { recursive: true });

    const archiveLower = String(releaseInfo.archiveUrl).split('?')[0].toLowerCase();
    const archiveExt = archiveLower.endsWith('.zip') ? 'zip' : 'tar.gz';
    const archiveName = `archive.${archiveExt}`;
    const archivePath = path.join(stagingDir, archiveName);

    try {
      const shaDigest = await downloadArchive(releaseInfo.archiveUrl, archivePath, releaseInfo.sha256);
      return await extractAndInstallArchive({
        id,
        stagingDir,
        archiveName,
        extractedDir,
        versionLabel: releaseInfo.version || '0.0.1',
        source: 'ota',
        commit: releaseInfo.commit || '',
        shaDigest,
        channel,
        releaseNotes: releaseInfo.releaseNotes || '',
      });
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function installUploadedArchive({ id, filename = 'sdk.tar.gz', buffer, version } = {}) {
    if (!VALID_SDK_IDS.has(id)) {
      throw new Error(`Unknown SDK id: ${id}`);
    }
    if (!buffer || buffer.length === 0) {
      throw new Error('Uploaded archive is empty.');
    }
    if (buffer.length > MAX_ARCHIVE_BYTES) {
      throw new Error(`Uploaded archive exceeds limit (${MAX_ARCHIVE_BYTES} bytes).`);
    }

    const cleanName = String(filename || 'sdk.tar.gz').toLowerCase();
    const archiveExt = cleanName.endsWith('.zip') ? 'zip' : 'tar.gz';
    const archiveName = `upload.${archiveExt}`;

    const inferredVer =
      String(version || '')
        .trim()
        .replace(/^v/i, '') ||
      cleanName.match(/(\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)/i)?.[1] ||
      `custom-${Date.now()}`;

    const ts = `${Date.now()}-${process.pid}`;
    const stagingDir = path.join(getSdkHome(), 'staging', `${id}-up-${ts}`);
    const extractedDir = path.join(stagingDir, 'extracted');
    await fs.mkdir(extractedDir, { recursive: true });

    try {
      const shaDigest = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
      await fs.writeFile(path.join(stagingDir, archiveName), buffer);
      return await extractAndInstallArchive({
        id,
        stagingDir,
        archiveName,
        extractedDir,
        versionLabel: inferredVer,
        source: 'uploaded',
        commit: '',
        shaDigest,
        channel: 'custom',
        releaseNotes: `Uploaded via IDE (${path.basename(filename)})`,
      });
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function linkSdk({ id, target, version } = {}) {
    if (!VALID_SDK_IDS.has(id)) {
      throw new Error(`Unknown SDK id: ${id}`);
    }
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget) {
      throw new Error('Provide a local SDK folder path or HTTPS archive URL.');
    }
    if (/^https?:\/\//i.test(cleanTarget)) {
      return installUpdate({
        id,
        archiveUrl: cleanTarget,
        version: String(version || '').trim() || `linked-${Date.now()}`,
      });
    }

    const absPath = path.resolve(cleanTarget);
    if (!existsSync(absPath)) {
      throw new Error(`Local SDK folder not found: ${absPath}`);
    }
    if (!validateSdkTree(id, absPath)) {
      throw new Error(
        `Folder is not a valid ${id} SDK (${id === 'appstudio' ? 'missing studio.mt or frameworks/studio' : 'missing server.mt or routes'}).`
      );
    }

    const state = readStateSync();
    const prevSlot = state.sdks[id] || { active: null, previous: null };
    const previous =
      prevSlot.active && path.resolve(prevSlot.active.path) !== absPath ? prevSlot.active : prevSlot.previous || null;

    const verLabel = String(version || '').trim().replace(/^v/i, '') || 'linked';
    state.sdks[id] = {
      active: {
        version: verLabel,
        commit: '',
        path: absPath,
        source: 'linked',
        linkedAt: new Date().toISOString(),
        releaseNotes: `Linked local directory (${absPath})`,
      },
      previous,
    };
    await writeState(state);

    return {
      ok: true,
      id,
      linked: absPath,
      state: getSdkState(),
    };
  }

  async function switchSdkVersion({ id, version } = {}) {
    if (!VALID_SDK_IDS.has(id)) {
      throw new Error(`Unknown SDK id: ${id}`);
    }
    const state = readStateSync();
    const prevSlot = state.sdks[id] || { active: null, previous: null };

    if (!version || version === 'bundled') {
      state.sdks[id] = { active: null, previous: prevSlot.active || null };
      await writeState(state);
      return { ok: true, id, state: getSdkState() };
    }

    const cleanVer = sanitizeVersionDir(version);
    const versionDir = path.join(getSdkHome(), id, 'versions', cleanVer);
    if (!validateSdkTree(id, versionDir)) {
      throw new Error(`Installed ${id} version "${version}" was not found or is incomplete.`);
    }

    state.sdks[id] = {
      active: {
        version: String(version).replace(/^v/i, ''),
        path: versionDir,
        source: 'ota',
        switchedAt: new Date().toISOString(),
      },
      previous: prevSlot.active && path.resolve(prevSlot.active.path) !== path.resolve(versionDir) ? prevSlot.active : null,
    };
    await writeState(state);
    return { ok: true, id, state: getSdkState() };
  }

  async function deleteSdk({ id, version } = {}) {
    if (!VALID_SDK_IDS.has(id)) {
      throw new Error(`Unknown SDK id: ${id}`);
    }
    const state = readStateSync();
    const slot = state.sdks[id] || { active: null, previous: null };
    let freedBytes = 0;

    if (version === 'linked' || (!version && slot.active?.source === 'linked')) {
      const nextActive =
        slot.previous?.path && validateSdkTree(id, slot.previous.path) ? slot.previous : null;
      state.sdks[id] = { active: nextActive, previous: null };
      await writeState(state);
      return { ok: true, id, freedBytes: 0, unlinked: true, state: getSdkState() };
    }

    if (version === 'all' || !version) {
      const versionsRoot = path.join(getSdkHome(), id, 'versions');
      freedBytes = syncDirSize(versionsRoot);
      await fs.rm(versionsRoot, { recursive: true, force: true });
      state.sdks[id] = { active: null, previous: null };
      await writeState(state);
      return { ok: true, id, freedBytes, state: getSdkState() };
    }

    const cleanVer = sanitizeVersionDir(version);
    const versionDir = path.join(getSdkHome(), id, 'versions', cleanVer);
    freedBytes = syncDirSize(versionDir);
    await fs.rm(versionDir, { recursive: true, force: true });

    const activeRemoved = slot.active?.path && path.resolve(slot.active.path) === path.resolve(versionDir);
    const prevRemoved = slot.previous?.path && path.resolve(slot.previous.path) === path.resolve(versionDir);
    let nextActive = slot.active;
    let nextPrevious = prevRemoved ? null : slot.previous;
    if (activeRemoved) {
      nextActive = nextPrevious?.path && validateSdkTree(id, nextPrevious.path) ? nextPrevious : null;
      nextPrevious = null;
    }
    state.sdks[id] = { active: nextActive, previous: nextPrevious };
    await writeState(state);

    return { ok: true, id, freedBytes, state: getSdkState() };
  }

  async function rollbackSdk({ id }) {
    if (!VALID_SDK_IDS.has(id)) {
      throw new Error(`Unknown SDK id: ${id}`);
    }
    const state = readStateSync();
    const slot = state.sdks[id] || { active: null, previous: null };
    if (slot.previous?.path && validateSdkTree(id, slot.previous.path)) {
      state.sdks[id] = {
        active: slot.previous,
        previous: null,
      };
    } else {
      state.sdks[id] = {
        active: null,
        previous: null,
      };
    }
    await writeState(state);
    return {
      ok: true,
      id,
      state: getSdkState(),
    };
  }

  async function upgradeProjectSdk({ projectDir, meta }) {
    if (!projectDir || !existsSync(projectDir)) {
      throw new Error('Active project directory does not exist.');
    }
    if (!meta?.hasAppStudio && !meta?.hasSpid3rWeb) {
      throw new Error('Active workspace is not an AppStudio or Spid3rWeb project.');
    }

    const appSdk = resolveSdk('appstudio');
    const webSdk = resolveSdk('spid3r_web');
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const upgraded = [];
    const backupDirs = [];

    if (meta.hasAppStudio) {
      const appAbs = meta.appDir ? path.resolve(projectDir, meta.appDir) : projectDir;
      const backupDir = path.join(appAbs, '.sdk-backup', ts);
      const studioDest = path.join(appAbs, 'vendor', 'studio');
      if (existsSync(studioDest)) {
        await copyDirFiltered(studioDest, path.join(backupDir, 'vendor-studio'));
      }
      const hostDest = path.join(appAbs, 'targets', 'host.html');
      if (existsSync(hostDest)) {
        await fs.mkdir(path.join(backupDir, 'targets'), { recursive: true });
        await fs.copyFile(hostDest, path.join(backupDir, 'targets', 'host.html'));
      }

      await fs.rm(studioDest, { recursive: true, force: true });
      await copyDirFiltered(path.join(appSdk.path, 'frameworks', 'studio'), studioDest);
      await fs.mkdir(path.join(appAbs, 'targets'), { recursive: true });
      await fs.copyFile(path.join(appSdk.path, 'frameworks', 'targets', 'host.html'), hostDest);

      upgraded.push({ sdk: 'appstudio', version: appSdk.version, dir: appAbs });
      backupDirs.push(backupDir);
    }

    if (meta.hasSpid3rWeb) {
      const webAbs = meta.webDir ? path.resolve(projectDir, meta.webDir) : projectDir;
      const backupDir = path.join(webAbs, '.sdk-backup', ts);
      const fwDest = path.join(webAbs, 'framework');
      if (existsSync(fwDest)) {
        await copyDirFiltered(fwDest, path.join(backupDir, 'framework'));
      }
      for (const relFile of ['magic', 'server.mt']) {
        const srcF = path.join(webAbs, relFile);
        if (existsSync(srcF)) {
          await fs.mkdir(backupDir, { recursive: true });
          await fs.copyFile(srcF, path.join(backupDir, relFile));
        }
      }

      await fs.rm(fwDest, { recursive: true, force: true });
      await copyDirFiltered(path.join(webSdk.path, 'framework'), fwDest);
      for (const relFile of ['magic', 'server.mt']) {
        const sdkF = path.join(webSdk.path, relFile);
        if (existsSync(sdkF)) {
          await fs.copyFile(sdkF, path.join(webAbs, relFile));
        }
      }

      upgraded.push({ sdk: 'spid3r_web', version: webSdk.version, dir: webAbs });
      backupDirs.push(backupDir);
    }

    const ecoFile = path.join(projectDir, 'ecosystem.json');
    let ecoJson = {};
    try {
      ecoJson = JSON.parse(await fs.readFile(ecoFile, 'utf8'));
    } catch {
      ecoJson = { mode: meta.mode, name: meta.name };
    }
    ecoJson.sdkVersions = {
      ...(ecoJson.sdkVersions || {}),
      ...(meta.hasAppStudio ? { appstudio: appSdk.version } : {}),
      ...(meta.hasSpid3rWeb ? { spid3r_web: webSdk.version } : {}),
    };
    ecoJson.lastSdkUpgradeAt = new Date().toISOString();
    await fs.writeFile(ecoFile, JSON.stringify(ecoJson, null, 2) + '\n', 'utf8');

    return {
      ok: true,
      upgraded,
      backupDirs,
      sdkVersions: ecoJson.sdkVersions,
    };
  }

  return {
    getSdkHome,
    readManifest,
    resolveSdk,
    listInstalledVersions,
    getSdkState,
    setChannel,
    checkForUpdates,
    installUpdate,
    installUploadedArchive,
    linkSdk,
    switchSdkVersion,
    deleteSdk,
    rollbackSdk,
    upgradeProjectSdk,
  };
}
