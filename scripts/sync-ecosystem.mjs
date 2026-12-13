#!/usr/bin/env node
/**
 * Syncs bundled Ecosystem SDKs (`appstudio` and `spid3r_web`) into `vendor/ecosystem/`
 * from either sibling local checkouts (`--source=local`) or GitHub (`--source=github`),
 * then updates `vendor/ecosystem/manifest.json` and `ecosystem-index.json`.
 *
 * Usage:
 *   node scripts/sync-ecosystem.mjs --source=github
 *   node scripts/sync-ecosystem.mjs --source=local --appstudio-version=1.5.0 --web-version=2.0.0
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'vendor', 'ecosystem', 'manifest.json');
const INDEX_PATH = path.join(ROOT, 'ecosystem-index.json');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'build', 'storage', 'dist', '.sdk-backup']);

function parseArgs(argv) {
  const opts = { source: 'auto' };
  for (const arg of argv) {
    if (arg.startsWith('--source=')) opts.source = arg.slice('--source='.length);
    else if (arg.startsWith('--appstudio-version=')) opts.appStudioVersion = arg.slice('--appstudio-version='.length);
    else if (arg.startsWith('--web-version=')) opts.webVersion = arg.slice('--web-version='.length);
    else if (arg.startsWith('--appstudio-ref=')) opts.appStudioRef = arg.slice('--appstudio-ref='.length);
    else if (arg.startsWith('--web-ref=')) opts.webRef = arg.slice('--web-ref='.length);
  }
  return opts;
}

async function copyDirFiltered(src, dst) {
  const st = await fs.stat(src);
  if (st.isDirectory()) {
    await fs.mkdir(dst, { recursive: true });
    for (const entry of await fs.readdir(src)) {
      if (SKIP_DIRS.has(entry)) continue;
      await copyDirFiltered(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
}

async function gitInfo(repoDir) {
  const { stdout: commit } = await execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { windowsHide: true });
  let tag = '';
  try {
    const res = await execFileAsync('git', ['-C', repoDir, 'describe', '--tags', '--abbrev=0'], { windowsHide: true });
    tag = res.stdout.trim().replace(/^v/i, '');
  } catch {
    /* no tag */
  }
  return { commit: commit.trim(), tag };
}

