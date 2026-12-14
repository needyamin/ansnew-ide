/**
 * Automated cross-platform tests for server/uninstall-cleanup.js.
 *
 * Verifies:
 *   1. Custom relocated storage (`mode: "custom"`) deletes downloaded `.gguf` + `.part`,
 *      relocated `sdk` and `toolchain`, and prunes the empty custom root.
 *   2. External "Use in place" shared folders (e.g. Downloads) only remove ANSNEW manifest
 *      models while preserving unrelated user files and non-ANSNEW weights.
 *   3. Protected directory guards reject `$HOME`, `Downloads`, `Desktop`, `.ollama`, `.lmstudio`,
 *      and filesystem roots across win32, darwin, and linux.
 *   4. Portable in-place `<appRoot>/.spid3r-data` removal.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isProtectedDir, runUninstallCleanup } from '../server/uninstall-cleanup.js';

let passed = 0;
function runTest(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ansnew-uninst-cleanup-'));

try {
  runTest('removes custom relocated models (.gguf/.part), sdk, toolchain, and empty customRoot', () => {
    const appRoot = path.join(tmp, 'case1-app');
    const dataRoot = path.join(tmp, 'case1-data');
    const customRoot = path.join(tmp, 'case1-custom');
    const modelsDir = path.join(customRoot, 'models');
    const sdkDir = path.join(customRoot, 'sdk');
    const toolchainDir = path.join(customRoot, 'toolchain');

    fs.mkdirSync(path.join(appRoot, 'models', 'manifests'), { recursive: true });
    fs.writeFileSync(
      path.join(appRoot, 'models', 'manifests', 'models.json'),
      JSON.stringify({
        models: [
          { id: 'm1', file: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf' },
          { id: 'm2', file: 'custom-manifest-model.gguf' },
        ],
      }),
      'utf8'
    );

    fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(dataRoot, 'data', 'storage.json'),
      JSON.stringify({
        schemaVersion: 1,
        mode: 'custom',
        customRoot,
        modelsDir,
        sdkDir,
        toolchainDir,
      }),
      'utf8'
    );

    fs.mkdirSync(modelsDir, { recursive: true });
    fs.mkdirSync(path.join(sdkDir, 'appstudio'), { recursive: true });
    fs.mkdirSync(path.join(toolchainDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(modelsDir, 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf'), 'weights');
    fs.writeFileSync(path.join(modelsDir, 'custom-manifest-model.gguf.part'), 'partial');
    fs.writeFileSync(path.join(sdkDir, 'appstudio', 'studio.mt'), '// sdk');
    fs.writeFileSync(path.join(toolchainDir, 'bin', 'spid3r'), 'bin');

    const res = runUninstallCleanup({ appRoot, dataRoot, homeDir: path.join(tmp, 'fake-home') });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(modelsDir), false, 'custom modelsDir should be removed when empty');
    assert.equal(fs.existsSync(sdkDir), false, 'custom sdkDir should be removed');
    assert.equal(fs.existsSync(toolchainDir), false, 'custom toolchainDir should be removed');
    assert.equal(fs.existsSync(customRoot), false, 'empty customRoot should be removed');
  });

  runTest('external shared modelsDir removes ONLY ANSNEW manifest models and keeps user files intact', () => {
    const appRoot = path.join(tmp, 'case2-app');
    const dataRoot = path.join(tmp, 'case2-data');
    const fakeHome = path.join(tmp, 'case2-home');
    const downloadsDir = path.join(fakeHome, 'Downloads');

    fs.mkdirSync(path.join(appRoot, 'models', 'manifests'), { recursive: true });
    fs.writeFileSync(
      path.join(appRoot, 'models', 'manifests', 'models.json'),
      JSON.stringify({ models: [{ id: 'm1', file: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf' }] }),
      'utf8'
    );

    fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(dataRoot, 'data', 'storage.json'),
      JSON.stringify({
        schemaVersion: 1,
        mode: 'custom',
        customRoot: fakeHome,
        modelsDir: downloadsDir,
        sdkDir: path.join(fakeHome, 'Desktop'),
        toolchainDir: path.join(fakeHome, 'Documents'),
      }),
      'utf8'
    );

    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'Desktop'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'Documents'), { recursive: true });
    fs.writeFileSync(path.join(downloadsDir, 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf'), 'ansnew');
    fs.writeFileSync(path.join(downloadsDir, 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf.part'), 'ansnew-part');
    fs.writeFileSync(path.join(downloadsDir, 'other-model.gguf'), 'keep-me');
    fs.writeFileSync(path.join(downloadsDir, 'notes.txt'), 'keep-notes');
    fs.writeFileSync(path.join(fakeHome, 'Desktop', 'keep.txt'), 'desktop');

    const res = runUninstallCleanup({ appRoot, dataRoot, homeDir: fakeHome });
    assert.equal(res.ok, true);
    assert.equal(
      fs.existsSync(path.join(downloadsDir, 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf')),
      false,
      'ANSNEW manifest model should be deleted from shared folder'
    );
    assert.equal(
      fs.existsSync(path.join(downloadsDir, 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf.part')),
      false,
      'ANSNEW manifest .part should be deleted from shared folder'
    );
    assert.equal(fs.existsSync(path.join(downloadsDir, 'other-model.gguf')), true, 'non-ANSNEW gguf must stay');
    assert.equal(fs.existsSync(path.join(downloadsDir, 'notes.txt')), true, 'unrelated file must stay');
    assert.equal(fs.existsSync(path.join(fakeHome, 'Desktop', 'keep.txt')), true, 'protected Desktop must stay');
    assert.equal(fs.existsSync(downloadsDir), true, 'Downloads folder itself must stay');
  });

  runTest('isProtectedDir blocks home, standard user folders, Ollama/LM Studio, and roots across platforms', () => {
    const winHome = 'C:\\Users\\alice';
    assert.equal(isProtectedDir(winHome, { homeDir: winHome, platform: 'win32' }), true);
    assert.equal(isProtectedDir('C:\\', { homeDir: winHome, platform: 'win32' }), true);
    assert.equal(isProtectedDir('C:\\Users\\alice\\Downloads', { homeDir: winHome, platform: 'win32' }), true);
    assert.equal(isProtectedDir('C:\\Users\\alice\\.ollama\\models', { homeDir: winHome, platform: 'win32' }), true);

    const nixHome = '/home/alice';
    assert.equal(isProtectedDir(nixHome, { homeDir: nixHome, platform: 'linux' }), true);
    assert.equal(isProtectedDir('/', { homeDir: nixHome, platform: 'linux' }), true);
    assert.equal(isProtectedDir('/home/alice/.lmstudio/models', { homeDir: nixHome, platform: 'linux' }), true);
    assert.equal(isProtectedDir('/home/alice/ansnew-storage', { homeDir: nixHome, platform: 'linux' }), false);
  });

  runTest('CLI mode removes portable <appRoot>/.spid3r-data and prints structured JSON', () => {
    const appRoot = path.join(tmp, 'case4-portable');
    const portableData = path.join(appRoot, '.spid3r-data', 'models');
    fs.mkdirSync(portableData, { recursive: true });
    fs.writeFileSync(path.join(portableData, 'Ternary-Bonsai-2-9B-Q2_0.gguf'), 'bonsai');

    const stdout = execFileSync(
      process.execPath,
      [path.resolve('server/uninstall-cleanup.js'), '--app-root', appRoot, '--data-root', path.join(tmp, 'case4-none')],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(fs.existsSync(path.join(appRoot, '.spid3r-data')), false);
  });

  console.log(`\nuninstall-cleanup: ${passed} passed, 0 failed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
