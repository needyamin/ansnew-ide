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
