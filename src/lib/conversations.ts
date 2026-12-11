/**
 * Conversation store — the difference between a chat and a scratch pad.
 *
 * The pane used to keep one transcript under one key. That is enough to survive
 * a reload and nothing else: there was no second conversation, no title, no
 * rename, no delete, and "New chat" was an unconfirmed wipe of the only copy.
 *
 * This module owns the whole lifecycle instead, and it is deliberately free of
 * React: the store is a plain object with a change listener, so the pane can
 * re-render from it and a test can drive it without a DOM. Message shape is
 * generic because the pane owns it (`ChatMessage`) and this file must not
 * import a component.
 *
 * Storage rules, all learned from the single-transcript version:
 *  - one key, schema-versioned, with a real migration from v1 — a version bump
 *    that silently discards history is worse than no version at all;
 *  - every conversation records the workspace it belongs to, so switching
 *    projects shows that project's threads and nothing else;
 *  - writes are bounded: when the serialised store would overflow the quota,
 *    the OLDEST conversations lose their oldest messages first, and the user is
 *    told once, instead of `setItem` throwing into a `catch {}`;
 *  - a failed write is surfaced, never swallowed.
 */

/**
 * The minimum a persisted message must have. Deliberately structural and
 * WITHOUT an index signature: the pane's `ChatMessage` carries proposals and
 * permission cards, and requiring `[key: string]: unknown` would force every
 * caller to widen its own type to satisfy this module.
 */
export interface StoredMessage {
  role: string;
  content: string;
}

export interface Conversation<M extends StoredMessage = StoredMessage> {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Workspace root this thread was started in. Null = "unknown, keep it". */
  workspace: string | null;
  messages: M[];
  draft: string;
  /** True when the user pinned the project index into the preamble. */
  projectContext?: boolean;
}

export interface StoreWarning {
  kind: 'trimmed' | 'quota' | 'unavailable';
  message: string;
}

const KEY = 'spid3r.chat.v2';
const LEGACY_KEY = 'spid3r.chat.v1';
const VERSION = 2;

/** Hard ceiling for the serialised store. localStorage gives ~5 MB per origin. */
const MAX_BYTES = 3_500_000;
/** Conversations kept per workspace before the oldest is dropped. */
const MAX_CONVERSATIONS = 40;
/** Messages kept per conversation when trimming under pressure. */
const TRIM_TO = 24;

/**
 * Title from the first user turn: first non-empty line, collapsed, 60 chars.
 * The title is an identifier, not a summary — a model-free heuristic is the
 * right tool, and the user can rename it.
 */
export function deriveTitle(messages: Array<{ role: string; content: string }>, fallback = 'New chat'): string {
  const first = messages.find((m) => m.role === 'user' && String(m.content ?? '').trim());
  if (!first) return fallback;
  const line = String(first.content)
    .replace(/```[\s\S]*?```/g, ' code ')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return fallback;
  const clean = line.replace(/\s+/g, ' ').replace(/^#+\s*/, '');
  return clean.length > 60 ? `${clean.slice(0, 57).trimEnd()}…` : clean;
}

function newId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `c${Date.now().toString(36)}${rand}`;
}

function emptyConversation<M extends StoredMessage = StoredMessage>(workspace: string | null): Conversation<M> {
  const now = Date.now();
  return {
    id: newId(),
    title: 'New chat',
    createdAt: now,
    updatedAt: now,
    workspace,
    messages: [],
    draft: '',
    projectContext: false,
  };
}

/** True when the pane should show `conv` for `workspace`. */
function inScope(conv: Conversation, workspace: string | null): boolean {
  // A thread saved before the workspace was known must not vanish when it
  // becomes known — it is adopted by the first workspace that looks at it.
  if (!conv.workspace) return true;
  if (!workspace) return true;
  return conv.workspace === workspace;
}

