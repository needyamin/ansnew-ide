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
const LOCAL_CONFIG = path.join(__dirname, 'config.local.json');

const DEFAULTS = {
  /** Inline-completion generation cap (§5A: 64–128 tokens). */
  maxTokensCompletion: 96,
  /** Chat generation cap. */
  maxTokensChat: 1024,
  /**
   * Code-producing assistant tasks (generate / refactor). 512 was too small to
   * hold a single non-trivial function, so replies were cut mid-body and then
   * thrown away by parse-validation. Continuation covers the rest, but a
   * budget that fits the answer is cheaper than stitching one together.
   */
  maxTokensCode: 2048,
  /**
   * Explanation and diagnosis. 320 tokens is about 250 words — a "what does
   * this file do" answer needs more than that, and the reply was being cut
   * mid-sentence by a budget sized for a one-line diagnosis. 2,048 is roughly
   * 1,500 words, which no honest explanation of one file needs to exceed.
   */
  maxTokensExplain: 2048,
  /**
   * How many times a reply that hit its token cap may be resumed before the
   * loop gives up and returns what it has. Each round costs a full prefill, so
   * this is a latency ceiling as much as a safety one.
   */
  maxContinuations: 6,
  /** Total characters a single reply may reach across all continuations. */
  continuationBudgetChars: 12000,
  /** Completion debounce hint for the renderer (§10: 300 ms). */
  debounceMs: 300,
  /** llama-server thread count; null = hardware.js decides. */
  threads: null,
  /**
   * Context-window tokens passed to the server. 8,192 was the Phase-2 default;
   * doubled here because a code prompt is mostly file content and the old
   * window forced a 6 KB slice of any real file. It is bounded by KV-cache RAM,
   * not by preference — this machine has ~4 GB free with the 9B model resident,
   * so 16 K is the safe ceiling without swapping.
   */
  contextTokens: 16384,
  /** Idle minutes before the inference server is stopped (§8). */
  idleStopMinutes: 10,
  /** Crash-restart attempts before giving up. */
  restartLimit: 3,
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
   */
  chatModelId: null,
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
 * Persists a partial override (e.g. `{ chatModelId: 'ternary-bonsai-2-9b-q2_0' }`)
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
  resetConfigCache();
  return getConfig();
}
