/**
 * AI hardware configuration — plan.md §8 / §14 Phase 7.
 *
 * CPU-first: the reference machine has no usable discrete GPU, and the bundled
 * llama.cpp build has no GPU backend at all [verified 2026-12-09 — `vendor/
 * llama` contains `ggml-cpu-*.dll` and no cuda/vulkan/metal/hip/sycl library].
 * So the only detection that matters in v1 is cores, threads and memory.
 */
import os from 'node:os';

/**
 * llama-server thread count.
 *
 * Measured, not assumed [Phase 7 sweep, 2026-12-09, Ultra 7 265K, 20 logical
 * cores, Qwen2.5-Coder 1.5B Q4_K_M, ctx 8192, 2 reps per value]:
 *
 *   threads  TTFB 512/1K      generation 512/1K
 *     4      1000 / 1888 ms    34.5 / 34.8 tok/s
 *     6       689 / 1298 ms    44.1 / 41.3 tok/s
 *     8       570 / 1037 ms    47.8 / 44.3 tok/s
 *    10       521 /  999 ms    49.2 / 45.1 tok/s
 *    12       498 /  906 ms    51.0 / 47.1 tok/s
 *    14       491 /  911 ms    52.6 / 46.2 tok/s
 *    16       473 /  860 ms    49.3 / 49.7 tok/s
 *    20       440 /  832 ms    51.6 / 48.9 tok/s
 *
 * Everything past 12 threads is inside measurement noise; 20 (all logical
 * cores) is marginally the fastest and is also the one choice plan §8 forbids:
 * "Never consume all system memory or CPU." This returns 16 — the measured
 * plateau with four threads left for the editor, the bridge and the LSP.
 */
export function defaultThreads() {
  const logical = os.cpus().length;
  return Math.min(16, Math.max(4, logical - 4));
}

/** Free system memory in bytes (best effort). */
export function freeMemoryBytes() {
  return os.freemem();
}

export function totalMemoryBytes() {
  return os.totalmem();
}

/**
 * KV/working-set margin over the weight file.
 *
 * Not a formula over n_layer/n_kv_heads — the manifest does not carry those,
 * and inventing them would be worse than a documented constant. At 8 K context
 * the measured RSS for the 1.07 GB Qwen model is ~1.35 GB, i.e. ~1.26×, so 25%
 * is the honest margin. Re-measure if the context window changes.
 */
export const KV_MARGIN = 0.25;

/**
 * Whether a model of `bytes` can be loaded given current free memory.
 * Deliberately conservative: require the file size plus the KV margin to fit in
 * free memory, or refuse with the numbers surfaced to the UI rather than dying
 * obscurely (plan §8).
 *
 * `ramBytes` overrides the size basis for an entry whose RAM profile is not the
 * file size — a model whose weights are memory-mapped is paged on demand, so a
 * flat file×1.25 would refuse models that run fine. The override is the
 * published total RAM need and *replaces* the KV-margin arithmetic rather than
 * stacking on it. The single bundled model does not use it; the parameter stays
 * because the manifest schema allows a future entry to.
 */
export function canLoadModel(bytes, ramBytes = null) {
  const free = freeMemoryBytes();
  const basis = Math.round(ramBytes ?? bytes);
  const required = ramBytes == null ? Math.round(bytes * (1 + KV_MARGIN)) : basis;
  return {
    ok: required < free,
    requiredBytes: required,
    kvMarginBytes: required - basis,
    freeBytes: free,
    ramOverride: ramBytes != null,
  };
}

export function hardwareInfo() {
  return {
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model ?? 'unknown',
    logicalCores: os.cpus().length,
    threads: defaultThreads(),
    totalMemoryBytes: totalMemoryBytes(),
    freeMemoryBytes: freeMemoryBytes(),
    /**
     * Reported as a fact about the *bundled binary*, not about the machine:
     * the CPU-only llama.cpp build ships in v1, so no GPU backend can be used
     * even where the hardware exists. Claiming otherwise would be the kind of
     * unverified promise plan §8 forbids.
     */
    backend: 'cpu',
    gpu: 'none usable — bundled llama.cpp build is CPU-only (plan §8 R4)',
  };
}

