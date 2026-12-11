/**
 * Continuation stitching — the pure half of the "reply hit its token cap"
 * repair in runtime.js.
 *
 * The runtime owns the loop (stream, notice `finish_reason: "length"`, ask
 * again). Everything here is about joining round N+1 onto round N so the
 * result reads as one answer instead of two:
 *
 *   - a model asked to continue usually re-emits the last line or two, so the
 *     repeated tail is cut at the seam;
 *   - a model that was inside a ``` block often opens a *new* block, which
 *     would nest one fence inside another, so that fence is dropped;
 *   - a reply still inside an open block at the end gets closed, otherwise
 *     extractCodeBlock() finds nothing and the caller reports "no code".
 *
 * Kept separate from the runtime because this is the part worth testing, and
 * testing it needs no model, no port and no child process.
 */

/** Characters of already-written text handed back to the model to continue from. */
export const CONTINUATION_TAIL_CHARS = 1200;
/** Window used to detect a continuation that repeats the tail it was given. */
export const OVERLAP_CHARS = 200;

export const tailOf = (s, n) => (s.length > n ? s.slice(-n) : s);

/** True when `s` ends inside a ``` fence that was never closed. */
export function insideOpenFence(s) {
  const fences = String(s ?? '').match(/```/g);
  return fences ? fences.length % 2 === 1 : false;
}

/**
 * Longest suffix of `prev` that is also a prefix of `next` — the repetition a
 * model emits when it restarts instead of continuing. Removing it is what keeps
 * the stitched output from carrying the same twenty lines twice.
 */
export function stripOverlap(prev, next, max = OVERLAP_CHARS) {
  const a = String(prev ?? '');
  const b = String(next ?? '');
  const limit = Math.min(max, a.length, b.length);
  for (let k = limit; k > 0; k -= 1) {
    if (a.slice(a.length - k) === b.slice(0, k)) return b.slice(k);
  }
  return b;
}

/**
 * Splices a continuation round onto the text already produced. Returns only the
 * characters to append — the caller keeps the prefix it already streamed.
 */
export function mergeContinuation(prev, next) {
  let add = stripOverlap(prev, next);
  if (insideOpenFence(prev)) {
    const reopenedFence = /^[ \t]*```[^\n]*\n?/.test(add);
    add = add.replace(/^[ \t]*```[^\n]*\n?/, '');
    add = add.replace(/\n?[ \t]*```[ \t]*$/, '');
    // The model opened a fresh block, so it meant to start on a new line. When
    // the cut left the previous round mid-line, restore that line break —
    // otherwise `function add(a, b) {` and `return a + b;` are glued together
    // into one invalid line.
    if (reopenedFence && add && !/\n$/.test(prev)) add = `\n${add}`;
  }
  return add;
}

/** Closes a fence left open at the end of a stitched reply. */
export function sealFence(text) {
  const body = String(text ?? '');
  return insideOpenFence(body) ? `${body}\n\`\`\`\n` : body;
}

/**
 * Detects a degenerate repetition loop — the failure mode a small model falls
 * into when it loses the thread: it emits the same line, or the same two-line
 * pair, until the token budget runs out.
 *
 * Symptom this exists for: a reply that "worked" (HTTP 200, tokens streamed,
 * a `done` frame) but whose second half is the same sentence forty times. The
 * pane used to present that as a successful answer, because nothing in the
 * pipeline looked at the shape of the text.
 *
 * @param {string} text
 * @param {{window?: number, maxCycle?: number, minRepeats?: number}} opts
 * @returns {{loop: boolean, cycle: number, repeats: number}}
 */
export function detectLoop(text, { window = 1600, maxCycle = 60, minRepeats = 6 } = {}) {
  const body = String(text ?? '');
  if (body.length < 120) return { loop: false, cycle: 0, repeats: 0 };
  const tail = body.slice(-window);
  for (let cycle = 1; cycle <= maxCycle; cycle += 1) {
    // A cycle must be at least a token-ish unit; a single repeated character is
    // handled below by the higher repeat threshold.
    const min = cycle <= 2 ? minRepeats * 6 : minRepeats;
    if (tail.length < cycle * min) continue;
    const piece = tail.slice(-cycle);
    if (!piece.trim()) continue;
    let repeats = 1;
    let at = tail.length - cycle * 2;
    while (at >= 0 && tail.slice(at, at + cycle) === piece) {
      repeats += 1;
      at -= cycle;
    }
    if (repeats >= min) return { loop: true, cycle, repeats };
  }
  return { loop: false, cycle: 0, repeats: 0 };
}

/**
 * Cuts a degenerate loop back to its first occurrence and says so.
 *
 * Cutting rather than failing is deliberate: everything before the loop is
 * usually the useful part, and the caller can still offer Continue. The marker
 * makes the truncation visible to the user instead of presenting a stutter as
 * a finished answer.
 */
export function cutLoop(text, opts = {}) {
  const body = String(text ?? '');
  const found = detectLoop(body, opts);
  if (!found.loop) return { text: body, cut: false, removedChars: 0 };
  const tailStart = Math.max(0, body.length - 1600);
  const tail = body.slice(tailStart);
  // Walk back to where the repeating cycle began.
  const piece = tail.slice(-found.cycle);
  let start = tail.length - found.cycle;
  while (start - found.cycle >= 0 && tail.slice(start - found.cycle, start) === piece) {
    start -= found.cycle;
  }
  // Keep the FIRST occurrence whole. Cutting at the cycle boundary can land
  // mid-sentence, which reads as a truncated thought rather than a loop.
  const absStart = tailStart + start;
  const lineEnd = body.indexOf('\n', absStart);
  const keep = lineEnd === -1 ? body.slice(0, absStart) : body.slice(0, lineEnd);
  return {
    text: `${keep.trimEnd()}\n\n[the model began repeating itself here — the rest was cut]`,
    cut: true,
    removedChars: body.length - keep.length,
  };
}
