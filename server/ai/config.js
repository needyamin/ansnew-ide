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
  maxTokensChat: 512,
  /** Code-producing assistant tasks (generate / refactor). */
  maxTokensCode: 512,
  /** Explanation and diagnosis — prose, short by design. */
  maxTokensExplain: 320,
  /** Completion debounce hint for the renderer (§10: 300 ms). */
  debounceMs: 300,
  /** llama-server thread count; null = hardware.js decides. */
  threads: null,
  /** Context-window tokens passed to the server. */
  contextTokens: 8192,
  /** Idle minutes before the inference server is stopped (§8). */
  idleStopMinutes: 10,
  /** Crash-restart attempts before giving up. */
  restartLimit: 3,
  /** Sampling temperature per task. */
  temperatureCompletion: 0.0,
  temperatureChat: 0.2,
  /** Code tasks sit between: some variation, but the compiler gates the result. */
  temperatureCode: 0.1,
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