export class ConversationStore<M extends StoredMessage = StoredMessage> {
  private items: Conversation<M>[] = [];
  private active: string | null = null;
  private listeners = new Set<() => void>();
  private warningListeners = new Set<(w: StoreWarning) => void>();
  private loaded = false;
  private lastWarning: StoreWarning | null = null;

  constructor(private workspace: string | null = null) {}

  // ------------------------------------------------------------- lifecycle

  /** Reads storage once. Safe to call from a React effect on every mount. */
  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const raw = this.read(KEY);
    if (raw) {
      const parsed = this.parse(raw);
      if (parsed) {
        this.items = parsed.items;
        this.active = parsed.activeId;
        this.adoptScope();
        return;
      }
      // Corrupt payload: keep a copy for diagnosis rather than silently
      // overwriting the only transcript the user had.
      try {
        window.localStorage.setItem(`${KEY}.corrupt`, raw.slice(0, 200_000));
      } catch {
        /* the copy is best-effort */
      }
    }
    this.migrateLegacy();
  }

  /** Called by the pane when /api/info finally reports the workspace root. */
  setWorkspace(workspace: string | null): void {
    if (workspace === this.workspace) return;
    this.workspace = workspace;
    this.adoptScope();
    this.emit();
  }

  /**
   * Gives workspace-less threads the current root. A v1 transcript has no
   * workspace, and leaving it null forever would show the same history in
   * every project.
   */
  private adoptScope(): void {
    if (!this.workspace) return;
    let changed = false;
    for (const conv of this.items) {
      if (!conv.workspace) {
        conv.workspace = this.workspace;
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private read(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      this.warn({ kind: 'unavailable', message: 'This browser is blocking local storage — chats will not survive a reload.' });
      return null;
    }
  }

  private parse(raw: string): { items: Conversation<M>[]; activeId: string | null } | null {
    try {
      const data = JSON.parse(raw) as { version?: number; items?: unknown; activeId?: unknown };
      if (!data || data.version !== VERSION || !Array.isArray(data.items)) return null;
      const items = (data.items as Conversation<M>[])
        .filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages))
        .map((c) => ({
          ...c,
          title: typeof c.title === 'string' && c.title ? c.title : deriveTitle(c.messages),
          draft: typeof c.draft === 'string' ? c.draft : '',
          createdAt: Number(c.createdAt) || Date.now(),
          updatedAt: Number(c.updatedAt) || Number(c.createdAt) || Date.now(),
          workspace: typeof c.workspace === 'string' ? c.workspace : null,
          // A reply restored mid-stream would be stuck on "thinking…" forever.
          // The pane flushes BEFORE it cancels an in-flight request, so a
          // switch away mid-answer persists `streaming: true` — clearing it
          // here is what stops the permanent spinner on the way back.
          messages: (c.messages as M[])
            .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
            .map((m) => ({ ...m, streaming: false })),
        }));
      if (!items.length) return null;
      const activeId = typeof data.activeId === 'string' && items.some((c) => c.id === data.activeId)
        ? data.activeId
        : items[0].id;
      return { items, activeId };
    } catch {
      return null;
    }
  }

  /** v1 was one transcript: {version:1, draft, messages}. Becomes one thread. */
  private migrateLegacy(): void {
    const raw = this.read(LEGACY_KEY);
    if (!raw) return;
    try {
      const old = JSON.parse(raw) as { version?: number; draft?: string; messages?: M[] };
      if (!old || !Array.isArray(old.messages) || !old.messages.length) return;
      const messages = old.messages.filter(
        (m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'
      );
      const conv = emptyConversation<M>(this.workspace);
      conv.messages = messages;
      conv.draft = typeof old.draft === 'string' ? old.draft : '';
      conv.title = deriveTitle(messages);
      conv.createdAt = conv.updatedAt = Date.now();
      this.items = [conv, ...this.items];
      this.active = this.active ?? conv.id;
      this.persist();
      // Only remove the old key once the new store is on disk.
      try {
        window.localStorage.removeItem(LEGACY_KEY);
      } catch {
        /* harmless: the next load sees an empty active thread */
      }
      this.emit();
    } catch {
      /* an unreadable v1 transcript is not worth failing the pane over */
    }
  }

  // ------------------------------------------------------------ selection

  /** Threads for this workspace, newest first. */
  list(): Conversation<M>[] {
    return this.items.filter((c) => inScope(c, this.workspace)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Every thread, regardless of workspace — used by the "all projects" view. */
  all(): Conversation<M>[] {
    return [...this.items];
  }

  activeId(): string | null {
    const visible = this.list();
    if (this.active && visible.some((c) => c.id === this.active)) return this.active;
    return visible[0]?.id ?? null;
  }

  get(id: string | null): Conversation<M> | null {
    if (!id) return null;
    return this.items.find((c) => c.id === id) ?? null;
  }

  current(): Conversation<M> | null {
    return this.get(this.activeId());
  }

  /**
   * The thread to show. Creates one on first use so the pane always has a
   * target — an empty store and an empty thread are the same thing to a user.
   */
  ensure(): Conversation<M> {
    const existing = this.current();
    if (existing) return existing;
    return this.create();
  }

  create(title = 'New chat'): Conversation<M> {
    const conv = emptyConversation<M>(this.workspace);
    conv.title = title;
    this.items.unshift(conv);
    this.active = conv.id;
    this.prune();
    this.persist();
    this.emit();
    return conv;
  }

  switchTo(id: string): boolean {
    if (!this.items.some((c) => c.id === id)) return false;
    if (this.active === id) return true;
    this.active = id;
    this.persist();
    this.emit();
    return true;
  }

  rename(id: string, title: string): boolean {
    const conv = this.get(id);
    if (!conv) return false;
    const clean = title.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!clean) return false;
    conv.title = clean;
    conv.updatedAt = Date.now();
    this.persist();
    this.emit();
    return true;
  }

  /**
   * Deletes a thread. Returns the removed record so the caller can offer undo
   * for a few seconds — the reviewer's requirement, and the reason this is not
   * just `items.splice`.
   */
  remove(id: string): Conversation<M> | null {
    const idx = this.items.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    const [removed] = this.items.splice(idx, 1);
    if (this.active === id) this.active = this.list()[0]?.id ?? null;
    if (!this.items.length) {
      // Never leave the pane without a thread to write into.
      const fresh = emptyConversation<M>(this.workspace);
      this.items.push(fresh);
      this.active = fresh.id;
    }
    this.persist();
    this.emit();
    return removed;
  }

  /** Puts a deleted thread back where it was (undo for delete). */
  restore(conv: Conversation<M>): void {
    if (!conv || this.items.some((c) => c.id === conv.id)) return;
    this.items.unshift(conv);
    this.active = conv.id;
    this.persist();
    this.emit();
  }

  // -------------------------------------------------------------- content

  /** Replaces the messages of a thread. No-op for an unknown id. */
  setMessages(id: string, messages: M[], opts: { touch?: boolean } = {}): void {
    const conv = this.get(id);
    if (!conv) return;
    conv.messages = messages;
    if (opts.touch !== false) conv.updatedAt = Date.now();
    // A thread that still has its placeholder title adopts the first question.
    if (conv.title === 'New chat' || !conv.title) conv.title = deriveTitle(messages);
    this.persist();
    this.emit();
  }

  /**
   * Adopts the first question as the title without writing the transcript.
   *
   * The pane persists messages on a 700 ms debounce (a streaming reply changes
   * them once per token), so deriving the title only inside `setMessages` left
   * the conversation bar reading "New chat" for the whole first answer — the
   * one moment the name matters. Titles are cheap to compute and rarely change,
   * so they are synced eagerly and only when the value actually differs.
   */
  syncTitle(id: string, messages: M[]): boolean {
    const conv = this.get(id);
    if (!conv) return false;
    // A thread the user named keeps its name, whatever is said afterwards.
    if (conv.title && conv.title !== 'New chat') return false;
    const next = deriveTitle(messages);
    if (!next || next === conv.title) return false;
    conv.title = next;
    this.persist();
    this.emit();
    return true;
  }

  setDraft(id: string, draft: string): void {
    const conv = this.get(id);
    if (!conv || conv.draft === draft) return;
    conv.draft = draft;
    this.persist();
    this.emit();
  }

  setProjectContext(id: string, on: boolean): void {
    const conv = this.get(id);
    if (!conv) return;
    conv.projectContext = on;
    this.persist();
    this.emit();
  }

  // ------------------------------------------------------------- plumbing

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onWarning(cb: (w: StoreWarning) => void): () => void {
    this.warningListeners.add(cb);
    if (this.lastWarning) cb(this.lastWarning);
    return () => this.warningListeners.delete(cb);
  }

  private emit(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        /* a listener must not break the store */
      }
    }
  }

  private warn(w: StoreWarning): void {
    this.lastWarning = w;
    for (const cb of this.warningListeners) {
      try {
        cb(w);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Drops the oldest threads beyond the cap — per workspace, not globally.
   *
   * A global cap meant that working in project A silently deleted project B's
   * oldest threads, which is the opposite of what a workspace-scoped store is
   * for. Threads whose workspace is still unknown are counted in the current
   * scope, because that is the scope that adopted them.
   */
  private prune(): void {
    const byScope = new Map<string, Conversation<M>[]>();
    for (const conv of this.items) {
      const scope = conv.workspace ?? this.workspace ?? '';
      const bucket = byScope.get(scope) ?? [];
      bucket.push(conv);
      byScope.set(scope, bucket);
    }
    let dropped = 0;
    const keep = new Set<string>();
    for (const bucket of byScope.values()) {
      if (bucket.length <= MAX_CONVERSATIONS) {
        for (const c of bucket) keep.add(c.id);
        continue;
      }
      const newest = [...bucket].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CONVERSATIONS);
      dropped += bucket.length - newest.length;
      for (const c of newest) keep.add(c.id);
    }
    if (!dropped) return;
    this.items = this.items.filter((c) => keep.has(c.id));
    this.warn({
      kind: 'trimmed',
      message: `Removed ${dropped} old conversation${dropped === 1 ? '' : 's'} to stay within the browser's storage limit.`,
    });
  }

  /** Serialises and writes, trimming the oldest content until it fits. */
  persist(): void {
    if (!this.loaded) return;
    this.prune();
    const encode = () =>
      JSON.stringify({ version: VERSION, activeId: this.active, items: this.items });
    let payload = encode();
    if (payload.length > MAX_BYTES) {
      // Oldest conversations first: the tail is what the user is reading.
      const byAge = [...this.items].sort((a, b) => a.updatedAt - b.updatedAt);
      let trimmed = false;
      for (const conv of byAge) {
        if (payload.length <= MAX_BYTES) break;
        if (conv.messages.length > TRIM_TO) {
          conv.messages = conv.messages.slice(-TRIM_TO);
          trimmed = true;
          payload = encode();
        }
      }
      for (const conv of byAge) {
        if (payload.length <= MAX_BYTES) break;
        if (conv.messages.length > 0) {
          conv.messages = [];
          trimmed = true;
          payload = encode();
        }
      }
      if (trimmed) {
        this.warn({
          kind: 'trimmed',
          message: 'Storage is nearly full — older messages were trimmed. Copy anything you need to keep.',
        });
      }
    }
    try {
      window.localStorage.setItem(KEY, payload);
    } catch (err) {
      this.warn({
        kind: 'quota',
        message: `Could not save the conversation (${(err as Error).message}). Free some browser storage or copy the thread.`,
      });
    }
  }

  /** Test hook: wipes the store without touching anything else. */
  static clearAll(): void {
    try {
      window.localStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
  }
}
