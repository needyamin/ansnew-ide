/**
 * Automated tests for server/ai/llama-installer.js
 *
 * Verifies:
 *   1. Deterministic resolution precedence (SPID3R_LLAMA_SERVER > bundled > managed > missing)
 *   2. Server-only runtime filtering (keeps llama-server.exe + *.dll + LICENSE*, skips CLI bloat)
 *   3. End-to-end download + SHA-256 verification + atomic zip extraction + single-flight lock
 *   4. SHA-256 mismatch rejection leaving no partial files behind
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  LLAMA_BIN_NAME,
  REQUIRED_LLAMA_FILES,
  ensureLlamaEngine,
  isLlamaDirValid,
  resolveLlamaServerPath,
  selectPlatformRuntime,
  shouldKeepLlamaEntry,
} from '../server/ai/llama-installer.js';

let passed = 0;
async function runTest(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const SAMPLE_LIB =
  process.platform === 'win32'
    ? 'ggml-cpu-x64.dll'
    : process.platform === 'darwin'
      ? 'libllama.dylib'
      : 'libllama.so.0';
const UNUSED_CLI = process.platform === 'win32' ? 'llama-connect.exe' : 'llama-bench';

function populateFakeLlamaDir(dir, { includeCliExtras = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of REQUIRED_LLAMA_FILES) {
    fs.writeFileSync(path.join(dir, f), `fake-${f}-bytes`, 'utf8');
  }
  fs.writeFileSync(path.join(dir, SAMPLE_LIB), 'fake-shared-lib', 'utf8');
  fs.writeFileSync(path.join(dir, 'LICENSE-LLVM-OpenMP'), 'MIT/Apache', 'utf8');
  if (includeCliExtras) {
    fs.writeFileSync(path.join(dir, 'llama-connect.exe'), 'unused-cli-11mb', 'utf8');
    fs.writeFileSync(path.join(dir, 'llama-bench'), 'unused-bench-elf', 'utf8');
    fs.writeFileSync(path.join(dir, 'llama-bench.exe'), 'unused-bench', 'utf8');
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ansnew-llama-test-'));
const savedEnv = {
  SPID3R_LLAMA_SERVER: process.env.SPID3R_LLAMA_SERVER,
  SPID3R_DATA_DIR: process.env.SPID3R_DATA_DIR,
};

let server = null;
try {
  await runTest('shouldKeepLlamaEntry filters unused CLI tools across Windows, Linux, and macOS', () => {
    assert.equal(shouldKeepLlamaEntry(LLAMA_BIN_NAME, true), true);
    assert.equal(shouldKeepLlamaEntry('ggml-cpu-zen4.dll', true, 'win32'), true);
    assert.equal(shouldKeepLlamaEntry('libllama.so.0', true, 'linux'), true);
    assert.equal(shouldKeepLlamaEntry('libllama.dylib', true, 'darwin'), true);
    assert.equal(shouldKeepLlamaEntry('LICENSE-LLVM-OpenMP', true), true);
    assert.equal(shouldKeepLlamaEntry('llama-connect.exe', true, 'win32'), false);
    assert.equal(shouldKeepLlamaEntry('llama-bench', true, 'linux'), false);
    assert.equal(shouldKeepLlamaEntry('llama-connect.exe', false, 'win32'), true);
  });

  await runTest('selectPlatformRuntime picks right archive for win32-x64, linux-x64, darwin-arm64, darwin-x64', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve('models/manifests/models.json'), 'utf8'));
    const w = selectPlatformRuntime(manifest.runtime, { platform: 'win32', arch: 'x64' });
    assert.ok(w.source.includes('win-cpu-x64.zip'));
    const l = selectPlatformRuntime(manifest.runtime, { platform: 'linux', arch: 'x64' });
    assert.ok(l.source.includes('ubuntu-x64.tar.gz'));
    const ma = selectPlatformRuntime(manifest.runtime, { platform: 'darwin', arch: 'arm64' });
    assert.ok(ma.source.includes('macos-arm64.tar.gz'));
    const mx = selectPlatformRuntime(manifest.runtime, { platform: 'darwin', arch: 'x64' });
    assert.ok(mx.source.includes('macos-x64.tar.gz'));
  });

  await runTest('resolveLlamaServerPath enforces env > bundled > managed > missing precedence', () => {
    const fakeProject = path.join(tmp, 'proj-precedence');
    const fakeData = path.join(tmp, 'data-precedence');
    fs.mkdirSync(fakeProject, { recursive: true });
    process.env.SPID3R_DATA_DIR = fakeData;
    delete process.env.SPID3R_LLAMA_SERVER;

    // 1. Neither exists -> missing
    let r = resolveLlamaServerPath(fakeProject);
    assert.equal(r.source, 'missing');
    assert.equal(r.exists, false);

    // 2. Managed exists (MSIX read-only install fallback) -> managed
    const managedDir = path.join(fakeData, 'runtime', 'llama');
    populateFakeLlamaDir(managedDir);
    r = resolveLlamaServerPath(fakeProject);
    assert.equal(r.source, 'managed');
    assert.equal(r.exists, true);
    assert.equal(r.path, path.join(managedDir, LLAMA_BIN_NAME));

    // 3. Bundled exists -> bundled wins over managed
    const bundledDir = path.join(fakeProject, 'vendor', 'llama');
    populateFakeLlamaDir(bundledDir);
    r = resolveLlamaServerPath(fakeProject);
    assert.equal(r.source, 'bundled');
    assert.equal(r.exists, true);
    assert.equal(r.path, path.join(bundledDir, LLAMA_BIN_NAME));

    // 4. Explicit SPID3R_LLAMA_SERVER wins even when missing (preserves Phase 13 spawn tests)
    const missingEnv = path.join(tmp, 'explicit-missing.exe');
    process.env.SPID3R_LLAMA_SERVER = missingEnv;
    r = resolveLlamaServerPath(fakeProject);
    assert.equal(r.source, 'env');
    assert.equal(r.exists, false);
    assert.equal(r.path, missingEnv);
    delete process.env.SPID3R_LLAMA_SERVER;
  });

  // Build a real .zip fixture containing a nested folder + required DLLs + unused CLI .exe
  const zipSrcRoot = path.join(tmp, 'zip-src', 'llama-b12977');
  populateFakeLlamaDir(zipSrcRoot, { includeCliExtras: true });
  const zipFile = path.join(tmp, 'llama-fixture.zip');
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${zipSrcRoot}' -DestinationPath '${zipFile}' -Force`,
      ],
      { windowsHide: true }
    );
  } else {
    execFileSync('zip', ['-rq', zipFile, '.'], { cwd: path.join(tmp, 'zip-src') });
  }
  const zipBytes = fs.readFileSync(zipFile);
  const zipSha = createHash('sha256').update(zipBytes).digest('hex');

  const tgzFile = path.join(tmp, 'llama-fixture.tar.gz');
  execFileSync('tar', ['-czf', 'llama-fixture.tar.gz', '-C', 'zip-src', 'llama-b12977'], {
    cwd: tmp,
    windowsHide: true,
  });
  const tgzBytes = fs.readFileSync(tgzFile);
  const tgzSha = createHash('sha256').update(tgzBytes).digest('hex');

  let hits = 0;
  server = http.createServer((req, res) => {
    if (req.url === '/llama.zip') {
      hits += 1;
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': String(zipBytes.length),
      });
      res.end(zipBytes);
      return;
    }
    if (req.url === '/llama.tar.gz') {
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(tgzBytes.length),
      });
      res.end(tgzBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const badManifest = path.join(tmp, 'manifest-bad.json');
  fs.writeFileSync(
    badManifest,
    JSON.stringify({
      runtime: {
        backend: 'llama-server',
        build: 'test-bad',
        source: `http://127.0.0.1:${port}/llama.zip`,
        sha256: '0'.repeat(64),
      },
      models: [],
    })
  );

  await runTest('ensureLlamaEngine rejects SHA-256 mismatch without leaving partial files', async () => {
    const dest = path.join(tmp, 'bad-target');
    await assert.rejects(
      () => ensureLlamaEngine({ targetDir: dest, manifestPath: badManifest }),
      /SHA-256 mismatch/
    );
    assert.equal(fs.existsSync(dest), false);
  });

  const goodManifest = path.join(tmp, 'manifest-good.json');
  fs.writeFileSync(
    goodManifest,
    JSON.stringify({
      runtime: {
        backend: 'llama-server',
        build: 'test-good',
        source: `http://127.0.0.1:${port}/llama.zip`,
        sha256: zipSha,
      },
      models: [],
    })
  );

  await runTest('ensureLlamaEngine downloads, verifies, filters CLI bloat, and deduplicates concurrent calls', async () => {
    const dest = path.join(tmp, 'managed-out', 'llama');
    hits = 0;
    const [a, b] = await Promise.all([
      ensureLlamaEngine({ targetDir: dest, manifestPath: goodManifest, serverOnly: true }),
      ensureLlamaEngine({ targetDir: dest, manifestPath: goodManifest, serverOnly: true }),
    ]);
    assert.equal(hits, 1, 'concurrent calls must share one download');
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(isLlamaDirValid(dest), true);
    assert.equal(fs.existsSync(path.join(dest, SAMPLE_LIB)), true);
    assert.equal(fs.existsSync(path.join(dest, 'LICENSE-LLVM-OpenMP')), true);
    assert.equal(fs.existsSync(path.join(dest, UNUSED_CLI)), false, 'unused CLI binary should be excluded');

    // Subsequent call should be an instant idempotent no-op
    const c = await ensureLlamaEngine({ targetDir: dest, manifestPath: goodManifest, serverOnly: true });
    assert.equal(c.alreadyInstalled, true);
    assert.equal(hits, 1);
  });

  const tgzManifest = path.join(tmp, 'manifest-tgz.json');
  fs.writeFileSync(
    tgzManifest,
    JSON.stringify({
      runtime: {
        backend: 'llama-server',
        build: 'test-tgz',
        source: `http://127.0.0.1:${port}/llama.tar.gz`,
        archive: 'tar.gz',
        sha256: tgzSha,
      },
      models: [],
    })
  );

  await runTest('ensureLlamaEngine extracts .tar.gz archives and verifies SHA-256', async () => {
    const dest = path.join(tmp, 'managed-tgz', 'llama');
    const r = await ensureLlamaEngine({ targetDir: dest, manifestPath: tgzManifest, serverOnly: true });
    assert.equal(r.ok, true);
    assert.equal(isLlamaDirValid(dest), true);
  });

  console.log(`\nllama-installer: ${passed} passed, 0 failed`);
} finally {
  if (savedEnv.SPID3R_LLAMA_SERVER === undefined) delete process.env.SPID3R_LLAMA_SERVER;
  else process.env.SPID3R_LLAMA_SERVER = savedEnv.SPID3R_LLAMA_SERVER;
  if (savedEnv.SPID3R_DATA_DIR === undefined) delete process.env.SPID3R_DATA_DIR;
  else process.env.SPID3R_DATA_DIR = savedEnv.SPID3R_DATA_DIR;
  if (server) server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
