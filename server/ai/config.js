/**
 * AI runtime configuration — plan.md §3 "Configuration" / Phase 3.
 *
 * Defaults are the values the plan names; a JSON file can override any of
 * them. Lookup order:
 *   1. server/ai/config.local.json   (gitignored — machine-specific)
 *   2. built-in defaults
 *
 * Deliberately tiny: this is not a settings system, it is one knob set with
 * one override file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/**
 * Overridable so a test can point at a throwaway file. Without it, any test
 * that saves a custom endpoint would rewrite the developer's real config —
 * including their API keys.
 */
const LOCAL_CONFIG = process.env.SPID3R_AI_CONFIG || path.join(__dirname, 'config.local.json');

const DEFAULTS = {
  /** Inline-completion generation cap (§5A: 64–128 tokens). */
  maxTokensCompletion: 96,
  /**
   * Chat generation cap. 1,024 cut ordinary answers mid-explanation; 4,096 is
   * roughly 3,000 words, which covers a real "review this file" or "walk me
   * through this design" turn in one round instead of stitching one from
   * continuations. Larger single rounds matter for quality, not just speed:
   * each continuation only re-reads the last 1,200 characters, so every seam
   * is a place the model can lose the thread.
   */
  maxTokensChat: 4096,
  /**
   * Code-producing assistant tasks (generate / refactor). 512 was too small to
   * hold a single non-trivial function, so replies were cut mid-body and then
   * thrown away by parse-validation. Continuation covers the rest, but a
   * budget that fits the answer is cheaper than stitching one together.
   */
  maxTokensCode: 4096,
  /**
   * Explanation and diagnosis. 320 tokens is about 250 words — a "what does
   * this file do" answer needs more than that, and the reply was being cut
   * mid-sentence by a budget sized for a one-line diagnosis.
   */
  maxTokensExplain: 4096,
  /**
   * How many times a reply that hit its token cap may be resumed before the
   * loop gives up and returns what it has. Each round costs a full prefill, so
   * this is a latency ceiling as much as a safety one.
   */
  maxContinuations: 8,
  /**
   * Total characters a single reply may reach across all continuations.
   * 12,000 (~3,000 tokens) was the real ceiling that made long tasks look
   * "cut off" even with continuations enabled; 48,000 is ~12,000 tokens, a few
   * thousand lines of code, and still fits the 32 K window alongside a prompt.
   * The loop stops earlier on any of: natural finish, `maxContinuations`, or a
   * round that adds nothing.
   */
  continuationBudgetChars: 48000,
  /** Completion debounce hint for the renderer (§10: 300 ms). */
  debounceMs: 300,
  /** llama-server thread count; null = hardware.js decides. */
  threads: null,
  /**
   * Context-window tokens passed to the server. 8,192 was the Phase-2 default
   * and forced a 6 KB slice of any real file; 32,768 is Qwen2.5-Coder-1.5B's
   * native window, so nothing is gained by asking for less. It is bounded by
   * KV-cache RAM: ~28 KB per token on this model, so 32 K costs ~900 MB
   * against ~220 MB at 8 K. The manifest entry wins over this value.
   */
  contextTokens: 32768,
  /** Idle minutes before the inference server is stopped (§8). */
  idleStopMinutes: 10,
  /** Crash-restart attempts before giving up. */
  restartLimit: 3,
  /**
   * How long a spawn → healthy → verified cycle may take, in ms.
   *
   * A ceiling, not a wait: the bundled 1.5 B model loads in ~1.3 s. The value
   * exists for the cold case — first read of 1.1 GB off a slow disk, with an
   * antivirus scanning every byte — where 60 s was not enough and the timeout
   * was reported as a broken model. Raise it on a machine that needs longer;
   * a timeout now names itself and its hint instead of looking like a crash.
   */
  startupTimeoutMs: 90000,
  /**
   * How many times a start may be attempted before the failure is reported.
   *
   * More than one only because a port can be stolen between the free-port scan
   * and the spawn, and that failure *is* different on the next port. Everything
   * else (corrupt weights, a missing DLL, a memory refusal) is not retryable
   * and is reported on the first attempt — retrying it three times was 90 s of
   * the same error.
   */
  startupAttempts: 3,
  /** Sampling temperature per task. */
  temperatureCompletion: 0.0,
  temperatureChat: 0.2,
  /**
   * Code tasks sit between: some variation, but the compiler gates the result.
   * Kept very low because an edit task is a lookup-and-quote operation, not a
   * creative one — measured, 0.1 was enough to move a small model onto a
   * neighbouring line it had no business touching.
   */
  temperatureCode: 0.05,
  /** GPU layers offloaded (`-ngl`); 0 uses CPU-only mode. */
  gpuLayers: 0,
  /**
   * One automatic repair round when the compiler rejects a generate/refactor
   * result with a structural error. Off costs a disabled card and a manual
   * "Fix with AI" click; on costs one extra generation, which is the price of
   * a card that can actually be applied. Set false on very slow machines.
   */
  autoRepair: true,
  /**
   * Preferred chat model id (null = manifest order). The chat-model switcher
   * persists the user's choice here so it survives restarts; code/FIM tasks are
   * unaffected — the completion model is picked by its own task list.
   *
   * A `custom:<slug>` value means "chat runs on a user-supplied endpoint"
   * (see providers.js) rather than on local weights.
   */
  chatModelId: null,
  /**
   * Auto-enable policy for Local AI: `null` = decide automatically from PC RAM & CPU cores
   * (`hardware.js:recommendLocalAi`), `true` = force enabled, `false` = disabled.
   */
  localAiEnabled: null,
  /**
   * User-supplied OpenAI-compatible endpoints. Owned by providers.js; declared
   * here so `getConfig()` always hands back an array, never undefined.
   */
  customProviders: [],
  /** Autonomous Dual-Master Orchestrator defaults (Phases 1–5 of ai_plan.html). */
  orchestrationProfile: 'max',
  poolMode: 'auto', // 'auto' | 'dual-hot' | 'phase-multiplexed'
  bestOfN: 3,
  maxHealAttempts: 4,
  architectModelId: 'ternary-bonsai-2-9b-q2_0',
  coderModelId: 'qwen2.5-coder-7b-q4km',
  bonsaiPromptBudgetTokens: 3600,
  qwenPromptBudgetTokens: 6500,
};

let cache = null;

export function getConfig() {
  if (cache) return cache;
  let overrides = {};
  try {
    overrides = JSON.parse(fs.readFileSync(LOCAL_CONFIG, 'utf8'));
  } catch {
    /* no override file — defaults are fine */
  }
  cache = { ...DEFAULTS, ...overrides };
  return cache;
}

/** Test hook. */
export function resetConfigCache() {
  cache = null;
}

/**
 * Persists a partial override (e.g. `{ chatModelId: 'custom:my-endpoint' }`)
 * into config.local.json — the same file the manual override flow already uses,
 * so nothing new is trusted at load time.
 */
export function setConfigOverride(patch) {
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(LOCAL_CONFIG, 'utf8'));
  } catch {
    /* no file yet */
  }
  const next = { ...current, ...patch };
  fs.writeFileSync(LOCAL_CONFIG, JSON.stringify(next, null, 2));
  // This file holds API keys in clear text. 0600 so another local account
  // cannot read them; on Windows this only touches the read-only bit, hence
  // best-effort rather than an assertion.
  try {
    fs.chmodSync(LOCAL_CONFIG, 0o600);
  } catch {
    /* a filesystem without POSIX modes */
  }
  resetConfigCache();
  return getConfig();
}
