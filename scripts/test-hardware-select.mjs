#!/usr/bin/env node
/**
 * Unit tests for hardware-aware AI model recommendation & auto-disable policy.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { recommendLocalAi } from '../server/ai/hardware.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const GB = 1024 ** 3;

async function main() {
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'models', 'manifests', 'models.json'), 'utf8'));
  const models = manifest.models;
  let passed = 0;
  const ok = (name) => {
    passed += 1;
    console.log(`  PASS  ${name}`);
  };

  // 1. 4 GB RAM / 2 threads -> unsupported, Local AI disabled by default
  const r4 = recommendLocalAi(models, { totalMemoryBytes: 4 * GB, logicalCores: 2 });
  assert.equal(r4.supported, false);
  assert.equal(r4.defaultEnabled, false);
  assert.equal(r4.tier, 'unsupported');
  assert.equal(r4.recommendedModelId, null);
  assert.equal(r4.modelFits['qwen2.5-coder-1.5b-q4km'], 'heavy');
  ok('4 GB / 2 threads disables Local AI by default');

  // 2. 8 GB RAM / 2 threads -> still below 4-thread floor -> unsupported
  const r8lowCpu = recommendLocalAi(models, { totalMemoryBytes: 8 * GB, logicalCores: 2 });
  assert.equal(r8lowCpu.supported, false);
  assert.equal(r8lowCpu.defaultEnabled, false);
  ok('8 GB / 2 threads disables Local AI when CPU threads < 4');

  // 3. 8 GB RAM / 4 threads -> light tier -> Qwen2.5 1.5B recommended, 7B & Bonsai heavy
  const r8 = recommendLocalAi(models, { totalMemoryBytes: 8 * GB, logicalCores: 4 });
  assert.equal(r8.supported, true);
  assert.equal(r8.defaultEnabled, true);
  assert.equal(r8.tier, 'light');
  assert.equal(r8.recommendedModelId, 'qwen2.5-coder-1.5b-q4km');
  assert.equal(r8.modelFits['qwen2.5-coder-1.5b-q4km'], 'recommended');
  assert.equal(r8.modelFits['ternary-bonsai-2-9b-q2_0'], 'heavy');
  assert.equal(r8.modelFits['qwen2.5-coder-7b-q4km'], 'heavy');
  ok('8 GB / 4 threads selects Qwen2.5 1.5B (light tier)');

  // 4. 12 GB RAM / 6 threads -> balanced tier -> Bonsai 9B recommended, 1.5B compatible, 7B heavy
  const r12 = recommendLocalAi(models, { totalMemoryBytes: 12 * GB, logicalCores: 6 });
  assert.equal(r12.supported, true);
  assert.equal(r12.defaultEnabled, true);
  assert.equal(r12.tier, 'balanced');
  assert.equal(r12.recommendedModelId, 'ternary-bonsai-2-9b-q2_0');
  assert.equal(r12.modelFits['ternary-bonsai-2-9b-q2_0'], 'recommended');
  assert.equal(r12.modelFits['qwen2.5-coder-1.5b-q4km'], 'compatible');
  assert.equal(r12.modelFits['qwen2.5-coder-7b-q4km'], 'heavy');
  ok('12 GB / 6 threads selects Bonsai 9B (balanced tier)');

  // 5. 32 GB RAM / 16 threads -> performance tier -> Qwen2.5 7B recommended, all compatible
  const r32 = recommendLocalAi(models, { totalMemoryBytes: 32 * GB, logicalCores: 16 });
  assert.equal(r32.supported, true);
  assert.equal(r32.defaultEnabled, true);
  assert.equal(r32.tier, 'performance');
  assert.equal(r32.recommendedModelId, 'qwen2.5-coder-7b-q4km');
  assert.equal(r32.modelFits['qwen2.5-coder-7b-q4km'], 'recommended');
  assert.equal(r32.modelFits['ternary-bonsai-2-9b-q2_0'], 'compatible');
  assert.equal(r32.modelFits['qwen2.5-coder-1.5b-q4km'], 'compatible');
  ok('32 GB / 16 threads selects Qwen2.5 7B (performance tier)');

  console.log(`\n[test:hardware] All ${passed} checks passed.`);
}

main().catch((err) => {
  console.error('[test:hardware] FAILED:', err);
  process.exit(1);
});
