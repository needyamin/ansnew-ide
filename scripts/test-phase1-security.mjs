#!/usr/bin/env node
/**
 * Phase 1 Remediation Verification Suite.
 *
 * Tests every security, bridge-stability, archive-safety, secret-redaction,
 * and data-safety fix implemented in Phase 1 against an isolated bridge +
 * module unit checks.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';

const ROOT = process.cwd();
const HOST = '127.0.0.1';

let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Builds a minimal valid uncompressed or deflate `.zip` buffer for ZipSlip / safe extraction tests. */
function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const compressed = e.deflate ? deflateRawSync(raw) : raw;
    const method = e.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    localParts.push(local, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(e.symlink ? (0o120777 << 16) >>> 0 : 0, 38);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-p1-'));

try {
  // --------------------------------------------------- 1. Archive ZipSlip + Zip
  console.log('\n[1] Archive ZipSlip pre-check & pure-Node .zip extraction');
  const { extractArchiveSafely, extractZipSafe } = await import('../server/archive-utils.js');
  const zipStage = path.join(TMP, 'zip-stage');
  fs.mkdirSync(zipStage, { recursive: true });

  const evilZipPath = path.join(zipStage, 'evil.zip');
  fs.writeFileSync(evilZipPath, buildZip([
    { name: 'safe.txt', data: 'ok' },
    { name: '../escaped.txt', data: 'pwned' },
  ]));
  const evilExtractDir = path.join(zipStage, 'evil-out');
  let zipSlipErr = null;
  try {
    await extractZipSafe(evilZipPath, evilExtractDir);
  } catch (err) {
    zipSlipErr = err;
  }
  check('ZipSlip traversal archive is rejected upfront', /traversal/i.test(zipSlipErr?.message || ''));
  check('ZipSlip safe.txt was NOT written before rejection', !fs.existsSync(path.join(evilExtractDir, 'safe.txt')));
  check('ZipSlip ../escaped.txt was NOT written outside target', !fs.existsSync(path.join(zipStage, 'escaped.txt')));

  const goodZipPath = path.join(zipStage, 'good.zip');
  fs.writeFileSync(goodZipPath, buildZip([
    { name: 'pkg/hello.txt', data: 'hello deflate zip!', deflate: true },
  ]));
  const goodOut = path.join(zipStage, 'good-out');
  await extractArchiveSafely({ stagingDir: zipStage, archiveName: 'good.zip', extractedDir: goodOut });
  check(
    'Pure-Node .zip extraction works cleanly',
    fs.readFileSync(path.join(goodOut, 'pkg', 'hello.txt'), 'utf8') === 'hello deflate zip!'
  );

  // ------------------------------------------------ 2. Storage case-insensitive
  console.log('\n[2] Storage case-insensitive same-path preservation');
  const { moveDirContents, sameCanonicalPath } = await import('../server/storage-manager.js');
  const caseDir = path.join(TMP, 'CaseFolder');
  fs.mkdirSync(caseDir, { recursive: true });
  fs.writeFileSync(path.join(caseDir, 'keep.gguf'), 'weights-data');
  if (process.platform === 'win32') {
    const lowerVariant = path.join(TMP, 'casefolder');
    check('sameCanonicalPath matches Windows casing differences', sameCanonicalPath(caseDir, lowerVariant));
    await moveDirContents(caseDir, lowerVariant);
    check('moveDirContents preserves data on Windows same-path casing variant', fs.readFileSync(path.join(caseDir, 'keep.gguf'), 'utf8') === 'weights-data');
  } else {
    check('sameCanonicalPath matches identical paths', sameCanonicalPath(caseDir, caseDir));
  }

  // ------------------------------------------------ 3. Secret redaction
  console.log('\n[3] Custom provider URL secret redaction');
  const cfgPath = path.join(TMP, 'ai-cfg.json');
  fs.writeFileSync(cfgPath, '{}');
  process.env.SPID3R_AI_CONFIG = cfgPath;
  const { saveProvider, publicProviders, remoteModelInfo, listProviders } = await import('../server/ai/providers.js');
  saveProvider({
    label: 'Azure-like',
    baseUrl: 'https://example.azure.com/v1?api-version=2024-02-01&api-key=SUPERSECRET999',
    apiKey: 'sk-1234567890',
    model: 'gpt-4o',
  });
  const pub = publicProviders()[0];
  const rem = remoteModelInfo(listProviders()[0]);
  check('publicProvider masks query-string api-key while keeping api-version', pub.baseUrl.includes('api-version=2024-02-01') && !pub.baseUrl.includes('SUPERSECRET999'));
  check('remoteModelInfo masks query-string api-key', !rem.baseUrl.includes('SUPERSECRET999'));

  // ------------------------------------------------ 4. Bridge HTTP/WS hardening
  console.log('\n[4] Live bridge Phase 1 security & HTTP contracts');
  const WORKSPACE = path.join(TMP, 'ws');
  fs.mkdirSync(path.join(WORKSPACE, '.git', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'app', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE, 'sub', '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  fs.writeFileSync(path.join(WORKSPACE, 'hello.matrix'), 'fn main() {}\n');

  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, HOST, () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });

  const child = spawn(process.execPath, ['server/bridge.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(port),
      SPID3R_WORKSPACE: WORKSPACE,
      SPID3R_AI_CONFIG: cfgPath,
      SPID3R_NO_WARM: '1',
      SPID3R_NO_BROWSER: '1',
    },
  });

  const base = `http://${HOST}:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${base}/api/info`);
      if (r.ok) { ready = true; break; }
    } catch {}
    await sleep(150);
  }
  assert.equal(ready, true, 'bridge started');

  try {
    // Raw TCP Host header tests (Node fetch overrides Host)
    const rawHttp = (hostHeader) => new Promise((resolve) => {
      const sock = net.connect(port, HOST, () => {
        sock.write(`GET /api/info HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      sock.on('data', (c) => { data += c.toString(); });
      sock.on('end', () => resolve(data));
      sock.on('error', () => resolve(''));
    });
    const evilHostRes = await rawHttp(`[::1].evil.com:${port}`);
    const upperHostRes = await rawHttp(`LOCALHOST:${port}`);
    const v6HostRes = await rawHttp(`[::1]:${port}`);
    check('Host: [::1].evil.com rejected with 403', evilHostRes.startsWith('HTTP/1.1 403'));
    check('Host: LOCALHOST allowed with 200', upperHostRes.startsWith('HTTP/1.1 200'));
    check('Host: [::1] allowed with 200', v6HostRes.startsWith('HTTP/1.1 200'));

    // Malformed WS upgrade must not crash bridge
    await new Promise((resolve) => {
      const sock = net.connect(port, HOST, () => {
        sock.write(`GET http://[invalid HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
      });
      sock.on('end', resolve);
      sock.on('error', resolve);
      setTimeout(resolve, 1000);
    });
    const afterBadUpgrade = await fetch(`${base}/api/info`);
    check('Malformed WS upgrade URL does not crash bridge', afterBadUpgrade.status === 200);

    // Windows case + nested .git / node_modules write denials
    for (const badPath of ['.GIT/hooks/pre-commit', 'NODE_MODULES/pwn.js', 'app/node_modules/pwn.js', 'sub/.git/hooks/pre-commit']) {
      const r = await fetch(`${base}/api/fs/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: badPath, content: 'x' }),
      });
      check(`Blocked write to ${badPath} (HTTP 403)`, r.status === 403, `status=${r.status}`);
    }

    // /api/fs/read status codes (403 traversal, 404 missing, 400 dir, 415 binary)
    const travRes = await fetch(`${base}/api/fs/read?path=${encodeURIComponent('../outside.txt')}`);
    const missRes = await fetch(`${base}/api/fs/read?path=${encodeURIComponent('missing.txt')}`);
    const dirRes = await fetch(`${base}/api/fs/read?path=${encodeURIComponent('app')}`);
    const binRes = await fetch(`${base}/api/fs/read?path=${encodeURIComponent('bin.dat')}`);
    check('/api/fs/read traversal -> 403', travRes.status === 403, `status=${travRes.status}`);
    check('/api/fs/read missing -> 404', missRes.status === 404, `status=${missRes.status}`);
    check('/api/fs/read directory -> 400', dirRes.status === 400, `status=${dirRes.status}`);
    check('/api/fs/read binary file -> 415', binRes.status === 415, `status=${binRes.status}`);

    // Missing JSON body on /api/fs/write -> 400 cleanly
    const noBodyRes = await fetch(`${base}/api/fs/write`, { method: 'POST' });
    check('/api/fs/write with no body returns HTTP 400', noBodyRes.status === 400, `status=${noBodyRes.status}`);

    // /api/ai/patch failed patch -> HTTP 422
    const patchFail = await fetch(`${base}/api/ai/patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseline: 'fn main() {}', proposed: '<<<SEARCH\nnot found\n===\nx\n>>>' }),
    });
    const patchJson = await patchFail.json();
    check('/api/ai/patch failure returns HTTP 422 with ok=false', patchFail.status === 422 && patchJson.ok === false, `status=${patchFail.status}`);

    // /api/ai/status exposes pool
    const aiStatus = await (await fetch(`${base}/api/ai/status`)).json();
    check('/api/ai/status exposes pool status', Boolean(aiStatus.pool && typeof aiStatus.pool === 'object'));

    // Empty upload -> HTTP 400 (streamUploadToFile)
    const emptyUpload = await fetch(`${base}/api/ecosystem/sdk/upload?id=appstudio&filename=test.tar.gz`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(0),
    });
    check('Empty streaming SDK upload returns HTTP 400', emptyUpload.status === 400, `status=${emptyUpload.status}`);

    // Project collision guard (409 without deleting existing files)
    const projSlug = `p1-collide-${Date.now()}`;
    const projDir = path.join(ROOT, 'projects', projSlug);
    try {
      const c1 = await fetch(`${base}/api/ecosystem/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'blank', name: projSlug }),
      });
      check('First ecosystem create succeeds (200)', c1.status === 200);
      fs.writeFileSync(path.join(projDir, 'USER_CODE.txt'), 'precious');
      const c2 = await fetch(`${base}/api/ecosystem/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'blank', name: projSlug }),
      });
      check('Duplicate ecosystem create returns 409 conflict', c2.status === 409, `status=${c2.status}`);
      check('Existing project USER_CODE.txt preserved', fs.readFileSync(path.join(projDir, 'USER_CODE.txt'), 'utf8') === 'precious');
    } finally {
      await fetch(`${base}/api/ecosystem/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'default' }),
      }).catch(() => {});
      fs.rmSync(projDir, { recursive: true, force: true });
    }
  } finally {
    child.kill();
    await sleep(250);
  }
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}
}

console.log(`\nPhase 1 verification: ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