async function fetchLatestGithubRelease(repo) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'spid3r-ide-sync',
    ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
  };

  const relRes = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  if (relRes.ok) {
    const rel = await relRes.json();
    const tag = String(rel.tag_name || '').trim();
    if (tag) {
      return {
        version: tag.replace(/^v/i, ''),
        ref: tag,
        archiveUrl: `https://github.com/${repo}/archive/refs/tags/${tag}.tar.gz`,
        releaseNotes: rel.body || rel.name || `Release ${tag}`,
      };
    }
  }

  const branchRes = await fetch(`https://api.github.com/repos/${repo}/commits/HEAD`, {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  if (!branchRes.ok) {
    throw new Error(`Failed to query GitHub for ${repo}: HTTP ${branchRes.status}`);
  }
  const commitObj = await branchRes.json();
  const sha = String(commitObj.sha || '');
  return {
    version: null,
    ref: sha,
    commit: sha,
    archiveUrl: `https://github.com/${repo}/archive/${sha}.tar.gz`,
    releaseNotes: commitObj.commit?.message?.split('\n')[0] || `Commit ${sha.slice(0, 7)}`,
  };
}

async function downloadAndExtractGithub(archiveUrl, destDir) {
  const tmpDir = path.join(ROOT, '.sync-tmp-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8));
  const extractDir = path.join(tmpDir, 'extracted');
  await fs.mkdir(extractDir, { recursive: true });
  const archiveName = 'pkg.tar.gz';
  const archivePath = path.join(tmpDir, archiveName);

  try {
    const res = await fetch(archiveUrl, {
      headers: { 'User-Agent': 'spid3r-ide-sync' },
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${archiveUrl}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    await fs.writeFile(archivePath, buf);
    await execFileAsync('tar', ['-xf', archiveName, '-C', 'extracted'], { cwd: tmpDir, windowsHide: true });

    const children = (await fs.readdir(extractDir, { withFileTypes: true })).filter((d) => !d.name.startsWith('.'));
    const sourceRoot = children.length === 1 && children[0].isDirectory() ? path.join(extractDir, children[0].name) : extractDir;

    await fs.rm(destDir, { recursive: true, force: true });
    await copyDirFiltered(sourceRoot, destDir);
    return { sha256 };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8'));
  const index = JSON.parse(await fs.readFile(INDEX_PATH, 'utf8'));

  const localSiblings = {
    appstudio: path.resolve(ROOT, '..', '..', 'Spid3r Ecosystem', 'AppStudio'),
    spid3r_web: path.resolve(ROOT, '..', '..', 'Spid3r Ecosystem', 'spid3r_web'),
  };

  const mode =
    opts.source === 'auto'
      ? existsSync(localSiblings.appstudio) && existsSync(localSiblings.spid3r_web)
        ? 'local'
        : 'github'
      : opts.source;

  console.log(`[ecosystem:sync] mode=${mode}`);

  for (const id of ['appstudio', 'spid3r_web']) {
    const entry = manifest.sdks[id];
    const destDir = path.resolve(ROOT, entry.bundledPath);
    const explicitVer = id === 'appstudio' ? opts.appStudioVersion : opts.webVersion;
    const explicitRef = id === 'appstudio' ? opts.appStudioRef : opts.webRef;

    if (mode === 'local') {
      const srcDir = localSiblings[id];
      if (!existsSync(srcDir)) throw new Error(`Local repo not found: ${srcDir}`);
      const info = await gitInfo(srcDir);
      await fs.rm(destDir, { recursive: true, force: true });
      await copyDirFiltered(srcDir, destDir);
      entry.commit = info.commit;
      entry.version = explicitVer || info.tag || entry.version;
      const idxChannel = index.sdks[id].stable;
      idxChannel.version = entry.version;
      idxChannel.commit = entry.commit;
      idxChannel.publishedAt = new Date().toISOString();
      idxChannel.archiveUrl = `https://github.com/${entry.repo}/archive/${entry.commit}.tar.gz`;
      idxChannel.sha256 = '';
      console.log(`[ecosystem:sync] ${id} synced locally -> v${entry.version} (${entry.commit.slice(0, 8)})`);
    } else {
      const gh = explicitRef
        ? {
            version: explicitVer || explicitRef.replace(/^v/i, ''),
            ref: explicitRef,
            commit: explicitRef,
            archiveUrl: `https://github.com/${entry.repo}/archive/${explicitRef}.tar.gz`,
            releaseNotes: `Synced ${entry.name} (${explicitRef})`,
          }
        : await fetchLatestGithubRelease(entry.repo);

      const { sha256 } = await downloadAndExtractGithub(gh.archiveUrl, destDir);
      entry.version = explicitVer || gh.version || entry.version;
      entry.commit = gh.commit || gh.ref || entry.commit;
      const idxChannel = index.sdks[id].stable;
      idxChannel.version = entry.version;
      idxChannel.commit = entry.commit;
      idxChannel.publishedAt = new Date().toISOString();
      idxChannel.archiveUrl = gh.archiveUrl;
      idxChannel.sha256 = sha256;
      idxChannel.releaseNotes = gh.releaseNotes;
      console.log(`[ecosystem:sync] ${id} synced from GitHub -> v${entry.version} (sha256=${sha256.slice(0, 12)})`);
    }
  }

  index.updatedAt = new Date().toISOString();
  await fs.writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await fs.writeFile(INDEX_PATH, JSON.stringify(index, null, 2) + '\n', 'utf8');
  console.log('[ecosystem:sync] updated manifest.json and ecosystem-index.json');
}

main().catch((err) => {
  console.error('[ecosystem:sync] FAILED:', err.message);
  process.exit(1);
});
