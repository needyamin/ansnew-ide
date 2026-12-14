/**
 * The AI change journal — undo, redo and revert for changes the assistant made.
 *
 * Monaco already gives every AI edit its own undo entry, so Ctrl+Z takes back
 * one change *while the buffer is untouched*. That is not enough for a chat
 * surface: the user wants "take back what the assistant did to this file" after
 * they have kept typing, after they have saved, and after several AI changes
 * have landed in the same buffer. Monaco's stack cannot answer any of those —
 * it does not know which entries were AI's.
 *
 * So this keeps the two texts that matter per change: what the buffer held
 * before, and what it held after. Undo restores `before` through the editor (so
 * it is itself undoable), redo restores `after`, and revert restores the state
 * before the *first* change in the file's stack — one click back to "before the
 * assistant touched this file".
 *
 * Two properties the first version did not have, both reported live:
 *
 *  - **Scope.** One journal served every conversation, so "New chat" could undo
 *    the previous thread's edit, and undo after a switch targeted the wrong
 *    file state. Stacks are now keyed by `<scope>::<path>`, and the pane sets
 *    the scope to the active conversation.
 *  - **Durability with a divergence guard.** The journal used to die on reload
 *    while the card in the transcript still said "applied", so Undo answered
 *    "nothing to undo" for a change the UI claimed had happened. It is now
 *    persisted, and every undo/redo/revert carries the text the change *should*
 *    find (`after` / `before`) so the caller can refuse rather than clobber
 *    edits the user made in between.
 */

export interface ChangeRecord {
  id: string;
  path: string;
  /** What produced it — 'chat apply', 'agent', 'generate', … shown in the UI. */
  label: string;
  before: string;
  after: string;
  at: number;
  cardId?: string;
}

interface Stack {
  /** entries[0 .. cursor-1] are applied; entries[cursor ..] are undone. */
  entries: ChangeRecord[];
  cursor: number;
}

/**
 * How many changes are remembered per file. A long session can apply dozens of
 * edits to one file; each entry holds two full copies of it, so the bound is
 * about memory, not history for its own sake.
 */
const MAX_PER_FILE = 40;
/** Ceiling for the persisted journal. Snapshots are whole files. */
const MAX_PERSIST_BYTES = 1_500_000;
const PERSIST_KEY = 'spid3r.journal.v1';

export class ChangeJournal {
  private stacks = new Map<string, Stack>();
  private seq = 0;
  private scope = '';
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private storageKey = PERSIST_KEY;

  /**
   * @param opts.scope   conversation id the journal belongs to
   * @param opts.storageKey override for tests / multiple workspaces
   */
  constructor(opts: { scope?: string; storageKey?: string } = {}) {
    this.scope = opts.scope ?? '';
    if (opts.storageKey) this.storageKey = opts.storageKey;
  }

  // ------------------------------------------------------------------ scope

  /** Points the journal at another conversation. Restores that scope's stacks. */
  setScope(scope: string): void {
    const next = String(scope ?? '');
    if (next === this.scope) return;
    // Persist this scope before leaving it, otherwise the next flush would
    // write only the new scope's stacks and erase these from disk.
    this.flush();
    this.scope = next;
    this.stacks.clear();
    this.restore();
  }

  currentScope(): string {
    return this.scope;
  }

  /** Storage key for a path in the current scope. */
  private key(path: string): string {
    return `${this.scope}\u0000${String(path ?? '')}`;
  }

  /** The real workspace path for a scoped key. */
  private pathOf(key: string): string {
    const at = key.indexOf('\u0000');
    return at === -1 ? key : key.slice(at + 1);
  }

  // ----------------------------------------------------------------- writes

