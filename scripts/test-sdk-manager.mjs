#!/usr/bin/env node
/**
 * Integration tests for server/sdk-manager.js:
 *   1. Offline-first bundled resolution + unreachable index graceful fallback
 *   2. Stable / Beta update detection + minIdeVersion gating
 *   3. SHA-256 mismatch rejection leaving active SDK untouched
 *   4. Valid OTA tarball download, verification, extraction & dynamic path switch
 *   5. One-click Rollback back to previous/bundled SDK
 *   6. Non-destructive upgradeProjectSdk() preserving user files with .sdk-backup/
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
import { compareVersions, createSdkManager } from '../server/sdk-manager.js';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');

async function copyDir(src, dst) {
  const st = await fs.stat(src);
  if (st.isDirectory()) {
    await fs.mkdir(dst, { recursive: true });
    for (const e of await fs.readdir(src)) {
      await copyDir(path.join(src, e), path.join(dst, e));
    }
  } else {
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
}

async function createWrappedTarball(srcDir, wrapperName, outDir, outName) {
  const stageParent = path.join(outDir, `wrap-${wrapperName}`);
  const wrapped = path.join(stageParent, wrapperName);
  await fs.rm(stageParent, { recursive: true, force: true });
  await copyDir(srcDir, wrapped);
  // Add a marker file so tests can verify extracted path actually points to OTA payload
  await fs.writeFile(path.join(wrapped, '.ota-marker'), wrapperName, 'utf8');

  const outFile = path.join(outDir, outName);
  await execFileAsync('tar', ['-czf', path.join('..', outName), wrapperName], {
    cwd: stageParent,
    windowsHide: true,
  });
  await fs.rm(stageParent, { recursive: true, force: true });
  const buf = await fs.readFile(outFile);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { file: outFile, buf, sha256 };
}

async function main() {
  let passed = 0;
  const ok = (name) => {
    passed += 1;
    console.log(`  PASS  ${name}`);
  };

  // Semver sanity checks
  assert.equal(compareVersions('1.6.0', '1.5.0'), 1);
  assert.equal(compareVersions('v1.6.0', '1.6.0'), 0);
  assert.equal(compareVersions('1.6.0-beta.1', '1.6.0'), -1);
  assert.equal(compareVersions('2.1.0', '2.0.0'), 1);
  ok('semver comparison');

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spid3r-sdk-test-'));
  const sdkHome = path.join(tmpRoot, 'sdk-home');
  const cdnDir = path.join(tmpRoot, 'cdn');
  await fs.mkdir(cdnDir, { recursive: true });

  let server;
  try {
    // Build real wrapped tarballs from bundled AppStudio & Spid3rWeb
    const appPkg = await createWrappedTarball(
      path.join(ROOT, 'vendor', 'ecosystem', 'appstudio'),
      'spid3r-studio-1.6.0',
      cdnDir,
      'appstudio-1.6.0.tar.gz'
    );
    const webPkg = await createWrappedTarball(
      path.join(ROOT, 'vendor', 'ecosystem', 'spid3r_web'),
      'spid3r_web-2.1.0',
      cdnDir,
      'spid3r_web-2.1.0.tar.gz'
    );

    let port = 0;
    let indexPayload = null;

    server = http.createServer((req, res) => {
      if (req.url === '/ecosystem-index.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(indexPayload));
        return;
      }
      if (req.url === '/appstudio-1.6.0.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(appPkg.buf);
        return;
      }
      if (req.url === '/spid3r_web-2.1.0.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(webPkg.buf);
        return;
      }
      res.writeHead(404).end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;

    indexPayload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      sdks: {
        appstudio: {
          name: 'AppStudio',
          repo: 'needyamin/spid3r-studio',
          stable: {
            version: '1.6.0',
            commit: 'aaaa1111',
            publishedAt: '2026-12-13T00:00:00.000Z',
            archiveUrl: `http://127.0.0.1:${port}/appstudio-1.6.0.tar.gz`,
            sha256: appPkg.sha256,
            minIdeVersion: '0.1.0',
            releaseNotes: 'AppStudio v1.6.0',
          },
          beta: {
            version: '1.7.0-beta.1',
            commit: 'bbbb2222',
            publishedAt: '2026-12-13T00:00:00.000Z',
            archiveUrl: `http://127.0.0.1:${port}/appstudio-1.6.0.tar.gz`,
            sha256: appPkg.sha256,
            minIdeVersion: '99.0.0', // incompatible with 0.1.0
            releaseNotes: 'Requires newer IDE',
          },
        },
        spid3r_web: {
          name: 'Spid3rWeb',
          repo: 'needyamin/spid3r_web',
          stable: {
            version: '2.1.0',
            commit: 'cccc3333',
            publishedAt: '2026-12-13T00:00:00.000Z',
            archiveUrl: `http://127.0.0.1:${port}/spid3r_web-2.1.0.tar.gz`,
            sha256: webPkg.sha256,
            minIdeVersion: '0.1.0',
            releaseNotes: 'Spid3rWeb v2.1.0',
          },
          beta: {
            version: '2.1.0',
            commit: 'cccc3333',
            publishedAt: '2026-12-13T00:00:00.000Z',
            archiveUrl: `http://127.0.0.1:${port}/spid3r_web-2.1.0.tar.gz`,
            sha256: webPkg.sha256,
            minIdeVersion: '0.1.0',
            releaseNotes: 'Spid3rWeb v2.1.0',
          },
        },
      },
    };

    const mgr = createSdkManager({ projectRoot: ROOT, ideVersion: '0.1.0', sdkHome });

    // 1. Offline-first bundled resolution + unreachable URL fallback
    const initial = mgr.getSdkState();
    assert.equal(initial.sdks.appstudio.source, 'bundled');
    assert.equal(initial.sdks.appstudio.available, true);
    assert.equal(initial.sdks.spid3r_web.source, 'bundled');
    assert.equal(initial.sdks.spid3r_web.available, true);

    const offlineRes = await mgr.checkForUpdates({ indexUrl: `http://127.0.0.1:1/unreachable.json` });
    assert.equal(offlineRes.ok, true);
    assert.equal(offlineRes.offline, true);
    assert.equal(offlineRes.sdks.appstudio.source, 'bundled');
    ok('offline-first bundled resolution & unreachable fallback');

    // 2. Stable update detection & Beta minIdeVersion gating
    const stableCheck = await mgr.checkForUpdates({ indexUrl: `http://127.0.0.1:${port}/ecosystem-index.json` });
    assert.equal(stableCheck.offline, false);
    assert.equal(stableCheck.sdks.appstudio.updateAvailable, true);
    assert.equal(stableCheck.sdks.appstudio.latestVersion, '1.6.0');
    assert.equal(stableCheck.sdks.spid3r_web.updateAvailable, true);
    assert.equal(stableCheck.sdks.spid3r_web.latestVersion, '2.1.0');

    const betaState = await mgr.setChannel('beta');
    assert.equal(betaState.channel, 'beta');
    assert.equal(betaState.sdks.appstudio.compatible, false);
    assert.equal(betaState.sdks.appstudio.updateAvailable, false);
    await mgr.setChannel('stable');
    ok('stable update check & minIdeVersion gating');

    // 3. Corrupt SHA-256 rejection
    await assert.rejects(
      mgr.installUpdate({
        id: 'appstudio',
        version: '1.6.0',
        archiveUrl: `http://127.0.0.1:${port}/appstudio-1.6.0.tar.gz`,
        sha256: '0'.repeat(64),
      }),
      /SHA-256 checksum mismatch/i
    );
    assert.equal(mgr.resolveSdk('appstudio').source, 'bundled');
    ok('SHA-256 mismatch rejection');

    // 4. Valid OTA install & dynamic path switch for both SDKs
    const appInstall = await mgr.installUpdate({ id: 'appstudio', channel: 'stable' });
    assert.equal(appInstall.ok, true);
    assert.equal(appInstall.state.sdks.appstudio.source, 'ota');
    assert.equal(appInstall.state.sdks.appstudio.version, '1.6.0');
    assert.equal(
      await fs.readFile(path.join(mgr.resolveSdk('appstudio').path, '.ota-marker'), 'utf8'),
      'spid3r-studio-1.6.0'
    );

    const webInstall = await mgr.installUpdate({ id: 'spid3r_web', channel: 'stable' });
    assert.equal(webInstall.ok, true);
    assert.equal(webInstall.state.sdks.spid3r_web.source, 'ota');
    assert.equal(webInstall.state.sdks.spid3r_web.version, '2.1.0');
    assert.equal(
      await fs.readFile(path.join(mgr.resolveSdk('spid3r_web').path, '.ota-marker'), 'utf8'),
      'spid3r_web-2.1.0'
    );
    ok('valid OTA download, SHA-256 verification, unwrap & activation');

    // 5. Env override precedence check
    process.env.APPSTUDIO_SDK_PATH = path.join(ROOT, 'vendor', 'ecosystem', 'appstudio');
    assert.equal(mgr.resolveSdk('appstudio').source, 'env');
    delete process.env.APPSTUDIO_SDK_PATH;
    assert.equal(mgr.resolveSdk('appstudio').source, 'ota');
    ok('env override resolution tier');

    // 6. Upgrade active project SDK safely (preserving user files & creating .sdk-backup)
    const demoProj = path.join(tmpRoot, 'demo-combined-proj');
    await fs.mkdir(path.join(demoProj, 'app', 'vendor', 'studio'), { recursive: true });
    await fs.mkdir(path.join(demoProj, 'app', 'views'), { recursive: true });
    await fs.mkdir(path.join(demoProj, 'web', 'framework'), { recursive: true });
    await fs.mkdir(path.join(demoProj, 'web', 'routes'), { recursive: true });
    await fs.writeFile(path.join(demoProj, 'app', 'views', 'HomeView.mt'), '// user app view', 'utf8');
    await fs.writeFile(path.join(demoProj, 'app', 'vendor', 'studio', 'old.mt'), '// old studio runtime', 'utf8');
    await fs.writeFile(path.join(demoProj, 'web', 'routes', 'web.mt'), '// user web routes', 'utf8');
    await fs.writeFile(path.join(demoProj, 'web', 'framework', 'old.mt'), '// old fw', 'utf8');

    const upgradeRes = await mgr.upgradeProjectSdk({
      projectDir: demoProj,
      meta: {
        mode: 'combined',
        name: 'Demo Combined',
        hasAppStudio: true,
        hasSpid3rWeb: true,
        appDir: 'app',
        webDir: 'web',
      },
    });
    assert.equal(upgradeRes.ok, true);
    assert.equal(upgradeRes.sdkVersions.appstudio, '1.6.0');
    assert.equal(upgradeRes.sdkVersions.spid3r_web, '2.1.0');
    assert.equal(await fs.readFile(path.join(demoProj, 'app', 'views', 'HomeView.mt'), 'utf8'), '// user app view');
    assert.equal(await fs.readFile(path.join(demoProj, 'web', 'routes', 'web.mt'), 'utf8'), '// user web routes');
    assert.equal(existsSync(upgradeRes.backupDirs[0]), true);
    assert.equal(existsSync(upgradeRes.backupDirs[1]), true);
    ok('non-destructive upgradeProjectSdk with .sdk-backup/');

    // 7. One-click rollback restores bundled SDK
    const rbApp = await mgr.rollbackSdk({ id: 'appstudio' });
    assert.equal(rbApp.state.sdks.appstudio.source, 'bundled');
    assert.equal(rbApp.state.sdks.appstudio.version, '1.5.0');
    ok('rollbackSdk restores bundled version');

    console.log(`\n[test:sdk] All ${passed} checks passed.`);
  } finally {
    if (server) await new Promise((r) => server.close(() => r()));
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[test:sdk] FAILED:', err);
  process.exit(1);
});
