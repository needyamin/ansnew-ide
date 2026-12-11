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
 * Deliberately in-memory: a journal is a session concept. Persisting snapshots
 * of every file would turn a chat feature into a disk-cache the user never
 * asked for, and a stale snapshot is worse than none.
 */

export interface ChangeRecord {
  id: string;
  path: string;
  /** What produced it — 'chat apply', 'agent', 'generate', … shown in the UI. */
  label: string;
  before: string;
  after: string;
  at: number;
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

export class ChangeJournal {
  private stacks = new Map<string, Stack>();
  private seq = 0;

  /** Records an applied change. Drops any redo tail — it no longer applies. */
  record(path: string, before: string, after: string, label: string): ChangeRecord | null {
    // A change that did not change anything is not a change. Recording it would
    // make Undo look broken ("nothing happened") on a no-op apply.
    if (before === after) return null;
    const key = String(path ?? '');
    if (!key) return null;
    const stack = this.stacks.get(key) ?? { entries: [], cursor: 0 };
    stack.entries = stack.entries.slice(0, stack.cursor);
    const entry: ChangeRecord = {
      id: `chg-${++this.seq}`,
      path: key,
      label,
      before,
      after,
      at: Date.now(),
    };
    stack.entries.push(entry);
    if (stack.entries.length > MAX_PER_FILE) stack.entries.shift();
    stack.cursor = stack.entries.length;
    this.stacks.set(key, stack);
    return entry;
  }

  /** The change Undo would reverse, without moving the cursor. */
  peekUndo(path: string): ChangeRecord | null {
    const stack = this.stacks.get(String(path ?? ''));
    if (!stack || stack.cursor === 0) return null;
    return stack.entries[stack.cursor - 1] ?? null;
  }

  /** The change Redo would re-apply, without moving the cursor. */
  peekRedo(path: string): ChangeRecord | null {
    const stack = this.stacks.get(String(path ?? ''));
    if (!stack || stack.cursor >= stack.entries.length) return null;
    return stack.entries[stack.cursor] ?? null;
  }

  /**
   * The text that reverts the whole file, plus how many changes that undoes.
   * Null when there is nothing applied to revert.
   */
  peekRevert(path: string): { text: string; count: number } | null {
    const stack = this.stacks.get(String(path ?? ''));
    if (!stack || stack.cursor === 0) return null;
    return { text: stack.entries[0].before, count: stack.cursor };
  }

  /** Commits an undo the caller has already applied. */
  markUndone(path: string): ChangeRecord | null {
    const stack = this.stacks.get(String(path ?? ''));
    if (!stack || stack.cursor === 0) return null;
    stack.cursor -= 1;
    return stack.entries[stack.cursor] ?? null;
  }

  /** Commits a redo the caller has already applied. */
  markRedone(path: string): ChangeRecord | null {
    const stack = this.stacks.get(String(path ?? ''));
    if (!stack || stack.cursor >= stack.entries.length) return null;
    const entry = stack.entries[stack.cursor] ?? null;
    stack.cursor += 1;
    return entry;
  }

  /**
   * Commits a revert. The whole stack is consumed: the file is back to its
   * pre-assistant state, so there is nothing left to undo — and redo would have
   * to replay a chain the user just declined.
   */
  markReverted(path: string): number {
    const key = String(path ?? '');
    const stack = this.stacks.get(key);
    if (!stack) return 0;
    const count = stack.cursor;
    stack.entries = [];
    stack.cursor = 0;
    this.stacks.set(key, stack);
    return count;
  }

  /** How many changes are currently applied to a file. */
  depth(path: string): number {
    return this.stacks.get(String(path ?? ''))?.cursor ?? 0;
  }

  canUndo(path: string): boolean {
    return this.peekUndo(path) !== null;
  }

  canRedo(path: string): boolean {
    return this.peekRedo(path) !== null;
  }

  /** Forgets one file, or everything when called with no argument. */
  clear(path?: string): void {
    if (path === undefined) this.stacks.clear();
    else this.stacks.delete(String(path));
  }
}