  /** Records an applied change. Drops any redo tail — it no longer applies. */
  record(path: string, before: string, after: string, label: string, cardId?: string): ChangeRecord | null {
    // A change that did not change anything is not a change. Recording it would
    // make Undo look broken ("nothing happened") on a no-op apply.
    if (before === after) return null;
    const clean = String(path ?? '');
    if (!clean) return null;
    const key = this.key(clean);
    const stack = this.stacks.get(key) ?? { entries: [], cursor: 0 };
    stack.entries = stack.entries.slice(0, stack.cursor);
    const entry: ChangeRecord = {
      id: `chg-${++this.seq}`,
      path: clean,
      label,
      before,
      after,
      at: Date.now(),
      ...(cardId ? { cardId } : {}),
    };
    stack.entries.push(entry);
    if (stack.entries.length > MAX_PER_FILE) stack.entries.shift();
    stack.cursor = stack.entries.length;
    this.stacks.set(key, stack);
    this.scheduleSave();
    return entry;
  }

  // ------------------------------------------------------------------ reads

  /** The change Undo would reverse, without moving the cursor. */
  peekUndo(path: string): ChangeRecord | null {
    const stack = this.stacks.get(this.key(path));
    if (!stack || stack.cursor === 0) return null;
    return stack.entries[stack.cursor - 1] ?? null;
  }

  /** The change Redo would re-apply, without moving the cursor. */
  peekRedo(path: string): ChangeRecord | null {
    const stack = this.stacks.get(this.key(path));
    if (!stack || stack.cursor >= stack.entries.length) return null;
    return stack.entries[stack.cursor] ?? null;
  }

  /**
   * The text that reverts the whole file, plus how many changes that undoes.
   * `expect` is the content the buffer should hold right now for the revert to
   * be safe — the caller compares before writing and refuses on a mismatch.
   * Null when there is nothing applied to revert.
   */
  peekRevert(path: string): { text: string; count: number; expect: string } | null {
    const stack = this.stacks.get(this.key(path));
    if (!stack || stack.cursor === 0) return null;
    return {
      text: stack.entries[0].before,
      count: stack.cursor,
      expect: stack.entries[stack.cursor - 1]?.after ?? '',
    };
  }

  /** Commits an undo the caller has already applied. */
  markUndone(path: string): ChangeRecord | null {
    const stack = this.stacks.get(this.key(path));
    if (!stack || stack.cursor === 0) return null;
    stack.cursor -= 1;
    this.scheduleSave();
    return stack.entries[stack.cursor] ?? null;
  }

  /** Commits a redo the caller has already applied. */
  markRedone(path: string): ChangeRecord | null {
    const stack = this.stacks.get(this.key(path));
    if (!stack || stack.cursor >= stack.entries.length) return null;
    const entry = stack.entries[stack.cursor] ?? null;
    stack.cursor += 1;
    this.scheduleSave();
    return entry;
  }

  /**
   * Commits a revert. The whole stack is consumed: the file is back to its
   * pre-assistant state, so there is nothing left to undo — and redo would have
   * to replay a chain the user just declined.
   */
  markReverted(path: string): number {
    const key = this.key(path);
    const stack = this.stacks.get(key);
    if (!stack) return 0;
    const count = stack.cursor;
    stack.entries = [];
    stack.cursor = 0;
    this.stacks.set(key, stack);
    this.scheduleSave();
    return count;
  }

  /** How many changes are currently applied to a file. */
  depth(path: string): number {
    return this.stacks.get(this.key(path))?.cursor ?? 0;
  }

  canUndo(path: string): boolean {
    return this.peekUndo(path) !== null;
  }

  canRedo(path: string): boolean {
    return this.peekRedo(path) !== null;
  }

  /** Every file this scope has touched, with how many changes are applied. */
  touched(): Array<{ path: string; depth: number }> {
    const out: Array<{ path: string; depth: number }> = [];
    for (const [key, stack] of this.stacks) {
      if (stack.cursor === 0) continue;
      out.push({ path: this.pathOf(key), depth: stack.cursor });
    }
    return out;
  }

  /** Full stacks for the current scope, including undoable & redoable history. */
  listStacks(): Array<{ path: string; entries: ChangeRecord[]; cursor: number }> {
    const out: Array<{ path: string; entries: ChangeRecord[]; cursor: number }> = [];
    for (const [key, stack] of this.stacks) {
      if (!stack.entries.length) continue;
      out.push({
        path: this.pathOf(key),
        entries: [...stack.entries],
        cursor: stack.cursor,
      });
    }
    return out;
  }

