/**
 * Automated tests for server/ai/model-discovery.js
 *
 * Verifies:
 *   1. Cross-platform discovery roots for win32, darwin, and linux
 *   2. Bounded external .gguf scan + manifest filename/byte matching + active exclusion
 *   3. Adoption modes: 'link' (hardlink/copy), 'move' (rename), and 'use-in-place'
 *   4. Validation & safety guards against invalid paths, NUL bytes, non-.gguf, and overwrites
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  adoptDiscoveredModel,
  discoverExternalModels,
  getDiscoveryRoots,
} from '../server/ai/model-discovery.js';

let passed = 0;
async function runTest(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ansnew-discovery-test-'));

try {
  await runTest('getDiscoveryRoots covers Windows, macOS, and Linux standard locations', () => {
    const winRoots = getDiscoveryRoots({
      projectRoot: 'C:\\IDE',
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      homeDir: 'C:\\Users\\alice',
      extraDirs: ['D:\\CustomModels'],
    });
    assert.equal(winRoots[0].dir, 'D:\\CustomModels');
    assert.equal(winRoots[0].category, 'Custom Folder');
    assert.ok(winRoots.some((r) => r.dir.includes('ANSNEWIDE\\data\\models')));
    assert.ok(winRoots.some((r) => r.dir.includes('Spid3rIDE\\models')));
    assert.ok(winRoots.some((r) => r.dir.endsWith('Downloads')));
    assert.ok(winRoots.some((r) => r.dir.includes('.lmstudio\\models')));

    const macRoots = getDiscoveryRoots({
      projectRoot: '/opt/ansnew',
      platform: 'darwin',
      env: {},
      homeDir: '/Users/alice',
    });
    assert.ok(macRoots.some((r) => r.dir.includes('/Users/alice/Library/Application Support/ANSNEWIDE/data/models')));
    assert.ok(macRoots.some((r) => r.dir.includes('/Users/alice/Library/Application Support/Spid3rIDE/models')));
    assert.ok(macRoots.some((r) => r.dir === '/Users/alice/Downloads'));

    const linuxRoots = getDiscoveryRoots({
      projectRoot: '/opt/ansnew',
      platform: 'linux',
      env: { XDG_DATA_HOME: '/home/alice/.xdg-data' },
      homeDir: '/home/alice',
    });
    assert.ok(linuxRoots.some((r) => r.dir === '/home/alice/.xdg-data/ansnew-ide/models'));
    assert.ok(linuxRoots.some((r) => r.dir === '/home/alice/.xdg-data/spid3r-ide/models'));
    assert.ok(linuxRoots.some((r) => r.dir === '/home/alice/.cache/huggingface/hub'));
  });

  await runTest('discoverExternalModels finds external GGUFs, matches manifest, and skips active dir', async () => {
    const fakeHome = path.join(tmp, 'home');
    const projectRoot = path.join(tmp, 'proj');
    const activeDir = path.join(tmp, 'active-models');
    const downloadsDir = path.join(fakeHome, 'Downloads');
    const lmDir = path.join(fakeHome, '.lmstudio', 'models', 'Qwen');
    const gitSkipDir = path.join(downloadsDir, '.git');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.mkdirSync(lmDir, { recursive: true });
    fs.mkdirSync(gitSkipDir, { recursive: true });

    const manifestModels = [
      { id: 'qwen2.5-coder-1.5b-q4km', file: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf', bytes: 1117320768 },
      { id: 'qwen2.5-coder-7b-q4km', file: 'qwen2.5-coder-7b-instruct-q4_k_m.gguf', bytes: 42 },
    ];

    // Put a copy inside activeDir -> must NOT appear as candidate from activeDir, and same name externally -> alreadyInActive=true
    fs.writeFileSync(path.join(activeDir, 'already.gguf'), 'active-bytes', 'utf8');
    fs.writeFileSync(path.join(downloadsDir, 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf'), '1.5b-gguf-fixture', 'utf8');
    fs.writeFileSync(path.join(downloadsDir, 'partial.gguf.part'), 'ignore-me', 'utf8');
    fs.writeFileSync(path.join(gitSkipDir, 'secret.gguf'), 'ignore-git', 'utf8');
    // Match by byte size (42 bytes) even with custom filename
    fs.writeFileSync(path.join(lmDir, 'renamed-qwen-7b.gguf'), 'x'.repeat(42), 'utf8');

    const res = await discoverExternalModels({
      projectRoot,
      activeModelsDir: activeDir,
      manifestModels,
      extraDirs: [activeDir],
      homeDir: fakeHome,
      env: { LOCALAPPDATA: path.join(tmp, 'LocalAppData'), XDG_DATA_HOME: path.join(tmp, 'xdg') },
    });

    assert.equal(res.ok, true);
    assert.ok(!res.candidates.some((c) => c.fileName === 'already.gguf'));
    assert.ok(!res.candidates.some((c) => c.fileName === 'partial.gguf.part'));
    assert.ok(!res.candidates.some((c) => c.fileName === 'secret.gguf'));

    const c15 = res.candidates.find((c) => c.fileName === 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf');
    assert.ok(c15, 'expected 1.5B candidate from Downloads');
    assert.equal(c15.matchedModelId, 'qwen2.5-coder-1.5b-q4km');
    assert.equal(c15.exactNameMatch, true);
    assert.equal(c15.alreadyInActive, false);

    const c7 = res.candidates.find((c) => c.fileName === 'renamed-qwen-7b.gguf');
    assert.ok(c7, 'expected 7B candidate from LM Studio cache');
    assert.equal(c7.matchedModelId, 'qwen2.5-coder-7b-q4km');
    assert.equal(c7.exactSizeMatch, true);
  });

  await runTest('adoptDiscoveredModel supports link, move, use-in-place, and enforces safety guards', async () => {
    const extDir = path.join(tmp, 'external');
    const activeDir = path.join(tmp, 'target-active');
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(activeDir, { recursive: true });

    const manifestModels = [
      { id: 'qwen2.5-coder-1.5b-q4km', file: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf', bytes: 16 },
    ];

    const srcA = path.join(extDir, 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf');
    fs.writeFileSync(srcA, 'gguf-link-payload', 'utf8');

    // 1. Link mode
    const linkRes = await adoptDiscoveredModel({
      sourcePath: srcA,
      modelId: 'qwen2.5-coder-1.5b-q4km',
      mode: 'link',
      activeModelsDir: activeDir,
      manifestModels,
    });
    assert.equal(linkRes.ok, true);
    assert.ok(linkRes.transferMethod === 'hardlink' || linkRes.transferMethod === 'copy');
    assert.equal(fs.existsSync(srcA), true, 'source file should stay intact after link');
    assert.equal(fs.readFileSync(linkRes.targetPath, 'utf8'), 'gguf-link-payload');

    // Duplicate without overwrite must refuse
    await assert.rejects(
      () =>
        adoptDiscoveredModel({
          sourcePath: srcA,
          modelId: 'qwen2.5-coder-1.5b-q4km',
          mode: 'link',
          activeModelsDir: activeDir,
          manifestModels,
        }),
      /already exists/
    );

    // 2. Move mode
    const srcB = path.join(extDir, 'extra-model.gguf');
    fs.writeFileSync(srcB, 'gguf-move-payload', 'utf8');
    const moveRes = await adoptDiscoveredModel({
      sourcePath: srcB,
      mode: 'move',
      activeModelsDir: activeDir,
      manifestModels,
    });
    assert.equal(moveRes.ok, true);
    assert.equal(fs.existsSync(srcB), false, 'source file must be removed after move');
    assert.equal(fs.readFileSync(moveRes.targetPath, 'utf8'), 'gguf-move-payload');

    // 3. Use-in-place mode
    let relocatedTo = null;
    const inplaceRes = await adoptDiscoveredModel({
      sourcePath: srcA,
      mode: 'use-in-place',
      activeModelsDir: activeDir,
      relocateModelsDir: async (dir) => {
        relocatedTo = dir;
      },
    });
    assert.equal(inplaceRes.ok, true);
    assert.equal(inplaceRes.transferMethod, 'in-place');
    assert.equal(relocatedTo, extDir);

    // 4. Guards
    await assert.rejects(
      () => adoptDiscoveredModel({ sourcePath: 'relative.gguf', mode: 'link', activeModelsDir: activeDir }),
      /absolute path/
    );
    await assert.rejects(
      () => adoptDiscoveredModel({ sourcePath: `${srcA}\0bad`, mode: 'link', activeModelsDir: activeDir }),
      /NUL/
    );
    const nonGguf = path.join(extDir, 'notes.txt');
    fs.writeFileSync(nonGguf, 'not a model', 'utf8');
    await assert.rejects(
      () => adoptDiscoveredModel({ sourcePath: nonGguf, mode: 'link', activeModelsDir: activeDir }),
      /Only \.gguf/
    );
  });

  console.log(`\nmodel-discovery: ${passed} passed, 0 failed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
