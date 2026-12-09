/**
 * Memory-gate arithmetic — canLoadModel.
 *
 * Pure unit tests: the `ok` field depends on live os.freemem(), so it is only
 * checked for self-consistency, never for a hardcoded verdict. The arithmetic
 * fields are exact.
 *
 * Run: node scripts/phase11/run.mjs
 */
import { test, eq, ok } from './harness.mjs';
import { canLoadModel, KV_MARGIN } from '../../server/ai/hardware.js';

export function runHardwareTests() {
  console.log('hardware: memory gate');

  test('default path gates on file size plus the KV margin (unchanged behavior)', () => {
    const bytes = 2556640128; // ternary-bonsai Q2_0
    const r = canLoadModel(bytes);
    eq(r.requiredBytes, Math.round(bytes * (1 + KV_MARGIN)), 'required = file × (1 + margin)');
    eq(r.kvMarginBytes, r.requiredBytes - bytes, 'margin is the delta over the file');
    eq(r.ramOverride, false, 'no override flag on the default path');
  });

  test('ramBytes override replaces the KV-margin arithmetic, not stacks on it', () => {
    const bytes = 17665334432; // qwen3-coder 30B-A3B UD-Q4_K_XL
    const ramBytes = 18000000000; // colibri catalog ram_good_gb=18
    const r = canLoadModel(bytes, ramBytes);
    eq(r.requiredBytes, 18000000000, 'override is the exact published RAM profile');
    eq(r.kvMarginBytes, 0, 'no margin stacked on the override');
    eq(r.ramOverride, true, 'override flag set so the refusal message can say which basis was used');
  });

  test('override must be smaller than the flat file×1.25 gate for the 30B MoE', () => {
    // The whole point of the override: the mmap'd-experts model would be
    // refused forever under the default gate (~22.1 GB) while colibri
    // publishes 18 GB as the good profile.
    const bytes = 17665334432;
    const flat = canLoadModel(bytes).requiredBytes;
    const over = canLoadModel(bytes, 18000000000).requiredBytes;
    ok(over < flat, `override (${over}) should undercut the flat gate (${flat})`);
  });

  test('ok is exactly `required < free` regardless of machine state', () => {
    const r = canLoadModel(1024, null);
    eq(r.ok, r.requiredBytes < r.freeBytes, 'self-consistent verdict on the default path');
    const r2 = canLoadModel(1024, 512);
    eq(r2.ok, r2.requiredBytes < r2.freeBytes, 'self-consistent verdict on the override path');
  });
}
