#!/usr/bin/env node
/**
 * Integration tests for server/toolchain-manager.js & server/spid3r-bin.js:
 *   1. Missing toolchain status (`available: false`, `source: 'not-found'`) in clean env
 *   2. checkLatest() against mock index + graceful offline fallback
 *   3. SHA-256 mismatch rejection
 *   4. installFromUrl() download, SHA-256 verification, extract, Tier-2 IDE-managed resolution
 *   5. installUploadedArchive() archive upload -> `source: 'uploaded'`
 *   6. linkLocalBinary() folder & binary linking -> `source: 'linked'`, plus deleteVersion() cleanup
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createToolchainManager } from '../server/toolchain-manager.js';
import { resolveSpid3rBin, resetSpid3rBinCache } from '../server/spid3r-bin.js';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const EXE = process.platform === 'win32' ? 'spid3r.exe' : 'spid3r';
const PLATFORM_KEY = `${process.platform}-${process.arch}`;

async function main() {
  let passed = 0;
  const ok = (name) => {
    passed += 1;
    console.log(`  PASS  ${name}`);
  };

  const savedToolchainEnv = process.env.SPID3R_TOOLCHAIN_DIR;
  const savedBinEnv = process.env.SPID3R_BIN;
  delete process.env.SPID3R_BIN;

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spid3r-tc-test-'));
  const tcHome = path.join(tmpRoot, 'toolchain');
  const cdnDir = path.join(tmpRoot, 'cdn');
  await fs.mkdir(tcHome, { recursive: true });
  await fs.mkdir(cdnDir, { recursive: true });
  process.env.SPID3R_TOOLCHAIN_DIR = tcHome;
  resetSpid3rBinCache();

  let server;
  try {
    // 1. Subprocess check with empty PATH & empty LOCALAPPDATA confirms clean `not-found`
    const probeCode = `
      import { resolveSpid3rBin, resetSpid3rBinCache } from ${JSON.stringify(new URL('../server/spid3r-bin.js', import.meta.url).href)};
      resetSpid3rBinCache();
      const r = resolveSpid3rBin();
      console.log(JSON.stringify(r));
    `;
    const { stdout: missingOut } = await execFileAsync(process.execPath, ['--input-type=module', '-e', probeCode], {
      cwd: ROOT,
      windowsHide: true,
      env: {
        SPID3R_TOOLCHAIN_DIR: tcHome,
        PATH: '',
        LOCALAPPDATA: path.join(tmpRoot, 'empty-local'),
        ProgramFiles: path.join(tmpRoot, 'empty-pf'),
        'ProgramFiles(x86)': path.join(tmpRoot, 'empty-pf86'),
        HOME: path.join(tmpRoot, 'empty-home'),
        USERPROFILE: path.join(tmpRoot, 'empty-home'),
      },
    });
    const missingResolved = JSON.parse(missingOut.trim());
    assert.equal(missingResolved.bin, null);
    assert.equal(missingResolved.source, 'not-found');
    ok('clean missing toolchain detection (source: not-found)');

    // Create a genuine native stub archive wrapping node.exe as spid3r(.exe)
    const stagePkg = path.join(tmpRoot, 'pkg-src', 'spid3r-1.8.0', 'bin');
    await fs.mkdir(stagePkg, { recursive: true });
    await fs.copyFile(process.execPath, path.join(stagePkg, EXE));
    await execFileAsync('tar', ['-czf', path.join('..', 'cdn', 'spid3r-1.8.0.tar.gz'), 'spid3r-1.8.0'], {
      cwd: path.join(tmpRoot, 'pkg-src'),
      windowsHide: true,
    });
    const archivePath = path.join(cdnDir, 'spid3r-1.8.0.tar.gz');
    const archiveBuf = await fs.readFile(archivePath);
    const archiveSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');

    let port = 0;
    let indexPayload = null;
    server = http.createServer((req, res) => {
      if (req.url === '/ecosystem-index.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(indexPayload));
        return;
      }
      if (req.url === '/spid3r-1.8.0.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(archiveBuf);
        return;
      }
      res.writeHead(404).end('not found');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;

    indexPayload = {
      schemaVersion: 1,
      toolchain: {
        latest: '1.8.0',
        platforms: {
          [PLATFORM_KEY]: {
            version: '1.8.0',
            archiveUrl: `http://127.0.0.1:${port}/spid3r-1.8.0.tar.gz`,
            sha256: archiveSha,
          },
        },
      },
    };

    const mgr = createToolchainManager({ projectRoot: ROOT });

    // 2. checkLatest online + offline fallback
    const offline = await mgr.checkLatest({ indexUrl: 'http://127.0.0.1:1/unreachable.json' });
    assert.equal(offline.offline, true);
    const checked = await mgr.checkLatest({ indexUrl: `http://127.0.0.1:${port}/ecosystem-index.json` });
    assert.equal(checked.offline, false);
    assert.equal(checked.latestRelease?.version, '1.8.0');
    ok('checkLatest online index + offline graceful fallback');

    // 3. SHA-256 mismatch rejection
    await assert.rejects(
      mgr.installFromUrl({
        url: `http://127.0.0.1:${port}/spid3r-1.8.0.tar.gz`,
        version: '1.8.0',
        sha256: '0'.repeat(64),
      }),
      /SHA-256 checksum mismatch/i
    );
    ok('SHA-256 mismatch rejection');

    // 4. installFromUrl downloads, verifies, extracts & activates Tier 2 IDE-managed toolchain
    const instRes = await mgr.installFromUrl({});
    assert.equal(instRes.ok, true);
    assert.equal(instRes.status.available, true);
    assert.equal(instRes.status.source, 'ide-managed');
    assert.equal(resolveSpid3rBin().source, 'ide-managed');
    assert.equal(instRes.status.installedVersions.length, 1);
    ok('1-click installFromUrl + live cache reset + IDE-managed resolution');

    // 5. Offline archive upload + exact prefix active matching (`1.9` vs `1.9.0`)
    const upRes = await mgr.installUploadedArchive({
      filename: 'spid3r-1.9.0-offline.tar.gz',
      buffer: archiveBuf,
      version: '1.9.0',
    });
    assert.equal(upRes.ok, true);
    assert.equal(upRes.status.source, 'uploaded');
    assert.equal(resolveSpid3rBin().source, 'uploaded');
    await fs.mkdir(path.join(tcHome, 'versions', '1.9'), { recursive: true });
    const listAfter19 = (await mgr.getStatus()).installedVersions;
    const v19Entry = listAfter19.find((v) => v.version === '1.9');
    const v190Entry = listAfter19.find((v) => v.version === '1.9.0');
    assert.equal(v19Entry?.active, false);
    assert.equal(v190Entry?.active, true);
    ok('offline toolchain archive upload & exact version prefix matching');

    // 5b. Switch between installed versions (`switchVersion`) & URL version inference
    const swRes = await mgr.switchVersion({ version: '1.8.0' });
    assert.equal(swRes.ok, true);
    assert.equal(swRes.status.installedVersions.find((v) => v.version === '1.8.0')?.active, true);
    assert.equal(swRes.status.installedVersions.find((v) => v.version === '1.9.0')?.active, false);

    const inferredRes = await mgr.installFromUrl({
      url: `http://127.0.0.1:${port}/spid3r-1.8.0.tar.gz`,
    });
    assert.equal(inferredRes.installed.version, '1.8.0');
    ok('toolchain switchVersion & custom URL version inference');

    // 6. Link local folder + reject non-executable file (`README.md`) + delete cleanup
    const readmeFile = path.join(tmpRoot, 'README.md');
    await fs.writeFile(readmeFile, 'not a binary\n', 'utf8');
    await assert.rejects(
      mgr.linkLocalBinary({ targetPath: readmeFile }),
      /not a working executable|--version check failed/i
    );

    const localFolder = path.join(tmpRoot, 'custom-spid3r-folder');
    await fs.mkdir(localFolder, { recursive: true });
    await fs.copyFile(process.execPath, path.join(localFolder, EXE));

    const linkRes = await mgr.linkLocalBinary({ targetPath: localFolder });
    assert.equal(linkRes.ok, true);
    assert.equal(linkRes.status.source, 'linked');
    assert.equal(linkRes.status.linkedPath, path.join(localFolder, EXE));

    const delAll = await mgr.deleteVersion({ version: 'all' });
    assert.ok(delAll.freedBytes > 0);
    assert.equal(existsSync(path.join(tcHome, 'versions')), false);
    assert.equal(delAll.status.installedVersions.length, 0);
    ok('linked binary --version validation (rejects text) & clean version deletion');

    console.log(`\n[test:toolchain] All ${passed} checks passed.`);
  } finally {
    if (server) await new Promise((r) => server.close(() => r()));
    if (savedToolchainEnv !== undefined) process.env.SPID3R_TOOLCHAIN_DIR = savedToolchainEnv;
    else delete process.env.SPID3R_TOOLCHAIN_DIR;
    if (savedBinEnv !== undefined) process.env.SPID3R_BIN = savedBinEnv;
    resetSpid3rBinCache();
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[test:toolchain] FAILED:', err);
  process.exit(1);
});
