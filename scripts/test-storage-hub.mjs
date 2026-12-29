#!/usr/bin/env node
/**
 * Integration tests for server/storage-manager.js + extended server/sdk-manager.js:
 *   1. Default self-contained `.spid3r-data/` layout (models + sdk inside IDE)
 *   2. Archive upload (`installUploadedArchive`) -> verified & active (`source: 'uploaded'`)
 *   3. Local folder link (`linkSdk`) -> verified & active (`source: 'linked'`)
 *   4. Version switching & deletion (`switchSdkVersion`, `deleteSdk`)
 *   5. Relocation (`relocateStorage` moveFiles: true) + `state.json` path rewrite + `resetToInsideIde`
 *   6. Clean uninstall purge (`purgeAllIdeData`) -> removes models & SDKs with 0 leftovers
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createStorageManager, getActiveModelsDir, getActiveSdkDir } from '../server/storage-manager.js';
import { createSdkManager } from '../server/sdk-manager.js';
import { createEcosystemManager } from '../server/ecosystem.js';

const execFileAsync = promisify(execFile);
const REAL_ROOT = path.resolve(import.meta.dirname, '..');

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

async function main() {
  let passed = 0;
  const ok = (name) => {
    passed += 1;
    console.log(`  PASS  ${name}`);
  };

  // Preserve & temporarily clear env overrides so we test storage config logic directly
  const savedEnvModels = process.env.SPID3R_AI_MODELS;
  const savedEnvSdk = process.env.SPID3R_SDK_HOME;
  delete process.env.SPID3R_AI_MODELS;
  delete process.env.SPID3R_SDK_HOME;

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'spid3r-storage-hub-'));
  const fakeIdeRoot = path.join(tmpRoot, 'ide');
  const relocatedRoot = path.join(tmpRoot, 'external-drive-data');

  try {
    await copyDir(path.join(REAL_ROOT, 'vendor', 'ecosystem'), path.join(fakeIdeRoot, 'vendor', 'ecosystem'));

    const storage = createStorageManager({ projectRoot: fakeIdeRoot });
    const sdk = createSdkManager({ projectRoot: fakeIdeRoot });

    // 1. Default self-contained inside-IDE SDK layout
    assert.equal(getActiveSdkDir(fakeIdeRoot), path.join(fakeIdeRoot, '.spid3r-data', 'sdk'));
    assert.equal(sdk.getSdkHome(), path.join(fakeIdeRoot, '.spid3r-data', 'sdk'));

    // Initialize explicit inside-IDE storage config via resetToInsideIde(false) so models dir is also inside IDE
    await storage.resetToInsideIde({ moveFiles: false });
    assert.equal(getActiveModelsDir(fakeIdeRoot), path.join(fakeIdeRoot, '.spid3r-data', 'models'));
    const overview1 = await storage.getStorageOverview();
    assert.equal(overview1.allInsideIde, true);
    ok('default self-contained .spid3r-data layout inside IDE');

    // 2. Upload wrapped .tar.gz archive directly into IDE storage
    const pkgParent = path.join(tmpRoot, 'pkg-stage');
    const pkgInner = path.join(pkgParent, 'appstudio-1.9.0');
    await copyDir(path.join(fakeIdeRoot, 'vendor', 'ecosystem', 'appstudio'), pkgInner);
    await fs.writeFile(path.join(pkgInner, '.upload-marker'), 'v1.9.0', 'utf8');
    await execFileAsync('tar', ['-czf', 'appstudio-1.9.0.tar.gz', 'appstudio-1.9.0'], {
      cwd: pkgParent,
      windowsHide: true,
    });
    const tarBuf = await fs.readFile(path.join(pkgParent, 'appstudio-1.9.0.tar.gz'));

    const upRes = await sdk.installUploadedArchive({
      id: 'appstudio',
      filename: 'appstudio-1.9.0.tar.gz',
      buffer: tarBuf,
      version: '1.9.0',
    });
    assert.equal(upRes.ok, true);
    assert.equal(upRes.state.sdks.appstudio.source, 'uploaded');
    assert.equal(upRes.state.sdks.appstudio.version, '1.9.0');
    assert.equal(upRes.state.sdks.appstudio.installedVersions.length, 1);
    ok('SDK archive upload, extraction & activation');

    // 3. Link local SDK folder + unlink
    const linkedDir = path.join(tmpRoot, 'local-linked-appstudio');
    await copyDir(path.join(fakeIdeRoot, 'vendor', 'ecosystem', 'appstudio'), linkedDir);
    await fs.writeFile(path.join(linkedDir, '.link-marker'), 'dev-local', 'utf8');

    const linkRes = await sdk.linkSdk({ id: 'appstudio', target: linkedDir, version: 'dev-local' });
    assert.equal(linkRes.state.sdks.appstudio.source, 'linked');
    assert.equal(linkRes.state.sdks.appstudio.version, 'dev-local');
    assert.equal(sdk.resolveSdk('appstudio').path, linkedDir);

    const unlinkRes = await sdk.deleteSdk({ id: 'appstudio', version: 'linked' });
    assert.equal(unlinkRes.state.sdks.appstudio.source, 'uploaded');
    assert.equal(unlinkRes.state.sdks.appstudio.version, '1.9.0');
    ok('SDK local folder link & clean unlink');

    // 4. Write a fake weight file inside IDE models dir, relocate all storage outside, verify paths & files moved
    const insideModels = getActiveModelsDir(fakeIdeRoot);
    await fs.mkdir(insideModels, { recursive: true });
    await fs.writeFile(path.join(insideModels, 'fake-qwen.gguf'), 'GGUF-TEST-BYTES-123456', 'utf8');

    const relocRes = await storage.relocateStorage({
      targetRoot: relocatedRoot,
      target: 'all',
      moveFiles: true,
    });
    assert.equal(relocRes.allInsideIde, false);
    assert.equal(relocRes.modelsDir, path.join(relocatedRoot, 'models'));
    assert.equal(relocRes.sdkDir, path.join(relocatedRoot, 'sdk'));
    assert.equal(existsSync(path.join(relocatedRoot, 'models', 'fake-qwen.gguf')), true);
    assert.equal(existsSync(path.join(insideModels, 'fake-qwen.gguf')), false);

    // SDK manager must now resolve the relocated 1.9.0 path without needing reconstruction!
    const resolvedAfterMove = sdk.resolveSdk('appstudio');
    assert.equal(resolvedAfterMove.source, 'uploaded');
    assert.equal(resolvedAfterMove.path.startsWith(path.join(relocatedRoot, 'sdk')), true);
    assert.equal(await fs.readFile(path.join(resolvedAfterMove.path, '.upload-marker'), 'utf8'), 'v1.9.0');
    ok('live storage relocation + SDK state path rewriting');

    // Reset back inside IDE
    const backRes = await storage.resetToInsideIde({ moveFiles: true });
    assert.equal(backRes.allInsideIde, true);
    assert.equal(existsSync(path.join(fakeIdeRoot, '.spid3r-data', 'models', 'fake-qwen.gguf')), true);
    assert.equal(sdk.resolveSdk('appstudio').path.startsWith(path.join(fakeIdeRoot, '.spid3r-data', 'sdk')), true);
    ok('reset storage back inside IDE');

    // 5. Switch to bundled & delete uploaded version
    const swRes = await sdk.switchSdkVersion({ id: 'appstudio', version: 'bundled' });
    assert.equal(swRes.state.sdks.appstudio.source, 'bundled');
    const delRes = await sdk.deleteSdk({ id: 'appstudio', version: '1.9.0' });
    assert.ok(delRes.freedBytes > 0);
    assert.equal(delRes.state.sdks.appstudio.installedVersions.length, 0);
    ok('SDK switch to bundled & version deletion');

    // 6. Selective purge keeps toolchain when includeToolchain: false
    const fakeTcDir = path.join(fakeIdeRoot, '.spid3r-data', 'toolchain', 'versions', '1.7.1');
    await fs.mkdir(fakeTcDir, { recursive: true });
    await fs.writeFile(path.join(fakeTcDir, 'keep.txt'), 'keep-toolchain', 'utf8');

    const selectivePurge = await storage.purgeAllIdeData({
      includeModels: true,
      includeSdks: true,
      includeToolchain: false,
      includeCache: true,
    });
    assert.equal(selectivePurge.purged.includes('toolchain'), false);
    assert.equal(existsSync(path.join(fakeTcDir, 'keep.txt')), true);

    const purgeRes = await storage.purgeAllIdeData({
      includeModels: true,
      includeSdks: true,
      includeToolchain: true,
      includeCache: true,
    });
    assert.ok(purgeRes.freedBytes > 0);
    assert.equal(purgeRes.overview.sizes.total, 0);
    assert.equal(existsSync(path.join(fakeIdeRoot, '.spid3r-data', 'models', 'fake-qwen.gguf')), false);
    assert.equal(existsSync(path.join(fakeTcDir, 'keep.txt')), false);
    ok('selective & full purgeAllIdeData preserve or clean toolchain accurately');

    // 7. Numeric bundleID enforcement + workspace-only project management
    const wsDefault = path.join(fakeIdeRoot, 'workspace');
    await fs.mkdir(wsDefault, { recursive: true });
    const eco = createEcosystemManager({ projectRoot: fakeIdeRoot, defaultWorkspaceRoot: wsDefault });
    const createdNum = await eco.scaffoldProject({ mode: 'native', name: '2026-shop', overwrite: true });
    const studioMeta = JSON.parse(await fs.readFile(path.join(createdNum.workspace, 'studio.json'), 'utf8'));
    assert.equal(studioMeta.bundleID, 'com.spid3r.app2026shop');
    const appCfg = await fs.readFile(path.join(createdNum.workspace, 'config', 'AppConfig.mt'), 'utf8');
    assert.equal(appCfg.includes('sh.appstudio.demo'), false);
    assert.equal(appCfg.includes('com.spid3r.app2026shop'), true);

    const renamed = await eco.renameProject({ slug: '2026-shop', newName: '2026 Shop Renamed' });
    assert.equal(renamed.project.slug, '2026-shop-renamed');
    assert.equal(renamed.project.name, '2026 Shop Renamed');

    const delResEco = await eco.deleteProject('2026-shop-renamed');
    assert.equal(delResEco.switchedToDefault, true);
    assert.equal(existsSync(renamed.workspace), false);

    // Any existing folder on disk can be opened like a normal IDE (VS Code style).
    const extDir = path.join(tmpRoot, 'external-project');
    await fs.mkdir(extDir, { recursive: true });
    await fs.writeFile(path.join(extDir, 'main.mt'), 'fn main() -> int { return 0; }\n', 'utf8');
    // os.tmpdir() may hand back a Windows 8.3 short path (NEEDYA~1) while the
    // bridge canonicalises with realpath, so compare canonical paths.
    const realExtDir = realpathSync.native(extDir);
    const samePath = (a, b) => {
      const na = process.platform === 'win32' ? path.resolve(String(a || '')).toLowerCase() : path.resolve(String(a || ''));
      const nb = process.platform === 'win32' ? path.resolve(String(b || '')).toLowerCase() : path.resolve(String(b || ''));
      return na === nb;
    };
    const openedExternal = await eco.openWorkspaceFolder(extDir);
    assert.equal(openedExternal.project.isExternal, true);
    assert.match(openedExternal.project.slug, /^external-[0-9a-f]{10}$/);
    assert.equal(openedExternal.project.name, 'external-project');
    assert.equal(openedExternal.project.mode, 'blank');
    assert.equal(openedExternal.activeFile, 'main.mt');
    assert.equal(samePath(eco.getWorkspaceRoot(), realExtDir), true);

    // A bare name still only resolves managed projects; arbitrary folders need an absolute path.
    await assert.rejects(() => eco.openWorkspaceFolder('../external-project'), /not found inside the IDE workspace/i);

    // Missing folders, files and drive/filesystem roots are rejected.
    await assert.rejects(() => eco.openWorkspaceFolder(path.join(tmpRoot, 'does-not-exist')), /not found or not a directory/i);
    await assert.rejects(() => eco.openWorkspaceFolder(path.join(extDir, 'main.mt')), /not found or not a directory/i);
    await assert.rejects(() => eco.openWorkspaceFolder(path.parse(tmpRoot).root), /drive or filesystem root/i);
    assert.equal(samePath(eco.getWorkspaceRoot(), realExtDir), true);

    // Opening an external folder records it in recentFolders for the picker.
    const statusAfterOpen = await eco.getStatus();
    assert.equal(statusAfterOpen.recentFolders.some((f) => samePath(f.path, realExtDir)), true);
    assert.equal(statusAfterOpen.active.isExternal, true);

    // External folders are not managed projects: delete/rename can never touch them.
    await assert.rejects(() => eco.deleteProject(openedExternal.project.slug), /does not exist/i);
    await assert.rejects(() => eco.renameProject({ slug: openedExternal.project.slug, newName: 'hijack' }), /does not exist/i);
    assert.equal(existsSync(extDir), true);

    // Managed workspace projects and the default workspace remain openable.
    const createdInside = await eco.scaffoldProject({ mode: 'blank', name: 'inside-app', overwrite: true });
    assert.equal(existsSync(path.join(createdInside.workspace, 'main.mt')), true);
    const openedInside = await eco.openWorkspaceFolder(createdInside.workspace);
    assert.equal(openedInside.project.slug, 'inside-app');
    assert.equal(openedInside.project.isExternal, false);
    const openedDefault = await eco.openWorkspaceFolder('workspace');
    assert.equal(openedDefault.project.slug, 'default');

    // Invalid slugs are rejected instead of being coerced into another project.
    await assert.rejects(() => eco.deleteProject('..'), /Invalid project folder name/i);
    await assert.rejects(() => eco.selectProject('../inside-app'), /Invalid project folder name/i);
    await assert.rejects(() => eco.deleteProject('default'), /cannot be deleted/i);
    assert.equal(existsSync(createdInside.workspace), true);

    // A persisted external workspace is restored on restart while the folder exists...
    const stateFile = path.join(fakeIdeRoot, '.spid3r-data', 'workspace-state.json');
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    await fs.writeFile(
      stateFile,
      JSON.stringify({ activeWorkspace: extDir, recentFolders: [extDir, path.join(tmpRoot, 'gone-folder')] }),
      'utf8'
    );
    const ecoReloaded = createEcosystemManager({ projectRoot: fakeIdeRoot, defaultWorkspaceRoot: wsDefault });
    assert.equal(samePath(ecoReloaded.getWorkspaceRoot(), realExtDir), true);
    const reloadedStatus = await ecoReloaded.getStatus();
    assert.equal(reloadedStatus.recentFolders.length, 1);
    assert.equal(samePath(reloadedStatus.recentFolders[0].path, realExtDir), true);

    // ...but a persisted folder that no longer exists falls back to the default workspace.
    await fs.rm(extDir, { recursive: true, force: true });
    const ecoMissing = createEcosystemManager({ projectRoot: fakeIdeRoot, defaultWorkspaceRoot: wsDefault });
    assert.equal(path.resolve(ecoMissing.getWorkspaceRoot()), path.resolve(wsDefault));

    ok('numeric bundleIDs, AppConfig.mt substitution, renameProject, deleteProject & external folder open guards');

    console.log(`\n[test:storage] All ${passed} checks passed.`);
  } finally {
    if (savedEnvModels !== undefined) process.env.SPID3R_AI_MODELS = savedEnvModels;
    if (savedEnvSdk !== undefined) process.env.SPID3R_SDK_HOME = savedEnvSdk;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[test:storage] FAILED:', err);
  process.exit(1);
});
