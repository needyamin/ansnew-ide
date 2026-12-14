/**
 * Inline ghost-text completion provider — plan.md §5A / §10 / Phase 5.
 *
 * Wires the editor's keystrokes to the AI runtime:
 *   - 300 ms debounce after typing (§10), superseded calls dropped
 *   - sends the LIVE buffer + cursor offset; the bridge builds the §9 context,
 *     applies same-file preemption, and parse-validates the suggestion before
 *     it is ever shown (§5A)
 *   - accepts via Monaco's built-in Tab / dismisses with Esc (native UX)
 *
 * Suggestions are one logical block: we cut the raw generation at the first
 * blank line and re-trim, which keeps ghost text short and rejection cheap.
 * The full generation still exists server-side; cutting here only trims what
 * is displayed.
 */
import * as monaco from 'monaco-editor';
import type { AiClient } from './ai';
import { uriToPath } from './uri';

const DEBOUNCE_MS = 300;
const FIM_PREF_KEY = 'spid3r.ai.fimEnabled';
let registered = false;
let enabled = true;

try {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem(FIM_PREF_KEY);
    if (saved === '0' || saved === 'false') enabled = false;
  }
} catch {
  /* storage unavailable */
}

export function isInlineCompletionEnabled(): boolean {
  return enabled;
}

// ---------------------------------------------------------- §10 telemetry
//
// Phase 5 deferred the acceptance question ("is the completion model any
// good?") because Monaco had no clean accept hook. It does: the provider has
// `handleItemDidShow`, and an editor action with the `inlineSuggestionVisible`
// precondition can own Tab without stealing plain indentation. Counters
// persist in localStorage — acceptance rate is only meaningful across a
// session's worth of use, not per-boot.

const TELEMETRY_KEY = 'spid3r.ai.telemetry';

interface Telemetry {
  shown: number;
  accepted: number;
  partialAccepted: number;
}

const ZERO: Telemetry = { shown: 0, accepted: 0, partialAccepted: 0 };

function loadTelemetry(): Telemetry {
  try {
    const raw = localStorage.getItem(TELEMETRY_KEY);
    if (!raw) return { ...ZERO };
    const parsed = JSON.parse(raw);
    return {
      shown: Number(parsed.shown) || 0,
      accepted: Number(parsed.accepted) || 0,
      partialAccepted: Number(parsed.partialAccepted) || 0,
    };
  } catch {
    return { ...ZERO };
  }
}

let telemetry = typeof localStorage !== 'undefined' ? loadTelemetry() : { ...ZERO };

function persistTelemetry() {
  try {
    localStorage.setItem(TELEMETRY_KEY, JSON.stringify(telemetry));
  } catch {
    /* storage unavailable — counters degrade to per-session */
  }
}

export function getAiAcceptanceTelemetry(): Telemetry {
  return { ...telemetry };
}

export function setInlineCompletionEnabled(value: boolean, persist = false): void {
  enabled = value;
  if (persist) {
    try {
      localStorage.setItem(FIM_PREF_KEY, value ? '1' : '0');
    } catch {
      /* storage unavailable */
    }
  }
}

export function registerSpid3rInlineCompletion(
  monacoInstance: typeof monaco,
  language: string,
  getClient: () => AiClient | null
): void {
  if (registered) return;
  registered = true;

  let sequence = 0;

  monacoInstance.languages.registerInlineCompletionsProvider(language, {
    async provideInlineCompletions(model, position, _context, token) {
      if (!enabled || token.isCancellationRequested) return { items: [] };

      const client = getClient();
      if (!client) return { items: [] };

      const text = model.getValue();
      if (text.length === 0) return { items: [] };
      const offset = model.getOffsetAt(position);
      const path = uriToPath(model.uri.toString());

      // Debounce: wait for the pause, then bail immediately if Monaco cancels.
      const myCall = ++sequence;
      const ac = new AbortController();
      const disp = token.onCancellationRequested(() => ac.abort());
      try {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, DEBOUNCE_MS);
          ac.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        if (myCall !== sequence || token.isCancellationRequested || ac.signal.aborted) {
          return { items: [] };
        }

        let result;
        try {
          result = await client.completeAsync(
            { text, cursorOffset: offset, fileKey: path, maxTokens: 96 },
            ac.signal
          );
        } catch {
          return { items: [] };
        }
        if (token.isCancellationRequested || ac.signal.aborted || myCall !== sequence) {
          return { items: [] };
        }

      // Not parse-valid (server-side check) or nothing useful generated.
      if (!result.valid || !result.text || result.text.trim().length === 0) return { items: [] };

      // Show one logical block: end at the first blank line, trim trailing
      // whitespace. A suggestion the user must reject twice is a bad default.
      let insert = result.text.replace(/\r\n/g, '\n');
      const blank = insert.indexOf('\n\n');
      if (blank !== -1) insert = insert.slice(0, blank);
      insert = insert.replace(/\s+$/, '');
      if (!insert) return { items: [] };

      return {
        items: [
          {
            insertText: insert,
            range: new monacoInstance.Range(position.lineNumber, position.column, position.lineNumber, position.column),
          },
        ],
        enableForwardStability: true,
      };
      } finally {
        disp.dispose();
      }
    },

    handleItemDidShow() {
      // The item is on screen — the only truthful moment to count "shown".
      telemetry.shown += 1;
      persistTelemetry();
    },

    handlePartialAccept() {
      // The user kept part of the suggestion before it disappeared.
      telemetry.partialAccepted += 1;
      persistTelemetry();
    },

    freeInlineCompletions() {
      /* The server preempts same-file requests itself; nothing to free. */
    },
  });
}

/**
 * The custom accept command (Phase 9). Registered per editor with the
 * `inlineSuggestionVisible` precondition: Tab reaches this only when ghost
 * text is showing, so plain indentation keeps its default binding.
 */
export function recordSuggestionAccepted(): void {
  telemetry.accepted += 1;
  persistTelemetry();
}