  /** Forgets one file, or everything in this scope when called with no argument. */
  clear(path?: string): void {
    if (path === undefined) this.stacks.clear();
    else this.stacks.delete(this.key(path));
    this.scheduleSave();
  }

  // ------------------------------------------------------------ persistence

  private scheduleSave(): void {
    if (this.saveTimer) return;
    // Coalesce: applying an agent turn records several files in one tick.
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 400);
  }

  /** Writes the journal now. Safe to call from an unmount handler. */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const payload = this.serialize();
      if (payload === null) {
        // Nothing in this scope: clear only this scope's keys on disk.
        const rest = this.otherScopes();
        if (!rest || !Object.keys(rest).length) window.localStorage.removeItem(this.storageKey);
        else
          window.localStorage.setItem(
            this.storageKey,
            JSON.stringify({ version: 1, seq: this.seq, stacks: rest })
          );
        return;
      }
      window.localStorage.setItem(this.storageKey, payload);
    } catch {
      /* a full or disabled store must never break an apply */
    }
  }

  /** Stacks on disk that belong to a DIFFERENT scope than the current one. */
  private otherScopes(): Record<string, Stack> | null {
    try {
      const raw = window.localStorage.getItem(this.storageKey);
      if (!raw) return null;
      const data = JSON.parse(raw) as { stacks?: Record<string, Stack> };
      if (!data?.stacks) return null;
      const out: Record<string, Stack> = {};
      for (const [key, stack] of Object.entries(data.stacks)) {
        if (!key.startsWith(`${this.scope}\u0000`)) out[key] = stack;
      }
      return out;
    } catch {
      return null;
    }
  }

  private serialize(): string | null {
    const data: Record<string, Stack> = {};
    let live = 0;
    for (const [key, stack] of this.stacks) {
      if (!stack.entries.length) continue;
      data[key] = stack;
      live += 1;
    }
    // Other scopes are never dropped by a write from this one.
    const other = this.otherScopes() ?? {};
    for (const [key, stack] of Object.entries(other)) data[key] = stack;
    if (!live && !Object.keys(other).length) return null;
    let json = JSON.stringify({ version: 1, seq: this.seq, stacks: data });
    if (json.length <= MAX_PERSIST_BYTES) return json;
    // Over budget: drop the oldest entries, oldest file first, until it fits.
    // The most recent change to the file the user is looking at survives.
    const keys = Object.keys(data);
    while (json.length > MAX_PERSIST_BYTES) {
      let victim: string | null = null;
      let oldest = Infinity;
      for (const k of keys) {
        const stack = data[k];
        if (!stack?.entries.length) continue;
        if (stack.entries[0].at < oldest) {
          oldest = stack.entries[0].at;
          victim = k;
        }
      }
      if (!victim) break;
      const stack = data[victim];
      stack.entries.shift();
      stack.cursor = Math.min(stack.cursor, stack.entries.length);
      if (!stack.entries.length) delete data[victim];
      json = JSON.stringify({ version: 1, seq: this.seq, stacks: data });
    }
    return json;
  }

  /** Loads the persisted journal for the current scope. */
  restore(): void {
    if (typeof window === 'undefined' || !window.localStorage) return;
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(this.storageKey);
    } catch {
      return;
    }
    if (!raw) return;
    try {
      const data = JSON.parse(raw) as { version?: number; seq?: number; stacks?: Record<string, Stack> };
      if (!data || data.version !== 1 || !data.stacks) return;
      this.seq = Math.max(this.seq, Number(data.seq) || 0);
      for (const [key, stack] of Object.entries(data.stacks)) {
        if (!stack || !Array.isArray(stack.entries) || !stack.entries.length) continue;
        // Only this scope's stacks are usable; the others stay on disk so a
        // switch back can still restore them.
        if (!key.startsWith(`${this.scope}\u0000`)) continue;
        this.stacks.set(key, {
          entries: stack.entries.filter((e) => e && typeof e.before === 'string' && typeof e.after === 'string'),
          cursor: Math.max(0, Math.min(Number(stack.cursor) || 0, stack.entries.length)),
        });
      }
    } catch {
      /* a corrupt journal is not worth failing the pane over */
    }
  }
}