/**
 * Picks the best default local AI model for the current PC's RAM & CPU cores,
 * or recommends turning Local AI off by default on underpowered machines.
 */
export function recommendLocalAi(models = [], hw = hardwareInfo()) {
  const totalRamBytes = Number(hw?.totalMemoryBytes) || 0;
  const totalRamGB = Math.round((totalRamBytes / 1024 ** 3) * 10) / 10;
  const logicalCores = Number(hw?.logicalCores) || 0;

  const minReqForModel = (m) => {
    const id = String(m?.id || '').toLowerCase();
    const bytes = Number(m?.bytes ?? m?.manifestBytes ?? 0);
    if (id.includes('7b') || bytes > 3.2e9) return { minRamGB: 16, minCores: 8 };
    if (id.includes('9b') || id.includes('bonsai') || bytes > 1.8e9) return { minRamGB: 12, minCores: 6 };
    return { minRamGB: 6, minCores: 4 };
  };

  let tier = 'unsupported';
  let supported = true;
  let defaultEnabled = true;

  if (totalRamGB < 6 || logicalCores < 4) {
    tier = 'unsupported';
    supported = false;
    defaultEnabled = false;
  } else if (totalRamGB < 12 || logicalCores < 6) {
    tier = 'light';
  } else if (totalRamGB < 16 || logicalCores < 8) {
    tier = 'balanced';
  } else {
    tier = 'performance';
  }

  const chatModels = (Array.isArray(models) ? models : []).filter((m) => {
    if (!m || m.backend === 'remote') return false;
    const tasks = m.tasks ?? [m.task];
    return tasks.includes('chat');
  });

  let recommendedModelId = null;
  if (supported && chatModels.length > 0) {
    const findBy = (pred) => chatModels.find(pred)?.id ?? null;
    if (tier === 'performance') {
      recommendedModelId =
        findBy((m) => String(m.id).includes('7b')) ??
        findBy((m) => String(m.id).includes('bonsai') || String(m.id).includes('9b')) ??
        chatModels[0].id;
    } else if (tier === 'balanced') {
      recommendedModelId =
        findBy((m) => String(m.id).includes('bonsai') || String(m.id).includes('9b')) ??
        findBy((m) => String(m.id).includes('1.5b')) ??
        chatModels[0].id;
    } else {
      recommendedModelId =
        findBy((m) => String(m.id).includes('1.5b')) ??
        chatModels.slice().sort((a, b) => Number(a.bytes ?? a.manifestBytes ?? 0) - Number(b.bytes ?? b.manifestBytes ?? 0))[0].id;
    }
  }

  const modelFits = {};
  for (const m of Array.isArray(models) ? models : []) {
    if (!m?.id || m.backend === 'remote') continue;
    const req = minReqForModel(m);
    if (totalRamGB < req.minRamGB || logicalCores < req.minCores) {
      modelFits[m.id] = 'heavy';
    } else if (m.id === recommendedModelId) {
      modelFits[m.id] = 'recommended';
    } else {
      modelFits[m.id] = 'compatible';
    }
  }

  const reason = !supported
    ? `This PC (${totalRamGB} GB RAM, ${logicalCores} threads) is below the 6 GB RAM / 4 threads minimum for smooth local AI. Local AI is turned off by default so the IDE stays fast — add a cloud endpoint (+ API) or enable manually.`
    : tier === 'light'
      ? `Light profile (${totalRamGB} GB RAM, ${logicalCores} threads) — Qwen2.5 1.5B fits best without slowing your system.`
      : tier === 'balanced'
        ? `Balanced profile (${totalRamGB} GB RAM, ${logicalCores} threads) — Bonsai 9B gives high quality while keeping memory comfortable.`
        : `Performance profile (${totalRamGB} GB RAM, ${logicalCores} threads) — Qwen2.5 7B unlocks maximum local code & chat quality.`;

  return {
    supported,
    defaultEnabled,
    tier,
    recommendedModelId,
    reason,
    totalRamGB,
    logicalCores,
    modelFits,
  };
}
