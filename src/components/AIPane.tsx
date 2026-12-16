import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  AiClient,
  shortModelName,
  statusToAction,
  type AgentProposal,
  type AiModelInfo,
  type CompletionResult,
  type MissionEvent,
  type Proposal,
} from '../lib/ai';
import { api, type ReferenceStatus } from '../lib/api';
import {
  moveCodeBlockBetweenMessages,
  parseChatSegments,
  parseInlineRuns,
  parseMarkdownBlocks,
  reorderCodeBlocksInMarkdown,
  replaceCodeBlockInMarkdown,
  splitTokensByLine,
  tokenizeCode,
  type CodeToken,
  type InlineRun,
} from '../lib/chat-format';
import { formatLineRef, matchRecentEditorCopy, normalizeCodeText, sliceExactLines } from '../lib/editor-clipboard';
import {
  applyLocalMagicFixes,
  applyMagicFixToLineRange,
  applySingleIssueFix,
  detectCodeIssues,
  stripCodeFence,
  type MagicFixIssue,
} from '../lib/magic-fix';
import { isInlineCompletionEnabled, setInlineCompletionEnabled } from '../lib/completion';
import type { ChangeRecord } from '../lib/change-journal';
import { ConversationStore, deriveTitle, type Conversation } from '../lib/conversations';
import {
  extractProposedActions,
  isSafeWorkspacePath,
  normalizeWorkspacePath,
  parseSpid3rCommand,
  type ProposedAction,
} from '../lib/chat-actions';
import { parseDiff } from '../lib/diff';
import { useIde, type FileNode } from '../state/ide';
import { DiffView, type ProposalStatus } from './DiffView';
import { Codicon } from './icons';

/**
 * Host of a custom endpoint, for display. Never the full URL: a base URL can
 * carry a query-string credential, and this string ends up in a tooltip and on
 * screen.
 */
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Context scaling budgets derived dynamically from active model `contextTokens`. */
function contextBudgetsFor(ctxTokens: number) {
  const scale = Math.max(0.25, Math.min(2, (ctxTokens || 8192) / 32768));
  return {
    historyMsgChars: Math.round(3000 * scale),
    maxHistoryMsgs: ctxTokens >= 24000 ? 12 : ctxTokens >= 12000 ? 8 : 4,
    attachMaxFile: Math.round(12_000 * scale),
    attachMaxTotal: Math.round(40_000 * scale),
  };
}

const SLASH_COMMANDS = [
  { cmd: '/fix', desc: 'Explain and fix active compiler diagnostics' },
  { cmd: '/explain', desc: 'Explain the active selection or file' },
  { cmd: '/refactor', desc: 'Refactor the active selection or file' },
  { cmd: '/generate', desc: 'Generate Spid3r code at the selection/cursor' },
  { cmd: '/clear', desc: 'Start a fresh conversation thread' },
] as const;

const MISSION_STATE_LABELS: Record<string, string> = {
  INTAKE_AND_GROUND: 'Grounding workspace',
  ARCHITECT_PLAN: 'Planning steps',
  BUILD_IMPLEMENT: 'Writing edits',
  STATIC_CHECK: 'Checking syntax',
  RUNTIME_VERIFY: 'Running verification',
  CRITIC_REVIEW: 'Reviewing changes',
  SELF_HEAL: 'Auto-healing error',
  CHECKPOINT: 'Saving snapshot',
  COMPLETED: 'Completed',
  ESCALATED: 'Needs review',
  CANCELLED: 'Cancelled',
};

function formatMissionState(state: string): string {
  return MISSION_STATE_LABELS[state] ?? state.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

/** Collects file paths modified inside a slice of transcript messages. */
function collectChangedPathsInMessages(slice: ChatMessage[]): string[] {
  const out = new Set<string>();
  for (const m of slice) {
    if (m.proposal && (m.proposalStatus === 'applied' || m.proposalStatus === 'undone') && m.proposal.path) {
      out.add(m.proposal.path);
    }
    if (m.agentProposals && m.agentStatus) {
      for (const p of m.agentProposals) {
        if (m.agentStatus[p.path] === 'applied' || m.agentStatus[p.path] === 'undone') {
          out.add(p.path);
        }
      }
    }
    if (m.permissions) {
      for (const perm of m.permissions) {
        if (perm.status === 'allowed' && (perm.action.kind === 'edit_file' || perm.action.kind === 'write_file')) {
          const p = normalizeWorkspacePath(perm.editablePath ?? perm.action.path);
          if (p) out.add(p);
        }
      }
    }
  }
  return [...out];
}

/** Find an active `@query` immediately ending at `caret` in `text`. */
function atTokenAtCaret(text: string, caret: number): { query: string; start: number; end: number } | null {
  const before = text.slice(0, caret);
  const hit = /(^|\s)@([\w./-]*)$/.exec(before);
  if (!hit) return null;
  const start = before.length - hit[0].length + hit[1].length;
  return { query: hit[2], start, end: caret };
}

/** Every file path in the workspace tree, for the `@` picker. */
function flattenFiles(nodes: FileNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.isDir) {
      if (node.children) flattenFiles(node.children, out);
    } else {
      out.push(node.path);
    }
  }
  return out;
}

/** 1234 -> "1.2K". Tokens are always approximate here, so never show a raw 5-digit number. */
function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}K`;
}

/**
 * Turns `@file` attachments into one read-only context block.
 *
 * Reads through the same `/api/fs/read` the editor uses, so the model gets the
 * bytes on disk — not the unsaved buffer, which would silently disagree with
 * the compiler. A file that cannot be read says so instead of vanishing: an
 * attachment the user asked for and did not get is worse than a visible error.
 */
/** Turns `@file` and virtual `@problems` / `@selection` / `@terminal` attachments into read-only context. */
async function buildAttachmentBlock(
  paths: string[],
  extras: {
    budgets: ReturnType<typeof contextBudgetsFor>;
    diagnosticsText?: string;
    selectionText?: string;
    terminalText?: string;
  }
): Promise<string> {
  if (!paths.length) return '';
  const { budgets, diagnosticsText, selectionText, terminalText } = extras;
  const parts: string[] = [];
  let total = 0;
  for (const file of paths) {
    if (file === '@problems') {
      const body = diagnosticsText?.trim() || '(no active compiler diagnostics)';
      parts.push(`--- Active Compiler Problems ---\n${body}`);
      total += body.length;
      continue;
    }
    if (file === '@selection') {
      const body = selectionText?.trim() || '(no editor text selected)';
      parts.push(`--- Active Editor Selection ---\n${body}`);
      total += body.length;
      continue;
    }
    if (file === '@terminal') {
      const body = terminalText?.trim() || '(no recent output/terminal text)';
      parts.push(`--- Recent Output / Terminal ---\n${body}`);
      total += body.length;
      continue;
    }
    if (total >= budgets.attachMaxTotal) {
      parts.push(`--- ${file} ---\n(not attached: the total attachment budget is already spent)`);
      continue;
    }
    let body: string;
    try {
      const res = await api.readFile(file);
      if (!res?.ok) throw new Error('unreadable');
      body = String(res.content ?? '');
    } catch {
      parts.push(`--- ${file} ---\n(not attached: the file could not be read)`);
      continue;
    }
    const room = Math.min(budgets.attachMaxFile, budgets.attachMaxTotal - total);
    if (body.length > room) {
      body = `${body.slice(0, room)}\n…[truncated — ${file} is longer than the attachment budget]`;
    }
    total += body.length;
    parts.push(`--- ${file} ---\n${body}`);
  }
  return `The user attached these context items read-only:\n\n${parts.join('\n\n')}`;
}

/**
 * Where the transcript lives between reloads.
 *
 * The persistence itself moved to `lib/conversations.ts` when the pane grew
 * more than one conversation: a single transcript under a single key was
 * enough to survive a reload and nothing else — no second thread, no title, no
 * rename, no delete, and "New chat" was an unconfirmed wipe of the only copy.
 * The store owns migration from that v1 key, so nothing written before this
 * change is lost.
 */


/**
 * AI assistant pane — plan.md §11 (Features B–F) / Phase 6.
 *
 * Four actions, each mapping to one plan feature:
 *   Generate   (B) instruction → Spid3r, shown as a diff before applying
 *   Refactor   (E) region → diff, applied only after approval
 *   Explain    (C) selection → prose
 *   Fix        (D) real compiler diagnostics → cause + correction
 * plus the free-form chat (F) that Phase 4 shipped.
 *
 * Non-negotiable properties, all from the plan:
 * - Nothing is written without approval (§5B/§5E), and approval applies to the
 *   editor buffer through `onApplyProposal` — an undoable edit, not a file
 *   write, so model output has no privilege a keystroke lacks (§13).
 * - Model output is untrusted: a proposal the compiler rejects cannot be
 *   applied; the button is disabled, not merely discouraged.
 * - The pane never blocks the editor: generation streams in while the buffer
 *   stays editable.
 */

interface Props {
  /** The shared AI client owned by App. Null until connected. */
  ai: AiClient | null;
  /** Reads the current editor selection, or null. Provided by App. */
  onGetSelection: () => string | null;
  /** Inserts text at the active cursor. Provided by App. */
  onInsertCode: (text: string) => void;
  /**
   * The active buffer and, when there is a selection, its character range.
   * The range is what generate/refactor replace; without a selection the whole
   * file is the region.
   */
  onGetTarget: () => { path: string; text: string; start: number; end: number; cursor: number; selectionText: string } | null;
  /** Applies an approved proposal to the buffer. Returns false when it could not. */
  onApplyProposal: (proposal: Proposal) => boolean;
  /** Takes back the last AI change to a file (restores the pre-change text). */
  onUndoChange: (path: string) => Promise<boolean>;
  /** Re-applies an AI change that was undone. */
  onRedoChange: (path: string) => Promise<boolean>;
  /** Restores a file to the state it had before the assistant first changed it. */
  onRevertChange: (path: string) => Promise<boolean>;
  /** Files this conversation has applied AI changes to, with how many. */
  onListAiChanges: () => Array<{ path: string; depth: number }>;
  /** Records an external AI write (e.g. Mission) into the conversation Change Journal. */
  onRecordAiChange?: (path: string, before: string, after: string, label: string, cardId?: string) => void;
  /** Lists per-file stacks for the Change Journal Drawer. */
  onListJournalStacks?: () => Array<{ path: string; entries: ChangeRecord[]; cursor: number }>;
  /** Writes an approved new file (chat "Create <name>") and opens it. */
  onCreateFile: (path: string, content: string) => Promise<boolean>;
  /** Updates an existing file after user permission. */
  onUpdateFile: (path: string, content: string, proposal?: Proposal) => Promise<boolean>;
  /** Runs a validated Spid3r CLI command after user permission. */
  onRunCommand: (req: {
    action: string;
    file?: string;
    engine?: string;
    jit?: string;
    displayCommand: string;
  }) => Promise<{ ok: boolean; code: number; stdout: string; stderr: string; durationMs?: number; error?: string }>;
  /** Opens the first-run model manager (Phase 8). `modelId` names a model the manager should download immediately. */
  onOpenSetup: (modelId?: string) => void;
  /** Opens the custom-endpoint manager — where a user-supplied API is added. */
  onOpenProviders: () => void;
  magicFixEnabled?: boolean;
  codeSuggestionEnabled?: boolean;
  onToggleCodeSuggestion?: (next: boolean) => void;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

interface PermissionItem {
  id: string;
  action: ProposedAction;
  editablePath?: string;
  proposal?: Proposal | null;
  proposeError?: string;
  /** The compiler diagnostic behind an invalid proposal, used for auto-repair. */
  diagnostic?: Record<string, unknown> | null;
  /** True once the bridge has tried to repair this card, so it only tries once. */
  repaired?: boolean;
  /** Visible progress note while "Fix with AI" is waiting on the selected model. */
  repairing?: boolean;
  repairNote?: string;
  repairError?: string;
  status: 'pending' | 'running' | 'allowed' | 'denied' | 'failed';
  result?: { ok: boolean; code: number; stdout: string; stderr: string; durationMs?: number; error?: string };
}

/** Visible outcome of a Quick Fix / Magic Fix action on one chat code block. */
type BlockFixStatusKind = 'working' | 'success' | 'info' | 'warning' | 'error';
interface BlockFixStatus {
  kind: BlockFixStatusKind;
  message: string;
}

interface ChatMessage {
  /**
   * Stable identity. Index keys were wrong the moment a turn could be removed:
   * Regenerate and edit-resend slice the array, so React reused a node for a
   * different message and a disclosure or diff card kept the previous turn's
   * state.
   */
  id: string;
  role: 'user' | 'assistant';
  content: string;
  streaming?: boolean;
  error?: boolean;
  /** Present when the reply is an approvable change (Features B/E). */
  proposal?: Proposal;
  proposalStatus?: ProposalStatus;
  /** True when approving this proposal creates a file instead of editing one. */
  newFile?: boolean;
  /** One instruction, several files (the agent turn). */
  agentProposals?: AgentProposal[];
  agentStatus?: Record<string, ProposalStatus>;
  /** Permission-gated actions (create/update file, run Spid3r command). */
  permissions?: PermissionItem[];
  /** Small caption: which action produced this, and how long it took. */
  meta?: string;
  /** When the turn was created. Rendered as a quiet clock in the role row. */
  at?: number;
  /**
   * Workspace files this turn was grounded in (`@file` attachments). Kept on
   * the message, not just in the composer, so the transcript still says what
   * the answer was allowed to read after the chips are cleared.
   */
  attached?: string[];
  /**
   * What produced this turn. Set on every assistant message, not just failed
   * ones: Regenerate and Edit-prompt replay it, and without it the only way to
   * ask again was to retype the question. `text` is the buffer the request was
   * built from — never persisted (it can be a whole file).
   */
  retry?: {
    kind: 'chat' | 'generate' | 'refactor' | 'explain' | 'diagnose' | 'agent' | 'mission';
    prompt: string;
    diagnostics?: Array<Record<string, unknown>>;
    path?: string;
    text?: string;
    /** Re-attached on Regenerate, so a replay asks the same grounded question. */
    attached?: string[];
  };
}

/** Pulls the first fenced code block out of an assistant reply, if any. */
function extractCode(text: string): string | null {
  const body = String(text ?? '');
  const fenced = /```[^\n]*\r?\n([\s\S]*?)```/.exec(body);
  if (fenced) return fenced[1].replace(/\s+$/, '');
  const inline = /```([\s\S]*?)```/.exec(body);
  if (inline) return inline[1].replace(/\s+$/, '');
  return null;
}

/**
 * Clips one replayed message to the per-message budget, and SAYS SO.
 *
 * The old code sliced silently. A long request whose second half carried the
 * real requirement arrived at the model as a truncated prompt with no marker,
 * so the answer ignored half of it and the user blamed the model. The marker
 * costs a dozen tokens and makes the cut visible to the model — and the chip
 * makes it visible to the user.
 */
function clipForReplay(content: string, limit = 3000): string {
  const text = String(content ?? '');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…[truncated ${text.length - limit} characters of this earlier message]`;
}

/**
 * Strictly alternating (user, assistant) pairs from settled turns, so Jinja
 * chat templates never reject mismatched roles. Turns that failed, were
 * stopped, or carry an unapproved proposal are not context: replaying them
 * teaches the model to defend an answer the user already rejected.
 */
function historyPairs(
  base: ChatMessage[],
  msgCharsLimit = 3000
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (let i = 0; i + 1 < base.length; i++) {
    const u = base[i];
    const a = base[i + 1];
    if (
      u.role === 'user' &&
      a.role === 'assistant' &&
      !a.error &&
      !a.streaming &&
      !a.proposal &&
      !a.agentProposals?.length &&
      a.content.trim() &&
      a.content.trim() !== 'Cancelled.' &&
      !a.content.endsWith('[stopped]')
    ) {
      history.push({ role: 'user', content: clipForReplay(u.content, msgCharsLimit) });
      history.push({ role: 'assistant', content: clipForReplay(a.content, msgCharsLimit) });
      i += 1;
    }
  }
  return history;
}

function collectKnownPaths(nodes: FileNode[], tabPaths: string[]): Set<string> {
  const out = new Set<string>(tabPaths);
  const walk = (list: FileNode[]) => {
    for (const n of list) {
      if (!n.isDir) out.add(n.path);
      if (n.children) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

/**
 * Last-resort filename detection inside a reply — only matches explicit
 * file-creation phrasing or a leading file comment (`// yamin.matrix`), so a
 * prose mention of another file does not replace "Apply as diff" with "Create".
 */
function suggestFileName(text: string): string | null {
  const commentHeader = /(?:^|\n)\s*\/\/\s*([\w.-]+(?:\/[\w.-]+)*\.(?:matrix|mt))\b/.exec(text);
  if (commentHeader) return commentHeader[1];
  const explicit = /\b(?:creat(?:e|es|ing)|writ(?:e|es|ing)|sav(?:e|es|ing)|new file|named?)\s+[`'"*]?([\w.-]+(?:\/[\w.-]+)*\.(?:matrix|mt))[`'"*]?\b/i.exec(
    text
  );
  if (explicit) return explicit[1];
  return null;
}

/**
 * The .matrix / .mt file a turn is about.
 *
 * The prompt is the reliable source: asked to "write yamin.matrix with hello
 * output" the model returns only the code block and never repeats the name, so
 * looking at the reply alone offered "Apply as diff" for what is plainly a new
 * file. The reply is still checked as a fallback when explicit naming is used.
 */
function suggestNewFile(promptText: string, reply: string, activePath: string | null): string | null {
  const wantsWrite = /\b(write|create|make|save|new file|add a file|generate)\b/i.test(promptText);
  const named = /\b([\w.-]+(?:\/[\w.-]+)*\.(?:matrix|mt))\b/.exec(promptText)?.[1] ?? null;
  if (wantsWrite && named) return named;
  if (activePath && !wantsWrite) return null;
  return suggestFileName(reply);
}

/** Copies text safely with a textarea fallback for non-secure/restricted contexts. */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to textarea fallback */
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function AIPane({
  ai,
  onGetSelection,
  onInsertCode,
  onGetTarget,
  onApplyProposal,
  onUndoChange,
  onRedoChange,
  onRevertChange,
  onListAiChanges,
  onRecordAiChange,
  onListJournalStacks,
  onCreateFile,
  onUpdateFile,
  onRunCommand,
  onOpenSetup,
  onOpenProviders,
  magicFixEnabled = true,
  codeSuggestionEnabled,
  onToggleCodeSuggestion,
  onToast,
}: Props) {
  const { state, dispatch } = useIde();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  /**
   * `@file` context attachments, in the order they were added.
   *
   * The chips are the visible record of what the next turn will be allowed to
   * read; the contents are fetched at send time (not at attach time) so a file
   * edited in between is attached in its current state.
   */
  /** Attached workspace file paths resolved into context when sending. */
  const [attached, setAttached] = useState<string[]>([]);
  /** Exact-line code snippets copied/sent from the editor or quoted from chat. */
  const [attachedSnippets, setAttachedSnippets] = useState<
    Array<{ id: string; path: string; startLine: number; endLine: number; language: string; code: string }>
  >([]);
  const [composerDropActive, setComposerDropActive] = useState(false);
  /** Text after a trailing `@`, or null when the picker is closed. */
  const [atQuery, setAtQuery] = useState<string | null>(null);
  /** Highlighted row in the picker, driven by the arrow keys. */
  const [atIndex, setAtIndex] = useState(0);
  const [slashIndex, setSlashIndex] = useState(0);
  const [confirmDeleteThread, setConfirmDeleteThread] = useState(false);
  const [journalOpen, setJournalOpen] = useState(false);
  const [fimEnabled, setFimEnabled] = useState(() =>
    typeof codeSuggestionEnabled === 'boolean' ? codeSuggestionEnabled : isInlineCompletionEnabled()
  );
  const effectiveFim = typeof codeSuggestionEnabled === 'boolean' ? codeSuggestionEnabled : fimEnabled;
  const atSpanRef = useRef<{ start: number; end: number } | null>(null);
  const pathPreviewTimersRef = useRef<Record<string, number>>({});
  /**
   * Conversation store — one thread per conversation, all persisted. The store
   * is created once per mount and lives in a ref-like state slot so the pane's
   * effects always talk to the same instance.
   */
  const [store] = useState(() => new ConversationStore<ChatMessage>());
  const [convos, setConvos] = useState<Array<Conversation<ChatMessage>>>([]);
  const [convId, setConvId] = useState<string | null>(null);
  /** Rename is an inline field in the conversation bar, not a modal. */
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState('');
  /** A deleted thread, kept for a few seconds so Delete is undoable. */
  const [deleted, setDeleted] = useState<Conversation<ChatMessage> | null>(null);
  const [models, setModels] = useState<AiModelInfo[]>([]);
  const [busy, setBusy] = useState(false);
  /** Index of the message being turned into a diff, so its button can wait. */
  const [proposing, setProposing] = useState<number | null>(null);
  /** `${msgId}:${codeIdx}` currently running inline Magic Fix. */
  const [fixingBlocks, setFixingBlocks] = useState<Record<string, boolean>>({});
  /** `${msgId}:${codeIdx}` -> previous code snapshot so inline Magic Fix can Undo in place. */
  const [blockUndoMap, setBlockUndoMap] = useState<Record<string, { prevCode: string; summary: string }>>({});
  /** `${msgId}:${codeIdx}` -> visible result of the last Quick Fix / Magic Fix on that block. */
  const [blockFixStatus, setBlockFixStatus] = useState<Record<string, BlockFixStatus>>({});
  /** Tracks active drag-and-drop source for code block repositioning across/within messages. */
  const dragBlockRef = useRef<{ msgIdx: number; codeIdx: number } | null>(null);
  const [draggingBlockKey, setDraggingBlockKey] = useState<string | null>(null);
  /** Model id currently being switched to, so the dropdown can wait. */
  const [switchingModel, setSwitchingModel] = useState<string | null>(null);
  /** Live-synced official Spid3r docs/examples mirror (github.com/needyamin/spid3r). */
  const [refStatus, setRefStatus] = useState<ReferenceStatus | null>(null);
  const [refSyncing, setRefSyncing] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [missionState, setMissionState] = useState<{
    active: boolean;
    runId: string | null;
    status: string;
    state: string;
    actor: string | null;
    message: string;
    checkpointId: string | null;
    events: MissionEvent[];
    expanded: boolean;
  } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** The pane's own box — the composer's height budget is relative to it. */
  const paneRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const idRef = useRef(0);
  const cancelRef = useRef<(() => void) | null>(null);
  /**
   * Cancels for background auto-repairs (one per invalid permission card).
   *
   * These run unprompted after a reply and cost a full local generation, so a
   * new user message or a model switch must not queue behind them — and the
   * bridge's single-resident-server guard counts them as in-flight requests,
   * which refused a model switch with "a request is still running" even
   * though the user had nothing to press Stop on. Any user-initiated action
   * cancels them; the card says so instead of showing a stale spinner.
   */
  const autoRepairsRef = useRef<Set<{ cancel: () => void }>>(new Set());
  const cancelAutoRepairs = () => {
    for (const handle of autoRepairsRef.current) {
      try {
        handle.cancel();
      } catch {
        /* already settled */
      }
    }
    autoRepairsRef.current.clear();
  };
  const consumedRef = useRef<number | null>(null);

  // Live official-reference status for the header chip. Polls quickly while a
  // sync is in flight (or nothing is installed yet) so the chip reflects the
  // background auto-sync as soon as it finishes, then settles to once a minute.
  useEffect(() => {
    let cancelled = false;
    let timer: number | null = null;
    const schedule = (ms: number) => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => void load(), ms);
    };
    const load = async () => {
      try {
        const s = await api.referenceStatus();
        if (cancelled) return;
        setRefStatus(s);
        schedule(s.syncing || !s.installed ? 2000 : 60_000);
      } catch {
        if (!cancelled) schedule(15_000);
      }
    };
    void load();
    const onVisible = () => {
      if (document.visibilityState === 'visible') schedule(50);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const syncReferenceNow = useCallback(async () => {
    if (refSyncing) return;
    setRefSyncing(true);
    try {
      const next = await api.referenceSync(true);
      setRefStatus(next);
      onToast(
        next.updated
          ? `Spid3r reference updated to ${next.shortCommit} (${next.docsCount} docs, ${next.examplesCount} examples).`
          : `Spid3r reference is already up to date (${next.shortCommit}).`,
        'success'
      );
    } catch (err) {
      onToast(`Reference sync failed: ${(err as Error).message}`, 'error');
      api.referenceStatus().then(setRefStatus).catch(() => {});
    } finally {
      setRefSyncing(false);
    }
  }, [onToast, refSyncing]);

  /**
   * Composer height, in the same spirit as the big IDEs: the box grows with
   * what you type, and you can drag its top edge for more room. `floor` is the
   * height a drag asked for — content can still push past it, and `null` means
   * "nobody has dragged yet", so the default stays purely content-driven.
   */
  const [composerFloor, setComposerFloor] = useState<number | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  /**
   * When set, the user is editing an earlier message: the composer holds its
   * text, and sending replaces that turn and everything after it. VS Code calls
   * this "edit prompt"; the effect is the same — a wrong question is corrected
   * in place instead of being answered again underneath.
   */
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  /** Latest stop implementation, for the window-level Esc binding. */
  const stopRef = useRef<() => void>(() => {});
  /** True while the transcript is pinned to the newest message. */
  const [pinned, setPinned] = useState(true);

  /**
   * Ceiling for the box: a dragged height must never eat the transcript.
   *
   * Measured against the PANE, not the window: at 1100×620 the old
   * `window.innerHeight * 0.42` gave a 340 px composer inside a 562 px pane and
   * left 122 px of transcript. The pane is the budget that matters.
   *
   * The card adds ~80 px of chrome (actions row, footnote, resizer, borders) on
   * top of the textarea, so the textarea itself gets ~32 % of the pane: the
   * whole card then lands near 45 %, which is the number that was measured to
   * leave a readable transcript.
   */
  const composerCeiling = () => {
    const paneH = paneRef.current?.clientHeight ?? window.innerHeight;
    return Math.max(110, Math.min(240, Math.round(paneH * 0.32)));
  };

  /** Content-driven growth, clamped between the drag floor and the ceiling. */
  const fitComposer = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    // Measure from `auto`, otherwise scrollHeight reports the height we set
    // last time and the box can only ever grow.
    ta.style.height = 'auto';
    const next = Math.min(Math.max(ta.scrollHeight, composerFloor ?? 0), composerCeiling());
    ta.style.height = `${next}px`;
  }, [composerFloor]);

  useEffect(() => {
    fitComposer();
  }, [fitComposer, input]);

  // A window that shrinks under a dragged height would leave the composer
  // taller than the pane it sits in.
  useEffect(() => {
    const onResize = () => fitComposer();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [fitComposer]);

  const onComposerDragStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    const ta = taRef.current;
    if (!ta) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = ta.offsetHeight;

    // Listen on the window, not the handle. A 7 px strip cannot hold pointer
    // capture reliably once the pointer leaves it, and the drag would silently
    // stop after the first few pixels.
    const move = (ev: PointerEvent) => {
      const next = Math.min(Math.max(startH - (ev.clientY - startY), 44), composerCeiling());
      setComposerFloor(next);
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      document.body.style.removeProperty('cursor');
      document.body.style.removeProperty('user-select');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    // Keep the resize cursor and kill text selection while dragging well
    // outside the handle.
    document.body.style.setProperty('cursor', 'ns-resize');
    document.body.style.setProperty('user-select', 'none');
  };

  const activeDiagnostics = state.activePath ? state.diagnostics[state.activePath] ?? [] : [];
  const problemCount = activeDiagnostics.length;

  const refreshStatus = useCallback(() => {
    AiClient.fetchStatus()
      .then(({ status, models: list }) => {
        setModels(list);
        dispatch(statusToAction(status));
      })
      .catch((err) => {
        dispatch({
          type: 'setAiStatus',
          phase: 'error',
          modelId: null,
          errorKind: 'bridge',
          hint: 'start ANSNEW IDE (start.bat) — this panel reconnects by itself',
          lastError: (err as Error)?.message || 'AI bridge unreachable',
        });
      });
  }, [dispatch]);

  useEffect(() => {
    refreshStatus();
    const onModelsChanged = () => refreshStatus();
    window.addEventListener('spid3r:ai-models-changed', onModelsChanged);
    return () => window.removeEventListener('spid3r:ai-models-changed', onModelsChanged);
  }, [refreshStatus, state.ai.enabled]);

  // ---------------------------------------------------- transcript persistence
  /**
   * Restore once, before anything else writes. `restoredRef` guards both
   * effects: without it the first save (of an empty transcript) would run
   * before the restore and wipe the stored history on every reload.
   *
   * The store owns migration (a v1 single transcript becomes the first
   * conversation) and workspace scoping, so the same history is not shown in a
   * different project.
   */
  const restoredRef = useRef(false);
  /** A workspace-switched event already scoped the store; the mount probe must not undo it. */
  const switchedWorkspaceRef = useRef(false);
  const convIdRef = useRef<string | null>(null);
  convIdRef.current = convId;

  /** Tells App which conversation the change journal belongs to. */
  const announceScope = useCallback((id: string) => {
    window.dispatchEvent(new CustomEvent('spid3r:chat-scope', { detail: { id } }));
  }, []);

  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    store.load();
    const conv = store.ensure();
    setConvos(store.list());
    setConvId(conv.id);
    setMessages(conv.messages);
    if (conv.draft) setInput(conv.draft);
    announceScope(conv.id);
    // The workspace root scopes the store; /api/info resolves it asynchronously.
    // Re-sync messages/convId once workspace scoping applies so threads from a
    // different project are never stranded on screen.
    void api
      .info()
      .then((info) => {
        const wsRoot = info.workspace ?? null;
        if (!wsRoot || switchedWorkspaceRef.current) return;
        store.setWorkspace(wsRoot);
        const scoped = store.ensure();
        setConvos(store.list());
        if (scoped.id !== convIdRef.current) {
          setConvId(scoped.id);
          setMessages(scoped.messages);
          setInput(scoped.draft || '');
          announceScope(scoped.id);
        }
      })
      .catch(() => {
        /* the bridge is down: the unscoped threads are still usable */
      });
    const offChange = store.onChange(() => setConvos(store.list()));
    const offWarn = store.onWarning((w) => onToast(w.message, 'warning'));
    const onAttachSnippet = (e: Event) => {
      const detail = (e as CustomEvent<{
        path: string;
        startLine: number;
        endLine: number;
        language?: string;
        code: string;
      }>).detail;
      if (!detail?.code) return;
      const cleanCode = normalizeCodeText(detail.code);
      const startLine = Math.max(1, detail.startLine || 1);
      const endLine = Math.max(startLine, detail.endLine || startLine);
      const lang = (detail.language || 'spid3r').trim();
      const snippetPath = detail.path || 'editor';
      setAttachedSnippets((cur) => {
        const dup = cur.some(
          (s) => s.path === snippetPath && s.startLine === startLine && s.endLine === endLine && s.code === cleanCode
        );
        if (dup) return cur;
        return [
          ...cur,
          {
            id: `${snippetPath}:${startLine}-${endLine}:${Date.now()}`,
            path: snippetPath,
            startLine,
            endLine,
            language: lang,
            code: cleanCode,
          },
        ];
      });
      requestAnimationFrame(() => taRef.current?.focus());
    };
    window.addEventListener('spid3r:chat-attach-snippet', onAttachSnippet);
    return () => {
      offChange();
      offWarn();
      window.removeEventListener('spid3r:chat-attach-snippet', onAttachSnippet);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Latest values, so the unmount flush does not capture a stale render. */
  const latestRef = useRef({ messages, input });
  latestRef.current = { messages, input };

  /** Writes the active thread to the store now (switch, unmount, new chat). */
  const flushConversation = useCallback(() => {
    const id = convIdRef.current;
    if (!id || !restoredRef.current) return;
    store.setMessages(id, latestRef.current.messages, { touch: false });
    store.setDraft(id, latestRef.current.input);
  }, [store]);

  /**
   * Switching workspaces (project picker or boot-time restore) must re-scope
   * the transcript store: flush the thread being left, drop attachments that
   * point at the old workspace, and show the thread that belongs to the new
   * root instead of stranding the previous project's chat on screen.
   */
  useEffect(() => {
    const onWorkspaceSwitched = (e: Event) => {
      const wsRoot = (e as CustomEvent<{ rootPath?: string }>).detail?.rootPath;
      if (!wsRoot) return;
      switchedWorkspaceRef.current = true;
      flushConversation();
      cancelAutoRepairs();
      cancelRef.current?.();
      cancelRef.current = null;
      setBusy(false);
      setEditingIndex(null);
      setAttached([]);
      setAttachedSnippets([]);
      store.setWorkspace(wsRoot);
      const scoped = store.ensure();
      setConvos(store.list());
      setConvId(scoped.id);
      setMessages(scoped.messages);
      setInput(scoped.draft || '');
      announceScope(scoped.id);
    };
    window.addEventListener('spid3r:workspace-switched', onWorkspaceSwitched);
    return () => window.removeEventListener('spid3r:workspace-switched', onWorkspaceSwitched);
  }, [announceScope, flushConversation, store]);

  useEffect(() => {
    if (!restoredRef.current || !convId) return;
    // The bar must name the thread the moment the first question is asked;
    // syncing the title inside the debounce below left it reading "New chat"
    // until 700 ms after the answer settled. `syncTitle` is a no-op once the
    // thread has a real (or user-chosen) name, so this is not a per-token cost.
    store.syncTitle(convId, messages);
    // Debounced: a streaming reply updates `messages` per token, and serialising
    // the whole transcript on every token would cost more than the reply.
    const timer = setTimeout(() => {
      store.setMessages(convId, messages, { touch: false });
      store.setDraft(convId, input);
    }, 700);
    return () => clearTimeout(timer);
  }, [messages, input, convId, store]);

  // Toggling the pane unmounts it; without this flush, a reply sent less than
  // one debounce ago would be gone on remount.
  useEffect(
    () => () => {
      flushConversation();
    },
    [flushConversation]
  );

  /** Loads a conversation into the pane, flushing the one being left. */
  const openConversation = useCallback(
    (id: string) => {
      if (id === convIdRef.current) return;
      flushConversation();
      if (!store.switchTo(id)) return;
      const conv = store.get(id);
      if (!conv) return;
      cancelAutoRepairs();
      cancelRef.current?.();
      cancelRef.current = null;
      setBusy(false);
      setMessages(conv.messages);
      setInput(conv.draft);
      setEditingIndex(null);
      setConvId(conv.id);
      announceScope(conv.id);
      stickToBottomRef.current = true;
      setPinned(true);
    },
    [announceScope, flushConversation, store]
  );

  /** Starts a fresh thread. The previous one stays in the list. */
  const newConversation = useCallback(() => {
    if (busy) return;
    flushConversation();
    const conv = store.create();
    setMessages([]);
    setInput('');
    setEditingIndex(null);
    setConvId(conv.id);
    announceScope(conv.id);
    setRenaming(false);
  }, [announceScope, busy, flushConversation, store]);

  const renameConversation = useCallback(() => {
    const id = convIdRef.current;
    if (!id) return;
    if (store.rename(id, renameText)) setRenaming(false);
  }, [renameText, store]);

  const deleteConversation = useCallback(() => {
    const id = convIdRef.current;
    if (!id || busy) return;
    if (!confirmDeleteThread) {
      setConfirmDeleteThread(true);
      window.setTimeout(() => setConfirmDeleteThread(false), 4000);
      return;
    }
    setConfirmDeleteThread(false);
    const victim = store.get(id);
    if (!victim) return;
    const removed = store.remove(id);
    if (!removed) return;
    setDeleted(removed);
    // Never lose a thread to a misclick: the bar offers Undo for 12 seconds.
    window.setTimeout(() => setDeleted((cur) => (cur && cur.id === removed.id ? null : cur)), 12000);
    const next = store.current();
    setMessages(next?.messages ?? []);
    setInput(next?.draft ?? '');
    setEditingIndex(null);
    setConvId(next?.id ?? null);
    if (next) announceScope(next.id);
  }, [announceScope, busy, confirmDeleteThread, store]);

  // Disable AI or unmount must cancel in-flight requests and clear busy state so
  // re-enabling AI never leaves the textarea permanently locked.
  useEffect(() => {
    if (!state.ai.enabled) {
      cancelAutoRepairs();
      cancelRef.current?.();
      cancelRef.current = null;
      setBusy(false);
      setProposing(null);
      setMessages((prev) =>
        prev.map((m) =>
          m.streaming ? { ...m, streaming: false, content: m.content || 'Cancelled.' } : m
        )
      );
    }
  }, [state.ai.enabled]);

  useEffect(() => {
    return () => {
      cancelAutoRepairs();
      cancelRef.current?.();
      cancelRef.current = null;
    };
  }, []);

  /**
   * Esc stops a reply, the way VS Code's chat does. Bound on the window while
   * a reply is streaming: the caret is usually in the editor, not the composer,
   * and hunting for the Stop button mid-stream is exactly the moment a user
   * wants a key.
   */
  useEffect(() => {
    if (!busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const target = e.target as HTMLElement | null;
      // Monaco owns Esc for its own widgets; only intercept plain UI.
      if (target && target.closest('.monaco-editor')) return;
      e.preventDefault();
      stopRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy]);

  useEffect(() => {
    if (listRef.current && stickToBottomRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages]);

  /**
   * Ask the panel for room the first time a diff appears. The approval card is
   * the whole point of Features B/E; opening it below the fold of a short panel
   * makes it look like nothing happened.
   */
  const grownRef = useRef(false);
  useEffect(() => {
    if (grownRef.current) return;
    if (!messages.some((m) => m.proposal || m.agentProposals?.length || (m.permissions && m.permissions.length > 0)))
      return;
    grownRef.current = true;
    window.dispatchEvent(new CustomEvent('spid3r:panelheight', { detail: { height: 430 } }));
  }, [messages]);

  /** Appends to a specific assistant message (or tail if omitted). */
  const appendTokenAt = (targetIdx: number | undefined, delta: string) =>
    setMessages((prev) => {
      const next = [...prev];
      const idx = targetIdx !== undefined ? targetIdx : next.length - 1;
      const cur = next[idx];
      if (cur?.role === 'assistant') next[idx] = { ...cur, content: cur.content + delta };
      return next;
    });

  /** Replaces a specific streaming assistant message (or tail if omitted) cleanly in place. */
  const finishMessageAt = (targetIdx: number | undefined, patch: Partial<ChatMessage>) =>
    setMessages((prev) => {
      const next = [...prev];
      const idx = targetIdx !== undefined ? targetIdx : next.length - 1;
      const cur = next[idx];
      if (cur?.role === 'assistant') next[idx] = { ...cur, streaming: false, ...patch };
      return next;
    });

  /** Monotonic id for a message, so React keys survive truncation. */
  const uid = () => `m${Date.now().toString(36)}${(idRef.current += 1).toString(36)}`;

  /**
   * Appends a user turn plus the streaming assistant placeholder.
   *
   * `retry` is stored on the placeholder rather than only on the finished
   * message: a reply the user stops (or one that fails mid-stream) had no
   * replay descriptor, so Regenerate answered "no stored request" for exactly
   * the turn a user most wants to ask again.
   */
  const begin = (label: string, meta?: string, retry?: ChatMessage['retry'], attached?: string[]) => {
    stickToBottomRef.current = true;
    const now = Date.now();
    setMessages((prev) => [
      ...prev,
      { id: uid(), role: 'user', content: label, at: now, attached: attached?.length ? attached : undefined },
      { id: uid(), role: 'assistant', content: '', streaming: true, meta, retry, at: now },
    ]);
    setBusy(true);
    if (state.ai.phase !== 'ready') {
      dispatch({ type: 'setAiStatus', phase: 'starting', startupPhase: 'spawning', modelId: state.ai.modelId });
    }
  };

  /**
   * Resets an existing assistant turn IN PLACE for Retry / Regenerate so the
   * user prompt stays intact and no duplicate message or new thread is created.
   */
  const beginInPlace = (assistantIdx: number, meta?: string, retry?: ChatMessage['retry']) => {
    stickToBottomRef.current = true;
    const now = Date.now();
    setMessages((prev) =>
      prev.map((m, i) =>
        i === assistantIdx
          ? {
              ...m,
              content: '',
              streaming: true,
              error: false,
              meta,
              retry: retry ?? m.retry,
              proposal: undefined,
              proposalStatus: undefined,
              agentProposals: undefined,
              agentStatus: undefined,
              permissions: undefined,
              at: now,
            }
          : m
      )
    );
    setBusy(true);
    if (state.ai.phase !== 'ready') {
      dispatch({ type: 'setAiStatus', phase: 'starting', startupPhase: 'spawning', modelId: state.ai.modelId });
    }
  };

  const settle = () => {
    setBusy(false);
    cancelRef.current = null;
    AiClient.fetchStatus()
      .then(({ status }) => dispatch(statusToAction(status)))
      .catch((err) =>
        dispatch({
          type: 'setAiStatus',
          phase: 'error',
          modelId: null,
          errorKind: 'bridge',
          hint: 'start ANSNEW IDE (start.bat) — this panel reconnects by itself',
          lastError: (err as Error)?.message || 'AI bridge unreachable',
        })
      );
  };

  /** Updates a single PermissionItem by message index and item id. */
  const updatePermission = (msgIdx: number, permId: string, updater: (item: PermissionItem) => PermissionItem) => {
    setMessages((prev) =>
      prev.map((m, i) =>
        i === msgIdx && m.permissions
          ? { ...m, permissions: m.permissions.map((p) => (p.id === permId ? updater(p) : p)) }
          : m
      )
    );
  };

  /**
   * One repair round for a card the compiler rejected.
   *
   * Runs at most once per card: a model that cannot fix its own error in one
   * attempt will not fix it in five, and each attempt is a full CPU generation.
   * The result replaces the card's proposal, so approval still means "apply
   * these bytes", not "trust the model twice".
   */
  const autoRepairPermission = (
    msgIdx: number,
    permId: string,
    targetPath: string,
    baseline: string,
    proposal: Proposal,
    diagnostic: Record<string, unknown> | null
  ) => {
    if (!ai || !state.ai.enabled) return;
    const selectedModelId = selectedModelIdForRepair();
    const modelLabel = modelLabelForRepair(selectedModelId);
    updatePermission(msgIdx, permId, (cur) =>
      cur.repaired
        ? cur
        : { ...cur, repaired: true, repairing: true, repairNote: `Auto-repairing with ${modelLabel}…`, repairError: undefined }
    );
    const candidate = baseline.slice(0, proposal.regionStart) + proposal.proposed + baseline.slice(proposal.regionEnd);
    const handle = ai.repair(
      {
        text: baseline,
        path: targetPath,
        code: proposal.proposed,
        candidate,
        diagnostic,
        modelId: selectedModelId,
        requireModel: true,
      },
      {
        onDone: (res) => {
          autoRepairsRef.current.delete(handle);
          if (!res.proposal) {
            updatePermission(msgIdx, permId, (cur) => ({
              ...cur,
              repairing: false,
              repairNote: undefined,
              repairError: res.modelUsed === false && res.modelError
                ? `Auto-repair skipped — ${sanitizeToastError(res.modelError)}`
                : 'Auto-repair returned no changes.',
            }));
            return;
          }
          updatePermission(msgIdx, permId, (cur) => ({
            ...cur,
            proposal: res.proposal ?? null,
            diagnostic: null,
            proposeError: undefined,
            repairing: false,
            repairNote: undefined,
            repairError: undefined,
          }));
          onToast('The AI repaired its own change so it compiles.', 'info');
        },
        onError: (errMsg) => {
          autoRepairsRef.current.delete(handle);
          /* the original card keeps its diagnostic — nothing is hidden */
          updatePermission(msgIdx, permId, (cur) => ({
            ...cur,
            repairing: false,
            repairNote: undefined,
            repairError: `Auto-repair failed — ${sanitizeToastError(errMsg)}`,
          }));
        },
        onCancelled: () => {
          autoRepairsRef.current.delete(handle);
          updatePermission(msgIdx, permId, (cur) => ({
            ...cur,
            repairing: false,
            repairNote: undefined,
            repairError: 'Auto-repair cancelled.',
          }));
        },
      }
    );
    autoRepairsRef.current.add(handle);
  };

  /**
   * Computes a read-only preview diff + compiler verdict for a file card.
   *
   * The region is resolved by the bridge (`locate: true`), not here. The pane
   * cannot know which function a fragment belongs to, and its old guess —
   * "anchor on a declaration, else replace the whole file" — is exactly what
   * made a same-file edit either destructive or impossible.
   */
  const previewPermissionDiff = async (msgIdx: number, item: PermissionItem) => {
    if (!ai || item.action.kind === 'run_command') return;
    const targetPath = normalizeWorkspacePath(item.editablePath ?? item.action.path);
    if (!targetPath || !isSafeWorkspacePath(targetPath)) return;

    let baseline = '';
    if (item.action.kind === 'edit_file') {
      const openTab = state.tabs.find((t) => t.path === targetPath);
      if (openTab) {
        baseline = openTab.content;
      } else {
        try {
          baseline = (await api.readFile(targetPath)).content;
        } catch {
          baseline = '';
        }
      }
    }

    ai.propose(
      { text: baseline, path: targetPath, proposed: item.action.content, locate: true },
      {
        onDone: (res) => {
          updatePermission(msgIdx, item.id, (cur) => ({
            ...cur,
            proposal: res.proposal ?? null,
            proposeError: res.proposal ? undefined : 'the bridge could not place this code in the file',
            diagnostic: res.diagnostic ?? null,
          }));
          if (res.proposal && !res.proposal.valid) {
            void autoRepairPermission(msgIdx, item.id, targetPath, baseline, res.proposal, res.diagnostic ?? null);
          }
        },
        onError: (message) => {
          updatePermission(msgIdx, item.id, (cur) => ({ ...cur, proposeError: message }));
        },
      }
    );
  };

  /** Executes a permission card only after the user clicks Allow. */
  const approvePermission = async (msgIdx: number, item: PermissionItem) => {
    updatePermission(msgIdx, item.id, (cur) => ({ ...cur, status: 'running' }));
    if (item.action.kind === 'write_file') {
      const targetPath = normalizeWorkspacePath(item.editablePath ?? item.action.path);
      if (!isSafeWorkspacePath(targetPath)) {
        onToast(`Unsafe file path: ${targetPath}`, 'error');
        updatePermission(msgIdx, item.id, (cur) => ({ ...cur, status: 'failed' }));
        return;
      }
      const ok = await onCreateFile(targetPath, item.action.content);
      updatePermission(msgIdx, item.id, (cur) => ({ ...cur, status: ok ? 'allowed' : 'failed' }));
      return;
    }

    if (item.action.kind === 'edit_file') {
      const targetPath = normalizeWorkspacePath(item.editablePath ?? item.action.path);
      if (!isSafeWorkspacePath(targetPath)) {
        onToast(`Unsafe file path: ${targetPath}`, 'error');
        updatePermission(msgIdx, item.id, (cur) => ({ ...cur, status: 'failed' }));
        return;
      }
      // The last line of defence moved to the bridge: it is the only side that
      // knows where the fragment belongs. If it could not place the code, there
      // is no safe region to write, so nothing is written.
      if (!item.proposal) {
        onToast(
          item.proposeError ??
            'This change could not be placed in the file — ask the AI to name the function or class it edits.',
          'error'
        );
        updatePermission(msgIdx, item.id, (cur) => ({ ...cur, status: 'failed' }));
        return;
      }
      const ok = await onUpdateFile(targetPath, item.proposal.proposed, item.proposal);
      updatePermission(msgIdx, item.id, (cur) => ({ ...cur, status: ok ? 'allowed' : 'failed' }));
      return;
    }

    const parsed = item.action.parsed;
    if (!parsed.valid) {
      onToast(parsed.reason, 'error');
      updatePermission(msgIdx, item.id, (cur) => ({ ...cur, status: 'failed' }));
      return;
    }

    const res = await onRunCommand({
      action: parsed.action,
      file: parsed.file,
      engine: parsed.engine,
      jit: parsed.jit,
      displayCommand: parsed.displayCommand,
    });
    updatePermission(msgIdx, item.id, (cur) => ({
      ...cur,
      status: res.ok ? 'allowed' : 'failed',
      result: res,
    }));
  };

  const denyPermission = (msgIdx: number, permId: string) => {
    updatePermission(msgIdx, permId, (cur) => ({ ...cur, status: 'denied' }));
  };

  // ---------------------------------------------------------------- chat

  /** Files and virtual context tokens (`@problems`, `@selection`, `@terminal`) the `@` picker offers. */
  const atCandidates = useMemo(() => {
    if (atQuery === null) return [];
    const special = ['@problems', '@selection', '@terminal'];
    const all = [...special, ...flattenFiles(state.tree)];
    const q = atQuery.toLowerCase();
    const hits = q ? all.filter((p) => p.toLowerCase().includes(q)) : all;
    const rank = (p: string) => (p.startsWith('@') ? 0 : /\.(matrix|mt)$/i.test(p) ? 1 : 2);
    return hits
      .slice()
      .sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b))
      .slice(0, 30);
  }, [atQuery, state.tree]);

  /** Splices the `@query` at the active caret (instead of always end of box). */
  const attachFile = useCallback((file: string) => {
    const span = atSpanRef.current;
    setInput((cur) => {
      if (span && span.end <= cur.length && cur[span.start] === '@') {
        const before = cur.slice(0, span.start).replace(/\s+$/, '');
        const after = cur.slice(span.end).replace(/^\s+/, '');
        return before && after ? `${before} ${after}` : before || after;
      }
      return cur.replace(/(^|\s)@[\w./-]*$/, '$1').replace(/\s+$/, '');
    });
    atSpanRef.current = null;
    setAttached((cur) => (cur.includes(file) ? cur : [...cur, file]));
    setAtQuery(null);
    setAtIndex(0);
    taRef.current?.focus();
  }, []);

  const chatCandidatesPre = useMemo(
    () => models.filter((m) => (m.tasks ?? [m.task]).includes('chat')),
    [models]
  );
  const preferredPre = chatCandidatesPre.some((m) => m.id === state.ai.preferredChatModelId)
    ? state.ai.preferredChatModelId
    : (chatCandidatesPre.find((m) => m.recommended && m.usable !== false && m.present)?.id ??
      chatCandidatesPre.find((m) => m.usable !== false && m.present)?.id ??
      null);
  const activeModelObj = models.find((m) => m.id === preferredPre) ?? null;
  const effectiveCtxTokens = state.ai.ctxTokens ?? activeModelObj?.contextTokens ?? 8192;
  const budgets = useMemo(() => contextBudgetsFor(effectiveCtxTokens), [effectiveCtxTokens]);

  const slashQuery = useMemo(() => {
    if (!input.startsWith('/')) return null;
    const m = /^\/([a-z]*)$/i.exec(input);
    return m ? m[1].toLowerCase() : null;
  }, [input]);

  const slashCandidates = useMemo(() => {
    if (slashQuery === null) return [];
    return SLASH_COMMANDS.filter((c) => c.cmd.slice(1).startsWith(slashQuery));
  }, [slashQuery]);

  /**
   * Context size estimate beside the model picker, counting system prompt overhead (~6 KB),
   * bounded conversation history, active file/selection, and current draft/attachments.
   */
  const contextEstimate = useMemo(() => {
    const target = onGetTarget();
    const activeChars = Math.min(12_000, target?.selectionText.length || target?.text.length || 0);
    const histChars = historyPairs(messages, budgets.historyMsgChars)
      .slice(-budgets.maxHistoryMsgs)
      .reduce((n, m) => n + m.content.length, 0);
    const attachOverhead = attached.length * 1500;
    const totalChars = 6000 + histChars + activeChars + input.length + attachOverhead;
    return Math.ceil(totalChars / 4);
  }, [messages, input, attached.length, budgets.historyMsgChars, budgets.maxHistoryMsgs, onGetTarget]);

  const sendChat = async (
    raw: string,
    baseOverride?: ChatMessage[],
    attachOverride?: string[],
    replaceIndex?: number
  ) => {
    if (!ai || !state.ai.enabled || busy) return;
    const trimmed = raw.trim();
    if (!trimmed) return;

    // Dispatch composer slash commands.
    if (replaceIndex === undefined && trimmed === '/clear') {
      setInput('');
      newConversation();
      return;
    }
    const slashMatch = replaceIndex === undefined ? /^\/(fix|explain|refactor|generate)\b([\s\S]*)$/i.exec(trimmed) : null;
    if (slashMatch) {
      const cmd = slashMatch[1].toLowerCase();
      const arg = slashMatch[2].trim();
      setInput('');
      if (cmd === 'fix') {
        if (activeDiagnostics.length) fixProblems();
        else onToast('No diagnostics in this file. Save (Ctrl+S) first.', 'info');
      } else if (cmd === 'explain') {
        runExplain(arg);
      } else if (cmd === 'refactor') {
        runCodeTask('refactor', arg);
      } else if (cmd === 'generate') {
        runCodeTask('generate', arg);
      }
      return;
    }

    const text = trimmed;
    const inPlace = typeof replaceIndex === 'number' && replaceIndex >= 0 && replaceIndex < messages.length;
    if (!inPlace) setInput('');
    const files = (attachOverride ?? (inPlace ? [] : attached)).slice();
    const snippets = inPlace ? [] : attachedSnippets.slice();
    if (files.length && !inPlace) setAttached([]);
    if (snippets.length && !inPlace) setAttachedSnippets([]);

    const base =
      baseOverride ??
      (inPlace
        ? messages.slice(0, Math.max(0, replaceIndex - 1))
        : editingIndex === null
          ? messages
          : messages.slice(0, editingIndex));
    if (!inPlace && editingIndex !== null) {
      const droppedSlice = messages.slice(editingIndex);
      const scopedPaths = collectChangedPathsInMessages(droppedSlice);
      if (scopedPaths.length) {
        const list = scopedPaths.slice(0, 6).join(', ');
        const more = scopedPaths.length > 6 ? ` and ${scopedPaths.length - 6} more` : '';
        const revert = window.confirm(
          `This message is being replaced, affecting AI changes to ${list}${more}.\n\nRevert those changes? (Cancel keeps the changes and still re-asks.)`
        );
        if (revert) {
          for (const p of scopedPaths) await onRevertChange(p);
        }
      }
      setMessages(base);
      setEditingIndex(null);
    }
    const history = historyPairs(base, budgets.historyMsgChars);
    const boundedHistory = history.slice(-budgets.maxHistoryMsgs);
    const knownPaths = collectKnownPaths(
      state.tree,
      state.tabs.map((t) => t.path)
    );
    const retryMeta = { kind: 'chat' as const, prompt: text, attached: files.length ? files : undefined };
    const targetMsgIdx = inPlace ? replaceIndex : base.length + 1;
    if (inPlace) {
      beginInPlace(replaceIndex, undefined, retryMeta);
    } else {
      begin(text, undefined, retryMeta, files);
    }

    const target = onGetTarget();
    const selection = onGetSelection() ?? '';
    const diagnosticsText = activeDiagnostics.length
      ? activeDiagnostics
          .slice(0, 12)
          .map((d) => `${d.severity.toUpperCase()} ${d.code} L${d.line}:${d.col} ${d.message}`)
          .join('\n')
      : '';
    const terminalText = state.output.length
      ? state.output
          .slice(-30)
          .map((o) => o.text)
          .join('')
          .slice(-4000)
      : '';
    const rawAttachmentBlock = await buildAttachmentBlock(files, {
      budgets,
      diagnosticsText,
      selectionText: selection,
      terminalText,
    });
    const snippetBlock = snippets
      .map((s) => `Lines from \`${formatLineRef(s.path, s.startLine, s.endLine)}\`:\n\`\`\`${s.language}\n${s.code}\n\`\`\``)
      .join('\n\n');
    const attachmentBlock = [rawAttachmentBlock, snippetBlock].filter(Boolean).join('\n\n');
    const message = attachmentBlock ? `${text}\n\n${attachmentBlock}` : text;
    cancelAutoRepairs();
    cancelRef.current = ai.chat(
      {
        message,
        messages: boundedHistory.length ? [...boundedHistory, { role: 'user', content: message }] : undefined,
        path: target?.path,
        text: selection.trim() ? undefined : target?.text,
        selection: selection.trim() ? selection : undefined,
        project: state.ai.projectContext,
      },
      {
        onToken: (delta) => appendTokenAt(targetMsgIdx, delta),
        onDone: (result) => {
          const body = result.text.trim() || '(empty response)';
          const replyText = result.incomplete
            ? `${body}\n\n[incomplete — the reply hit the token limit]`
            : body;
          const proposed = extractProposedActions(text, replyText, target?.path ?? state.activePath, knownPaths);
          const permissions: PermissionItem[] = proposed.map((act) => ({
            id: act.id,
            action: act,
            editablePath: act.kind === 'write_file' ? act.path : undefined,
            status: 'pending',
          }));
          finishMessageAt(targetMsgIdx, {
            content: replyText,
            permissions: permissions.length > 0 ? permissions : undefined,
            meta: [
              result.continuations ? `continued ${result.continuations}×` : '',
              result.genTokPerSec ? `${result.genTokPerSec} tok/s` : '',
            ]
              .filter(Boolean)
              .join(' · ') || undefined,
            retry: retryMeta,
          });
          for (const item of permissions) {
            if (item.action.kind === 'write_file' || item.action.kind === 'edit_file') {
              void previewPermissionDiff(targetMsgIdx, item);
            }
          }
          settle();
        },
        onError: (message) => {
          finishMessageAt(targetMsgIdx, {
            content: message,
            error: true,
            retry: retryMeta,
          });
          settle();
        },
        onCancelled: () => {
          finishMessageAt(targetMsgIdx, { content: 'Cancelled.' });
          settle();
        },
      }
    ).cancel;
  };

  /**
   * Chat reply → approval card. The model already wrote the code; this asks the
   * bridge to diff it against the live buffer and run `spidr check` on the
   * candidate file, so a chat snippet gets the same gate as Generate.
   *
   * Region semantics are deliberately conservative: replace the selection when
   * there is one, otherwise insert at the cursor. A chat answer is a snippet,
   * so it must never be allowed to overwrite the whole buffer the way Generate
   * does when nothing is selected.
   */
  const proposeChatCode = (index: number, code: string) => {
    if (!ai || !state.ai.enabled) return;
    const target = onGetTarget();
    if (!target) {
      onToast('Open a file first.', 'warning');
      return;
    }
    const hasSelection = (onGetSelection() ?? '').trim().length > 0;
    const start = hasSelection ? target.start : target.cursor;
    const end = hasSelection ? target.end : target.cursor;
    let proposed = code;
    if (!hasSelection && start === end) {
      if (start > 0 && target.text[start - 1] !== '\n' && !proposed.startsWith('\n')) {
        proposed = '\n' + proposed;
      }
      if (end < target.text.length && target.text[end] !== '\n' && proposed.includes('\n') && !proposed.endsWith('\n')) {
        proposed = proposed + '\n';
      }
    }
    setProposing(index);
    ai.propose(
      // With no selection the fragment is located by the bridge: if it quotes an
      // existing function it replaces that function, and if it is new code it
      // inserts at the cursor. Sending a bare cursor offset as the region is
      // what made "change this function" insert a duplicate instead.
      { text: target.text, path: target.path, regionStart: start, regionEnd: end, proposed, locate: !hasSelection },
      {
        onDone: (result) => {
          setProposing(null);
          if (!result.proposal) {
            onToast('The bridge returned no proposal.', 'error');
            return;
          }
          setMessages((prev) =>
            prev.map((m, i) =>
              i === index ? { ...m, proposal: result.proposal ?? undefined, proposalStatus: 'pending' } : m
            )
          );
        },
        onError: (message) => {
          setProposing(null);
          onToast(message, 'error');
        },
      }
    );
  };

  /**
   * Chat reply describing a NEW file → same gate, different destination.
   * Validated as a whole program (empty baseline, so the parser judges the
   * snippet as a file), then written by App on approval — never by the model.
   */
  const proposeNewFile = (index: number, name: string, code: string) => {
    if (!ai || !state.ai.enabled) return;
    setProposing(index);
    ai.propose(
      { text: '', path: name, regionStart: 0, regionEnd: 0, proposed: code },
      {
        onDone: (result) => {
          setProposing(null);
          if (!result.proposal) {
            onToast('The bridge returned no proposal.', 'error');
            return;
          }
          setMessages((prev) =>
            prev.map((m, i) =>
              i === index
                ? { ...m, proposal: result.proposal ?? undefined, proposalStatus: 'pending', newFile: true }
                : m
            )
          );
        },
        onError: (message) => {
          setProposing(null);
          onToast(message, 'error');
        },
      }
    );
  };

  // ------------------------------------------------- generate / refactor
  const runCodeTask = (kind: 'generate' | 'refactor', instruction: string, replaceIndex?: number) => {
    if (!ai || !state.ai.enabled || busy) return;
    const target = onGetTarget();
    if (!target) {
      onToast('Open a file first.', 'warning');
      return;
    }
    const hasSelection = target.selectionText.trim().length > 0;
    const start = hasSelection ? target.start : target.text.trim() ? 0 : target.cursor;
    const end = hasSelection ? target.end : target.text.trim() ? target.text.length : target.cursor;
    const regionEmpty = !target.text.slice(start, end).trim();
    if (regionEmpty && (kind === 'refactor' || !instruction.trim())) {
      onToast(
        kind === 'refactor'
          ? 'The target region is empty — select some code first.'
          : 'Describe what to generate, or open a file with code.',
        'warning'
      );
      return;
    }

    if (replaceIndex === undefined) setInput('');
    const label = instruction.trim()
      ? instruction.trim()
      : kind === 'generate'
        ? 'Generate code for this region'
        : 'Refactor this region';
    const metaLabel = `${kind} · ${hasSelection ? 'selection' : regionEmpty ? 'empty file' : 'whole file'}`;
    const inPlace = typeof replaceIndex === 'number' && replaceIndex >= 0 && replaceIndex < messages.length;
    const targetMsgIdx = inPlace ? replaceIndex : messages.length + 1;
    if (inPlace) {
      beginInPlace(replaceIndex, metaLabel, { kind, prompt: instruction });
    } else {
      begin(label, metaLabel, { kind, prompt: instruction });
    }

    const handlers = {
      onToken: (delta: string) => appendTokenAt(targetMsgIdx, delta),
      onDone: (result: any) => {
        finishMessageAt(targetMsgIdx, {
          content: result.text.trim() || '(empty response)',
          proposal: result.proposal ?? undefined,
          proposalStatus: result.proposal ? 'pending' : undefined,
          meta: `${kind} · ${result.totalMs ?? '?'} ms${result.proposal ? (result.proposal.valid ? '' : ' · check failed') : ''}${
            result.continuations ? ` · continued ${result.continuations}×` : ''
          }`,
          retry: { kind, prompt: instruction },
        });
        settle();
      },
      onError: (message: string) => {
        finishMessageAt(targetMsgIdx, { content: message, error: true, retry: { kind, prompt: instruction } });
        settle();
      },
      onCancelled: () => {
        finishMessageAt(targetMsgIdx, { content: 'Cancelled.' });
        settle();
      },
    };

    const request = {
      instruction,
      text: target.text,
      path: target.path,
      regionStart: start,
      regionEnd: end,
      project: state.ai.projectContext,
    };
    const handle = kind === 'generate' ? ai.generate(request, handlers) : ai.refactor(request, handlers);
    cancelRef.current = handle.cancel;
  };

  // ------------------------------------------------------------ agent
  const runAgent = (instruction: string, replaceIndex?: number) => {
    if (!ai || !state.ai.enabled || busy) return;
    const text = instruction.trim();
    if (!text) {
      onToast('Describe the change you want across files.', 'warning');
      return;
    }
    if (replaceIndex === undefined) setInput('');
    const target = onGetTarget();
    const inPlace = typeof replaceIndex === 'number' && replaceIndex >= 0 && replaceIndex < messages.length;
    const targetMsgIdx = inPlace ? replaceIndex : messages.length + 1;
    if (inPlace) {
      beginInPlace(replaceIndex, 'agent · multi-file', { kind: 'agent', prompt: text });
    } else {
      begin(text, 'agent · multi-file', { kind: 'agent', prompt: text });
    }
    cancelRef.current = ai.agent(
      { instruction: text, text: target?.text, path: target?.path },
      {
        onToken: (delta) => appendTokenAt(targetMsgIdx, delta),
        onDone: (result) => {
          const all = result.proposals ?? [];
          const usable = all.filter((p) => !p.error);
          const failed = all.filter((p) => p.error);
          finishMessageAt(targetMsgIdx, {
            content: result.text.trim(),
            agentProposals: all.length ? all : undefined,
            agentStatus: Object.fromEntries(usable.map((p) => [p.path, 'pending' as ProposalStatus])),
            meta: `agent · ${usable.length} file${usable.length === 1 ? '' : 's'}${
              failed.length ? ` · ${failed.length} skipped` : ''
            }`,
            retry: { kind: 'agent', prompt: text },
          });
          settle();
        },
        onError: (message) => {
          finishMessageAt(targetMsgIdx, { content: message, error: true, retry: { kind: 'agent', prompt: text } });
          settle();
        },
        onCancelled: () => {
          finishMessageAt(targetMsgIdx, { content: 'Cancelled.' });
          settle();
        },
      }
    ).cancel;
  };

  const applyAgentProposal = (index: number, p: AgentProposal) => {
    const fn = p.isNewFile ? onCreateFile(p.path, p.proposed) : onUpdateFile(p.path, p.text ?? p.proposed, p);
    void fn.then((ok) => {
      setMessages((prev) =>
        prev.map((m, i) =>
          i === index ? { ...m, agentStatus: { ...(m.agentStatus ?? {}), [p.path]: ok ? 'applied' : 'rejected' } } : m
        )
      );
      onToast(
        ok ? `${p.isNewFile ? 'Created' : 'Updated'} ${p.path}` : `Could not ${p.isNewFile ? 'create' : 'update'} ${p.path}`,
        ok ? 'success' : 'error'
      );
    });
  };

  const rejectAgentProposal = (index: number, p: AgentProposal) => {
    setMessages((prev) =>
      prev.map((m, i) =>
        i === index ? { ...m, agentStatus: { ...(m.agentStatus ?? {}), [p.path]: 'rejected' } } : m
      )
    );
  };

  // ------------------------------------------------------------ autonomous dual-master mission

  const runMission = (instruction: string, skipConfirm = false, replaceIndex?: number) => {
    if (!ai || !state.ai.enabled || busy) return;
    const text = instruction.trim();
    if (!text) {
      onToast('Describe the engineering mission in the prompt box first.', 'warning');
      return;
    }
    if (!skipConfirm) {
      const proceed = window.confirm(
        'Autonomous Mission will plan, edit workspace files, and run compiler checks with checkpoint rollback.\n\nStart autonomous mission?'
      );
      if (!proceed) return;
    }
    if (replaceIndex === undefined) setInput('');
    const target = onGetTarget();
    const inPlace = typeof replaceIndex === 'number' && replaceIndex >= 0 && replaceIndex < messages.length;
    const targetMsgIdx = inPlace ? replaceIndex : messages.length + 1;
    if (inPlace) {
      beginInPlace(replaceIndex, 'mission · Bonsai 9B + Qwen2.5 7B', { kind: 'mission', prompt: text });
    } else {
      begin(text, 'mission · Bonsai 9B + Qwen2.5 7B', { kind: 'mission', prompt: text });
    }
    setMissionState({
      active: true,
      runId: null,
      status: 'running',
      state: 'INTAKE_AND_GROUND',
      actor: 'orchestrator',
      message: 'Initializing Dual-Master Mission…',
      checkpointId: null,
      events: [],
      expanded: true,
    });
    cancelRef.current = ai.missionStart(
      {
        goal: text,
        task: 'multifile',
        profile: 'max',
        path: target?.path,
        text: target?.text,
      },
      {
        onMissionEvent: (evt) => {
          setMissionState((prev) => ({
            active: evt.state !== 'COMPLETED' && evt.state !== 'ESCALATED' && evt.state !== 'CANCELLED',
            runId: evt.runId ?? prev?.runId ?? null,
            status: evt.state === 'COMPLETED' ? 'completed' : evt.state === 'ESCALATED' ? 'escalated' : 'running',
            state: evt.state,
            actor: evt.actor ?? prev?.actor ?? null,
            message: evt.message ?? prev?.message ?? '',
            checkpointId: evt.checkpointId ?? prev?.checkpointId ?? null,
            events: [...(prev?.events ?? []).slice(-11), evt],
            expanded: prev?.expanded ?? true,
          }));
        },
        onDone: (result) => {
          const all = result.proposals ?? [];
          const usable = all.filter((p) => !p.error);
          if (onRecordAiChange) {
            for (const p of usable) {
              if (p.path && p.original !== undefined && (p.text ?? p.proposed) !== undefined) {
                onRecordAiChange(p.path, p.original, p.text ?? p.proposed, 'mission', result.runId ?? undefined);
              }
            }
          }
          setMissionState((prev) =>
            prev
              ? {
                  ...prev,
                  active: false,
                  runId: result.runId ?? prev.runId,
                  status: result.missionStatus ?? (result.valid ? 'completed' : 'done'),
                  checkpointId: result.checkpointId ?? prev.checkpointId,
                }
              : prev
          );
          finishMessageAt(targetMsgIdx, {
            content: result.text.trim() || 'Autonomous mission finished.',
            agentProposals: all.length ? all : undefined,
            agentStatus: Object.fromEntries(usable.map((p) => [p.path, 'applied' as ProposalStatus])),
            meta: `mission · ${usable.length} verified file${usable.length === 1 ? '' : 's'}`,
            retry: { kind: 'mission', prompt: text },
          });
          settle();
        },
        onError: (message) => {
          setMissionState((prev) => (prev ? { ...prev, active: false, status: 'error', message } : prev));
          finishMessageAt(targetMsgIdx, { content: message, error: true, retry: { kind: 'mission', prompt: text } });
          settle();
        },
        onCancelled: () => {
          setMissionState((prev) => (prev ? { ...prev, active: false, status: 'cancelled', message: 'Cancelled.' } : prev));
          finishMessageAt(targetMsgIdx, { content: 'Mission cancelled.' });
          settle();
        },
      }
    ).cancel;
  };

  const rollbackMission = (runId: string, checkpointId?: string | null) => {
    if (!ai || !runId || busy) return;
    ai.missionRollback(
      { runId, checkpointId: checkpointId ?? undefined },
      {
        onDone: (res) => {
          onToast(res.text || `Rolled back to ${res.checkpointId}`, 'success');
          setMissionState((prev) =>
            prev ? { ...prev, status: 'rolled_back', message: res.text || 'Rolled back cleanly' } : prev
          );
        },
        onError: (err) => onToast(`Rollback failed: ${err}`, 'error'),
      }
    );
  };

  // ------------------------------------------------------ explain / diagnose

  const runExplain = (question?: string, replaceIndex?: number) => {
    if (!ai || !state.ai.enabled || busy) return;
    const target = onGetTarget();
    const selection = onGetSelection();
    const code = selection ?? target?.text ?? '';
    if (!code.trim()) {
      onToast('Select code to explain, or open a file.', 'warning');
      return;
    }
    if (replaceIndex === undefined && question?.trim()) setInput('');
    const inPlace = typeof replaceIndex === 'number' && replaceIndex >= 0 && replaceIndex < messages.length;
    const targetMsgIdx = inPlace ? replaceIndex : messages.length + 1;
    if (inPlace) {
      beginInPlace(replaceIndex, 'explain', { kind: 'explain', prompt: question ?? '' });
    } else {
      begin(question?.trim() || 'Explain this code', 'explain', { kind: 'explain', prompt: question ?? '' });
    }
    cancelRef.current = ai.explain(
      {
        question,
        selection: code,
        path: target?.path,
        text: target?.text,
        project: state.ai.projectContext,
      },
      {
        onToken: (delta) => appendTokenAt(targetMsgIdx, delta),
        onDone: (result) => {
          finishMessageAt(targetMsgIdx, {
            content: result.text.trim() || '(empty response)',
            meta: result.continuations ? `explain · continued ${result.continuations}×` : 'explain',
            retry: { kind: 'explain', prompt: question ?? '' },
          });
          settle();
        },
        onError: (message) => {
          finishMessageAt(targetMsgIdx, { content: message, error: true, retry: { kind: 'explain', prompt: question ?? '' } });
          settle();
        },
        onCancelled: () => {
          finishMessageAt(targetMsgIdx, { content: 'Cancelled.' });
          settle();
        },
      }
    ).cancel;
  };

  const runDiagnose = (
    diagnostics: Array<Record<string, unknown>>,
    path?: string,
    text?: string,
    replaceIndex?: number
  ) => {
    if (!ai || !state.ai.enabled || busy) return;
    if (!diagnostics.length) {
      onToast('No diagnostics to explain. Save the file (Ctrl+S) to run the compiler check.', 'info');
      return;
    }
    const retryMeta = { kind: 'diagnose' as const, prompt: '', diagnostics, path, text };
    const inPlace = typeof replaceIndex === 'number' && replaceIndex >= 0 && replaceIndex < messages.length;
    const targetMsgIdx = inPlace ? replaceIndex : messages.length + 1;
    if (inPlace) {
      beginInPlace(replaceIndex, 'diagnose', retryMeta);
    } else {
      begin(`Explain: ${String(diagnostics[0].message ?? 'this problem')}`, 'diagnose', retryMeta);
    }
    cancelRef.current = ai.diagnose(
      { diagnostics, path, text, project: state.ai.projectContext },
      {
        onToken: (delta) => appendTokenAt(targetMsgIdx, delta),
        onDone: (result) => {
          finishMessageAt(targetMsgIdx, {
            content: result.text.trim() || '(empty response)',
            retry: retryMeta,
          });
          settle();
        },
        onError: (message) => {
          finishMessageAt(targetMsgIdx, {
            content: message,
            error: true,
            retry: retryMeta,
          });
          settle();
        },
        onCancelled: () => {
          finishMessageAt(targetMsgIdx, { content: 'Cancelled.' });
          settle();
        },
      }
    ).cancel;
  };

  const fixProblems = () => {
    if (!activeDiagnostics.length) {
      onToast('No problems in this file. Save (Ctrl+S) to run the compiler check.', 'info');
      return;
    }
    const target = onGetTarget();
    // Feed the structured diagnostics verbatim (§5D) — the fields carry the
    // line, column and help text that a flattened string would lose.
    runDiagnose(
      activeDiagnostics.slice(0, 5).map((d) => ({
        severity: d.severity,
        code: d.code,
        phase: d.phase,
        message: d.message,
        line: d.line,
        col: d.col,
        help: d.help,
        source: d.source,
      })),
      target?.path ?? state.activePath ?? undefined,
      target?.text
    );
  };

  // -------------------------------------------- requests queued elsewhere

  useEffect(() => {
    const req = state.aiRequest;
    if (!req || consumedRef.current === req.nonce || !ai) return;
    consumedRef.current = req.nonce;
    dispatch({ type: 'consumeAiRequest' });

    if (!state.ai.enabled) {
      onToast('AI is disabled — enable it to run this action.', 'warning');
      return;
    }
    if (busy) {
      onToast('AI is busy — wait for the current reply or click Stop.', 'warning');
      return;
    }

    if (req.kind === 'diagnose') {
      const diagnostics = (req.payload.diagnostics as Array<Record<string, unknown>>) ?? [];
      runDiagnose(diagnostics, req.payload.path as string, req.payload.text as string);
    } else if (req.kind === 'explain') {
      runExplain(String(req.payload.question ?? ''));
    } else if (req.kind === 'generate' || req.kind === 'refactor') {
      runCodeTask(req.kind, String(req.payload.instruction ?? ''));
    }
    // The handlers close over current state by design: the effect runs after
    // render, so `busy` and `state.ai` are the values this request should see.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.aiRequest, ai]);

  // ---------------------------------------------------------------- render

  const insert = (text: string) => {
    const code = extractCode(text) ?? text;
    if (code) onInsertCode(code);
  };

  const applyProposal = (index: number, proposal: Proposal) => {
    // A "new file" proposal writes a path, it does not edit a buffer — routing
    // it through onApplyProposal would look for a model that does not exist yet
    // and silently fail.
    if (messages[index]?.newFile) {
      void onCreateFile(proposal.path, proposal.proposed).then((ok) => {
        setMessages((prev) =>
          prev.map((m, i) => (i === index ? { ...m, proposalStatus: ok ? 'applied' : 'rejected' } : m))
        );
      });
      return;
    }
    const ok = onApplyProposal(proposal);
    // By index, not by object identity: a token arriving between render and
    // click replaces the message objects, and an identity match would then
    // silently miss and leave the card showing "pending" after it was applied.
    setMessages((prev) =>
      prev.map((m, i) => (i === index ? { ...m, proposalStatus: ok ? 'applied' : 'rejected' } : m))
    );
    if (ok) onToast('Applied to the buffer — Ctrl+S to save.', 'success');
    else onToast('Could not apply: the buffer changed since the proposal was made.', 'error');
  };

  const rejectProposal = (index: number) => {
    setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, proposalStatus: 'rejected' } : m)));
  };

  /**
   * Undo, redo and revert act on the *journal*, not on this message.
   *
   * The transcript is a record of what was asked, not a document the user
   * edits: undoing an applied card puts the buffer back and flips the card to
   * "undone", so the receipt stays honest. The work itself is done by App,
   * which owns the journal and the buffer.
   */
  const undoProposal = async (index: number, path: string) => {
    const ok = await onUndoChange(path || activePath || '');
    if (ok) setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, proposalStatus: 'undone' } : m)));
  };

  const redoProposal = async (index: number, path: string) => {
    const ok = await onRedoChange(path || activePath || '');
    if (ok) setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, proposalStatus: 'applied' } : m)));
  };

  const revertProposal = async (index: number, path: string) => {
    const ok = await onRevertChange(path || activePath || '');
    // `reverted`, not `undone`: a revert clears the journal entry in both
    // directions, so the card must not offer a Redo that cannot work.
    if (ok) setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, proposalStatus: 'reverted' } : m)));
  };

  const undoAgentProposal = async (index: number, p: AgentProposal) => {
    const ok = await onUndoChange(p.path);
    if (!ok) return;
    setMessages((prev) =>
      prev.map((m, i) =>
        i === index ? { ...m, agentStatus: { ...(m.agentStatus ?? {}), [p.path]: 'undone' as ProposalStatus } } : m
      )
    );
  };

  const revertAgentProposal = async (index: number, p: AgentProposal) => {
    const ok = await onRevertChange(p.path);
    if (!ok) return;
    setMessages((prev) =>
      prev.map((m, i) =>
        i === index
          ? { ...m, agentStatus: { ...(m.agentStatus ?? {}), [p.path]: 'reverted' as ProposalStatus } }
          : m
      )
    );
  };

  const redoAgentProposal = async (index: number, p: AgentProposal) => {
    const ok = await onRedoChange(p.path);
    if (!ok) return;
    setMessages((prev) =>
      prev.map((m, i) =>
        i === index ? { ...m, agentStatus: { ...(m.agentStatus ?? {}), [p.path]: 'applied' as ProposalStatus } } : m
      )
    );
  };

  /**
   * Applies every pending file in a multi-file turn, in order.
   *
   * Sequential on purpose: each write re-reads its baseline from disk, and two
   * concurrent writes to the same project would race the compiler check that
   * every card carries.
   */
  const applyAllAgent = async (index: number, list: AgentProposal[]) => {
    for (const p of list) {
      if (p.error) continue;
      const status = messages[index]?.agentStatus?.[p.path];
      if (status !== 'pending') continue;
      // eslint-disable-next-line no-await-in-loop
      const op = p.isNewFile ? onCreateFile(p.path, p.proposed) : onUpdateFile(p.path, p.text ?? p.proposed, p);
      // eslint-disable-next-line no-await-in-loop
      await op.then((ok) => {
        setMessages((prev) =>
          prev.map((m, i) =>
            i === index
              ? { ...m, agentStatus: { ...(m.agentStatus ?? {}), [p.path]: (ok ? 'applied' : 'rejected') as ProposalStatus } }
              : m
          )
        );
      });
    }
  };

  /** Replays any turn IN PLACE inside the existing conversation without appending duplicate messages or spawning a new thread. */
  const replayTurnAt = (index: number, replay: NonNullable<ChatMessage['retry']>) => {
    if (busy) return;
    if (replay.kind === 'chat') {
      const base = messages.slice(0, Math.max(0, index - 1));
      void sendChat(replay.prompt, base, replay.attached, index);
    } else if (replay.kind === 'explain') {
      runExplain(replay.prompt, index);
    } else if (replay.kind === 'diagnose' && replay.diagnostics) {
      runDiagnose(replay.diagnostics, replay.path, replay.text, index);
    } else if (replay.kind === 'agent') {
      runAgent(replay.prompt, index);
    } else if (replay.kind === 'mission') {
      runMission(replay.prompt, true, index);
    } else if (replay.kind === 'generate' || replay.kind === 'refactor') {
      runCodeTask(replay.kind, replay.prompt, index);
    }
  };

  const retryMessage = (index: number, retry: NonNullable<ChatMessage['retry']>) => {
    replayTurnAt(index, retry);
  };

  const regenerate = (index: number) => {
    if (busy) return;
    const replay = messages[index]?.retry;
    if (!replay) {
      onToast('This turn has no stored request to replay.', 'warning');
      return;
    }
    replayTurnAt(index, replay);
  };

  /** Inserts text into the composer at the current caret/selection cleanly. */
  const insertTextIntoComposer = useCallback((rawInserted: string) => {
    const clean = normalizeCodeText(rawInserted);
    const ta = taRef.current;
    const curVal = latestRef.current.input;
    const start = ta?.selectionStart ?? curVal.length;
    const end = ta?.selectionEnd ?? start;
    const nextVal = curVal.slice(0, start) + clean + curVal.slice(end);
    const nextCaret = start + clean.length;
    setInput(nextVal);
    requestAnimationFrame(() => {
      if (!taRef.current) return;
      taRef.current.focus();
      taRef.current.setSelectionRange(nextCaret, nextCaret);
    });
  }, []);

  /** Strips accidental HTML error pages or verbose tags before showing a toast. */
  const sanitizeToastError = (raw: string): string => {
    const plain = String(raw || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return plain.slice(0, 140) || 'Magic Fix could not repair this block.';
  };

  /**
   * Short, human-readable reason for a failed/fallback repair, suitable for the
   * inline status bar: drops local filesystem paths and verbose tails.
   */
  const compactRepairReason = (raw: string): string => {
    const plain = sanitizeToastError(raw)
      .replace(/\s*\((?:expected|looked|searched|checked)\b.*$/i, '')
      .replace(/[A-Za-z]:\\[^\s)]+/g, '…')
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) return 'model unavailable';
    return plain.length > 96 ? `${plain.slice(0, 93).trim()}…` : plain;
  };

  /**
   * The chat model currently selected in the model switcher. Magic Fix and
   * Quick Fix send this id with every repair so the bridge answers from that
   * exact model instead of falling back to another engine.
   */
  const selectedModelIdForRepair = (): string | undefined => {
    const chatCandidates = models.filter((m) => (m.tasks ?? [m.task]).includes('chat'));
    const pref = state.ai.preferredChatModelId;
    if (pref && chatCandidates.some((m) => m.id === pref)) return pref;
    const fallback =
      chatCandidates.find((m) => m.recommended && m.usable !== false && m.present)?.id ??
      chatCandidates.find((m) => m.usable !== false && m.present)?.id ??
      state.ai.modelId ??
      null;
    return fallback ?? pref ?? state.ai.modelId ?? undefined;
  };

  const modelLabelForRepair = (modelId?: string): string =>
    modelId ? shortModelName(modelId) : 'selected AI model';

  const setFixStatus = (key: string, status: BlockFixStatus | null) => {
    setBlockFixStatus((prev) => {
      const next = { ...prev };
      if (status) next[key] = status;
      else delete next[key];
      return next;
    });
  };

  /**
   * Rebuilds the full repaired text from a repair proposal. `proposal.proposed`
   * is only the changed span (relative to the baseline we sent), never the
   * whole file — treating it as the whole block truncated the code.
   */
  const repairedTextFromProposal = (baseline: string, res: CompletionResult): string => {
    const prop = res.proposal;
    if (prop && prop.regionStart >= 0 && prop.regionEnd >= prop.regionStart) {
      return baseline.slice(0, prop.regionStart) + prop.proposed + baseline.slice(prop.regionEnd);
    }
    const raw = prop?.proposed || res.text;
    return raw ? stripCodeFence(raw).trim() : '';
  };

  /**
   * Inline Magic Fix / Quick Fix for any code block inside an assistant message:
   * updates the existing code block in place instead of opening a new turn.
   *
   * Always asks the selected AI model first (when AI is enabled). Local
   * transforms are only the fallback when the model cannot answer, so a click
   * on Magic Fix / Quick Fix always communicates with the selected model id.
   */
  const magicFixCodeBlock = (
    msgIdx: number,
    codeIdx: number,
    seg: { lang: string; code: string; path?: string },
    singleIssue?: MagicFixIssue,
    _forceAi = false
  ) => {
    const msg = messages[msgIdx];
    if (!msg) return;
    const key = `${msg.id}:${codeIdx}`;
    if (fixingBlocks[key]) return;

    const applyCodeToBlock = (finalCode: string, summary: string) => {
      const stripped = stripCodeFence(finalCode);
      if (stripped === seg.code) {
        const message = 'No changes applied — the suggested fix matches the existing code.';
        setFixStatus(key, { kind: 'info', message });
        onToast(message, 'info');
        return;
      }
      setMessages((prev) =>
        prev.map((m, idx) =>
          idx === msgIdx
            ? {
                ...m,
                content: replaceCodeBlockInMarkdown(m.content, codeIdx, stripped),
              }
            : m
        )
      );
      setBlockUndoMap((prev) => ({
        ...prev,
        [key]: { prevCode: seg.code, summary },
      }));
      setFixStatus(key, { kind: 'success', message: `Applied — ${summary}` });
      onToast(`Quick Fix applied inline (${summary})`, 'success');
    };

    const local = applyLocalMagicFixes(seg.code, seg.lang);
    const single = singleIssue ? applySingleIssueFix(seg.code, seg.lang, singleIssue) : null;
    const localFix = single?.changed ? single : local;
    const localSummary = single?.changed
      ? single.summary
      : local.appliedFixes.join(', ') || 'formatted';
    const scope = singleIssue ? `L${singleIssue.line} (${singleIssue.message})` : 'this block';

    if (!ai || !state.ai.enabled) {
      if (localFix.changed) {
        applyCodeToBlock(localFix.fixedCode, `Local fix · ${localSummary}`);
      } else {
        const message =
          'No changes applied — AI is off and no local rule matched. Turn AI on or download a model in the AI pane.';
        setFixStatus(key, { kind: 'warning', message });
        onToast(message, 'warning');
      }
      return;
    }

    const selectedModelId = selectedModelIdForRepair();
    const modelLabel = modelLabelForRepair(selectedModelId);
    setFixingBlocks((prev) => ({ ...prev, [key]: true }));
    setFixStatus(key, { kind: 'working', message: `Asking ${modelLabel} to fix ${scope}…` });
    onToast(`Quick Fix: asking ${modelLabel}…`, 'info');
    const targetPath = seg.path || activePath || 'magic.mt';
    ai.repair(
      {
        text: seg.code,
        path: targetPath,
        code: seg.code,
        candidate: seg.code,
        diagnostic: singleIssue
          ? { code: singleIssue.code, message: singleIssue.message, line: singleIssue.line }
          : null,
        instruction: singleIssue
          ? `Fix L${singleIssue.line} (${singleIssue.message}) cleanly inline and keep behavior intact.`
          : 'Fix any syntax or language issues inline and keep behavior intact.',
        modelId: selectedModelId,
        requireModel: true,
      },
      {
        onDone: (res) => {
          setFixingBlocks((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          const modelName = res.modelId ? shortModelName(res.modelId) : modelLabel;
          const finalCode = repairedTextFromProposal(seg.code, res);
          if (finalCode && stripCodeFence(finalCode) !== seg.code) {
            const summary =
              res.modelUsed === false
                ? `Compiler repair · ${modelName} unavailable${
                    res.modelError ? ` (${compactRepairReason(res.modelError)})` : ''
                  }`
                : `Fixed by ${modelName}`;
            applyCodeToBlock(finalCode, summary);
            return;
          }
          if (localFix.changed) {
            applyCodeToBlock(localFix.fixedCode, `Local fallback · ${localSummary}`);
            return;
          }
          const noChange =
            res.modelUsed === false && res.modelError
              ? `No changes applied — ${compactRepairReason(res.modelError)}`
              : `No changes applied — ${modelName} returned no changes; the code already looks clean.`;
          setFixStatus(key, { kind: res.modelUsed === false ? 'warning' : 'info', message: noChange });
          onToast(noChange, res.modelUsed === false ? 'warning' : 'info');
        },
        onError: (errMsg) => {
          setFixingBlocks((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          if (localFix.changed) {
            applyCodeToBlock(localFix.fixedCode, `Local fallback · ${localSummary}`);
          } else {
            const fail = `No changes applied — ${sanitizeToastError(errMsg)}`;
            setFixStatus(key, { kind: 'error', message: fail });
            onToast(fail, 'error');
          }
        },
      }
    );
  };

  /** Fixes ONLY `startLine..endLine` (1-indexed inclusive) inside a chat code block in place. */
  const magicFixCodeBlockLines = (
    msgIdx: number,
    codeIdx: number,
    seg: { lang: string; code: string; path?: string },
    startLine: number,
    endLine: number
  ) => {
    const msg = messages[msgIdx];
    if (!msg) return;
    const key = `${msg.id}:${codeIdx}`;
    if (fixingBlocks[key]) return;

    const rangeLabel = `L${startLine}${endLine > startLine ? `-L${endLine}` : ''}`;
    const rangeRes = applyMagicFixToLineRange(seg.code, seg.lang, startLine, endLine);
    const localLabel = rangeRes.appliedFixes.join(', ') || rangeLabel;

    const applyRange = (finalCode: string, summary: string) => {
      const stripped = stripCodeFence(finalCode);
      if (stripped === seg.code) {
        const message = `No changes applied — the fix matches the existing ${rangeLabel}.`;
        setFixStatus(key, { kind: 'info', message });
        onToast(message, 'info');
        return;
      }
      setMessages((prev) =>
        prev.map((m, idx) =>
          idx === msgIdx ? { ...m, content: replaceCodeBlockInMarkdown(m.content, codeIdx, stripped) } : m
        )
      );
      setBlockUndoMap((prev) => ({
        ...prev,
        [key]: { prevCode: seg.code, summary },
      }));
      setFixStatus(key, { kind: 'success', message: `Applied — ${summary}` });
      onToast(`Magic Fix updated ${rangeLabel} inline (${summary})`, 'success');
    };

    if (!ai || !state.ai.enabled) {
      if (rangeRes.changed) {
        applyRange(rangeRes.fixedCode, `Local fix · ${localLabel}`);
      } else {
        const message =
          'No changes applied — AI is off and no local rule matched. Turn AI on or download a model in the AI pane.';
        setFixStatus(key, { kind: 'warning', message });
        onToast(message, 'warning');
      }
      return;
    }

    const selectedModelId = selectedModelIdForRepair();
    const modelLabel = modelLabelForRepair(selectedModelId);
    setFixingBlocks((prev) => ({ ...prev, [key]: true }));
    setFixStatus(key, { kind: 'working', message: `Asking ${modelLabel} to fix ${rangeLabel}…` });
    onToast(`Magic Fix: asking ${modelLabel} for ${rangeLabel}…`, 'info');
    const targetPath = seg.path || activePath || 'magic.mt';
    ai.repair(
      {
        text: seg.code,
        path: targetPath,
        code: seg.code,
        candidate: seg.code,
        instruction: `Fix only ${rangeLabel} of this code cleanly inline; keep every other line identical.`,
        modelId: selectedModelId,
        requireModel: true,
      },
      {
        onDone: (res) => {
          setFixingBlocks((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          const modelName = res.modelId ? shortModelName(res.modelId) : modelLabel;
          const finalCode = repairedTextFromProposal(seg.code, res);
          if (finalCode && stripCodeFence(finalCode) !== seg.code) {
            const summary =
              res.modelUsed === false
                ? `Compiler repair · ${modelName} unavailable${
                    res.modelError ? ` (${compactRepairReason(res.modelError)})` : ''
                  }`
                : `Fixed by ${modelName}`;
            applyRange(finalCode, summary);
            return;
          }
          if (rangeRes.changed) {
            applyRange(rangeRes.fixedCode, `Local fallback · ${localLabel}`);
            return;
          }
          const noChange =
            res.modelUsed === false && res.modelError
              ? `No changes applied — ${compactRepairReason(res.modelError)}`
              : `No changes applied — ${modelName} returned no changes on ${rangeLabel}.`;
          setFixStatus(key, { kind: res.modelUsed === false ? 'warning' : 'info', message: noChange });
          onToast(noChange, res.modelUsed === false ? 'warning' : 'info');
        },
        onError: (errMsg) => {
          setFixingBlocks((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
          if (rangeRes.changed) {
            applyRange(rangeRes.fixedCode, `Local fallback · ${localLabel}`);
          } else {
            const fail = `No changes applied — ${sanitizeToastError(errMsg)}`;
            setFixStatus(key, { kind: 'error', message: fail });
            onToast(fail, 'error');
          }
        },
      }
    );
  };

  const undoFixCodeBlock = (msgIdx: number, codeIdx: number) => {
    const msg = messages[msgIdx];
    if (!msg) return;
    const key = `${msg.id}:${codeIdx}`;
    const snap = blockUndoMap[key];
    if (!snap) return;
    setMessages((prev) =>
      prev.map((m, idx) =>
        idx === msgIdx ? { ...m, content: replaceCodeBlockInMarkdown(m.content, codeIdx, snap.prevCode) } : m
      )
    );
    setBlockUndoMap((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setFixStatus(key, { kind: 'info', message: 'Undone — restored the original code.' });
    onToast('Restored original code block.', 'info');
  };

  /** Reposition a code block inside the same message, or move across messages in the same thread. */
  const handleMoveCodeBlock = (
    fromMsgIdx: number,
    fromCodeIdx: number,
    toMsgIdx: number,
    toCodeIdx?: number,
    edge?: 'before' | 'after'
  ) => {
    setMessages((prev) => {
      const fromMsg = prev[fromMsgIdx];
      const toMsg = prev[toMsgIdx];
      if (!fromMsg || !toMsg) return prev;
      if (fromMsgIdx === toMsgIdx) {
        if (typeof toCodeIdx !== 'number') return prev;
        let targetIdx = toCodeIdx;
        if (edge === 'before' && fromCodeIdx < toCodeIdx) targetIdx = toCodeIdx - 1;
        else if (edge === 'after' && fromCodeIdx > toCodeIdx) targetIdx = toCodeIdx + 1;
        if (targetIdx === fromCodeIdx) return prev;
        const nextContent = reorderCodeBlocksInMarkdown(fromMsg.content, fromCodeIdx, targetIdx);
        return prev.map((m, i) => (i === fromMsgIdx ? { ...m, content: nextContent } : m));
      }
      const insertAt =
        typeof toCodeIdx === 'number' && edge === 'after' ? toCodeIdx + 1 : toCodeIdx;
      const { nextFrom, nextTo } = moveCodeBlockBetweenMessages(fromMsg.content, fromCodeIdx, toMsg.content, insertAt);
      return prev.map((m, i) => {
        if (i === fromMsgIdx) return { ...m, content: nextFrom };
        if (i === toMsgIdx) return { ...m, content: nextTo };
        return m;
      });
    });
  };

  /** Updates a DiffView proposal inline (without adding a new message to the conversation). */
  const fixProposalInline = (msgIdx: number, p: Proposal) => {
    const local = applyLocalMagicFixes(p.proposed, 'spid3r');
    const applyPatched = (nextProposal: Proposal) => {
      setMessages((prev) =>
        prev.map((m, idx) =>
          idx === msgIdx
            ? {
                ...m,
                proposal: nextProposal,
                proposalStatus: 'pending',
                content: replaceCodeBlockInMarkdown(m.content, 0, nextProposal.proposed),
              }
            : m
        )
      );
      onToast('Updated diff proposal inline.', 'success');
    };
    if (!ai || !state.ai.enabled) {
      if (local.changed) {
        applyPatched({ ...p, proposed: local.fixedCode, valid: true, invalidReason: null, repaired: true });
      } else {
        onToast('No local fix found — AI is offline.', 'info');
      }
      return;
    }
    const target = onGetTarget();
    const baseline = target?.path === p.path ? target.text : p.original;
    const selectedModelId = selectedModelIdForRepair();
    const modelLabel = modelLabelForRepair(selectedModelId);
    onToast(`Fix with AI: asking ${modelLabel}…`, 'info');
    ai.repair(
      {
        text: baseline || local.fixedCode,
        path: p.path || target?.path || 'magic.mt',
        code: local.fixedCode,
        candidate: local.fixedCode,
        diagnostic: p.semantic ?? (p.invalidReason ? { message: p.invalidReason } : null),
        modelId: selectedModelId,
        requireModel: true,
      },
      {
        onDone: (res) => {
          if (res.proposal) {
            applyPatched(res.proposal);
          } else if (local.changed) {
            applyPatched({ ...p, proposed: local.fixedCode, valid: true, invalidReason: null, repaired: true });
          } else {
            const note =
              res.modelUsed === false && res.modelError
                ? `No changes applied — ${compactRepairReason(res.modelError)}`
                : `No changes applied — ${res.modelId ? shortModelName(res.modelId) : modelLabel} returned no changes.`;
            onToast(note, 'warning');
          }
        },
        onError: (errMsg) => {
          if (local.changed) {
            applyPatched({ ...p, proposed: local.fixedCode, valid: true, invalidReason: null, repaired: true });
          } else {
            onToast(`No changes applied — ${sanitizeToastError(errMsg)}`, 'error');
          }
        },
      }
    );
  };

  /** Fixes a PermissionCard error inline in its existing message & card instead of appending a new turn. */
  const magicFixPermission = (msgIdx: number, item: PermissionItem, errText: string) => {
    const curContent =
      item.proposal?.proposed ?? (item.action.kind !== 'run_command' ? item.action.content : '');
    if (!curContent) return;
    const local = applyLocalMagicFixes(curContent, 'spid3r');
    const applyFixed = (nextCode: string, nextProp?: Proposal | null, summary?: string) => {
      updatePermission(msgIdx, item.id, (cur) => ({
        ...cur,
        action: cur.action.kind !== 'run_command' ? { ...cur.action, content: nextCode } : cur.action,
        proposal: nextProp ?? (cur.proposal ? { ...cur.proposal, proposed: nextCode, valid: true, invalidReason: null, repaired: true } : cur.proposal),
        proposeError: undefined,
        repaired: true,
        repairing: false,
        repairNote: undefined,
        repairError: undefined,
      }));
      setMessages((prev) =>
        prev.map((m, i) => (i === msgIdx ? { ...m, content: replaceCodeBlockInMarkdown(m.content, 0, nextCode) } : m))
      );
      onToast(summary ? `Repaired action card inline (${summary}).` : 'Repaired action card inline.', 'success');
    };
    if (!ai || !state.ai.enabled) {
      if (local.changed) {
        applyFixed(local.fixedCode);
      } else {
        const note = 'No changes applied — AI is off and no local rule matched this action.';
        updatePermission(msgIdx, item.id, (cur) => ({ ...cur, repairing: false, repairError: note }));
        onToast(note, 'warning');
      }
      return;
    }
    const selectedModelId = selectedModelIdForRepair();
    const modelLabel = modelLabelForRepair(selectedModelId);
    updatePermission(msgIdx, item.id, (cur) => ({
      ...cur,
      repairing: true,
      repairNote: `Asking ${modelLabel} to repair this action…`,
      repairError: undefined,
    }));
    onToast(`Fix with AI: asking ${modelLabel}…`, 'info');
    ai.repair(
      {
        text: curContent,
        path: item.editablePath ?? (item.action.kind !== 'run_command' ? item.action.path : 'magic.mt'),
        code: curContent,
        candidate: curContent,
        instruction: `Fix compiler/runtime error: ${errText.slice(0, 600)}`,
        modelId: selectedModelId,
        requireModel: true,
      },
      {
        onDone: (res) => {
          const modelName = res.modelId ? shortModelName(res.modelId) : modelLabel;
          const repaired = repairedTextFromProposal(curContent, res);
          if (repaired && stripCodeFence(repaired) !== curContent) {
            applyFixed(repaired, undefined, modelName);
            return;
          }
          if (local.changed) {
            applyFixed(local.fixedCode, undefined, 'local fallback');
            return;
          }
          const note =
            res.modelUsed === false && res.modelError
              ? `No changes applied — ${compactRepairReason(res.modelError)}`
              : `No changes applied — ${modelName} returned no changes.`;
          updatePermission(msgIdx, item.id, (cur) => ({
            ...cur,
            repairing: false,
            repairNote: undefined,
            repairError: note,
          }));
          onToast(note, 'warning');
        },
        onError: (errMsg) => {
          if (local.changed) {
            applyFixed(local.fixedCode, undefined, 'local fallback');
          } else {
            const note = `No changes applied — ${sanitizeToastError(errMsg)}`;
            updatePermission(msgIdx, item.id, (cur) => ({
              ...cur,
              repairing: false,
              repairNote: undefined,
              repairError: note,
            }));
            onToast(note, 'error');
          }
        },
      }
    );
  };

  const editPrompt = (index: number) => {
    const msg = messages[index];
    if (!msg || msg.role !== 'user' || busy) return;
    setEditingIndex(index);
    setInput(msg.content);
    setAttached(msg.attached ? [...msg.attached] : []);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    });
  };

  /**
   * Stops the reply in flight and keeps what it had already written.
   *
   * Discarding a half-finished answer is the wrong default: the useful part is
   * usually in the part that already arrived. `[stopped]` marks it so the turn
   * is not mistaken for a complete one — and so history replay skips it. The
   * `retry` descriptor survives, because a stopped turn is exactly the one a
   * user wants to ask again or to continue.
   */
  const stopGeneration = () => {
    cancelAutoRepairs();
    cancelRef.current?.();
    setMessages((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (last?.role === 'assistant') {
        const partial = last.content.trim();
        next[next.length - 1] = {
          ...last,
          streaming: false,
          content: partial ? `${last.content.trimEnd()}\n\n[stopped]` : 'Cancelled.',
        };
      }
      return next;
    });
    settle();
  };

  stopRef.current = stopGeneration;

  /**
   * Continues a reply that was stopped, or that hit the model's ceiling.
   *
   * The old surface had no manual continue at all: only the server's automatic
   * resumption when `finish_reason` was `length`. A user who pressed Stop got a
   * half answer with no way to finish it short of retyping the question.
   *
   * The continuation appends to the SAME message — a second bubble for "the
   * rest of the same answer" is how a transcript stops being readable — and it
   * replays the settled turns plus the partial answer so the model continues
   * rather than restarts.
   */
  const continueReply = (index: number) => {
    if (!ai || !state.ai.enabled || busy) return;
    const msg = messages[index];
    if (!msg || msg.role !== 'assistant') return;
    const partial = msg.content
      .replace(/\n*\[stopped\]$/, '')
      .replace(/\n*\[incomplete[^\]]*\]$/, '')
      .trimEnd();
    if (!partial) {
      onToast('There is nothing to continue — this reply is empty.', 'info');
      return;
    }
    const history = historyPairs(messages.slice(0, index), budgets.historyMsgChars);
    const prompt = msg.retry?.prompt ?? '';
    const question = prompt || 'Continue.';
    setMessages((prev) =>
      prev.map((m, i) => (i === index ? { ...m, streaming: true, error: false, content: partial } : m))
    );
    setBusy(true);
    stickToBottomRef.current = true;
    cancelRef.current = ai.chat(
      {
        message: 'Continue from exactly where you stopped.',
        messages: [
          ...history,
          { role: 'user', content: clipForReplay(question, budgets.historyMsgChars) },
          { role: 'assistant', content: clipForReplay(partial, budgets.historyMsgChars) },
          {
            role: 'user',
            content:
              'Continue the answer above from exactly where it stopped. Do not repeat what you already wrote, do not add a preamble, and if you were inside a code block resume from the exact line — do not reopen the fence with a new header.',
          },
        ],
        path: onGetTarget()?.path,
        project: state.ai.projectContext,
      },
      {
        onToken: (delta) =>
          setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, content: m.content + delta } : m))),
        onDone: (result) => {
          let newPerms: PermissionItem[] = [];
          setMessages((prev) =>
            prev.map((m, i) => {
              if (i !== index) return m;
              const full = m.content;
              const proposed = extractProposedActions(question, full, onGetTarget()?.path ?? state.activePath, collectKnownPaths(state.tree, state.tabs.map((t) => t.path)));
              newPerms = proposed.map((act) => ({
                id: act.id,
                action: act,
                editablePath: act.kind === 'write_file' ? act.path : undefined,
                status: 'pending',
              }));
              return {
                ...m,
                streaming: false,
                permissions: newPerms.length ? newPerms : m.permissions,
                meta: [m.meta, result.genTokPerSec ? `${result.genTokPerSec} tok/s` : '']
                  .filter(Boolean)
                  .join(' · '),
              };
            })
          );
          for (const item of newPerms) {
            if (item.action.kind === 'write_file' || item.action.kind === 'edit_file') {
              void previewPermissionDiff(index, item);
            }
          }
          settle();
        },
        onError: (message) => {
          setMessages((prev) =>
            prev.map((m, i) => (i === index ? { ...m, streaming: false, content: `${m.content}\n\n${message}`, error: true } : m))
          );
          settle();
        },
        onCancelled: () => {
          setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, streaming: false } : m)));
          settle();
        },
      }
    ).cancel;
  };

  const chatModel = models.find((m) => m.task === 'chat');
  const codeModel = models.find((m) => m.task === 'completion');
  /** The file currently open, so a reply about it uses Apply rather than Create. */
  const activePath = state.activePath;

  const startEngine = () => {
    if (!ai) return;
    dispatch({
      type: 'setAiStatus',
      phase: 'starting',
      startupPhase: 'spawning',
      modelId: state.ai.modelId,
      lastError: null,
      errorKind: null,
      hint: null,
    });
    // The outcome comes back on this request's id: a start can fail for four
    // different reasons and each needs its own sentence, not a red dot.
    ai.start('chat', {
      onDone: () => {
        void AiClient.fetchStatus()
          .then(({ status }) => dispatch(statusToAction(status)))
          .catch(() => {});
      },
      onError: (message) => {
        onToast(message, 'error');
        void AiClient.fetchStatus()
          .then(({ status }) => dispatch(statusToAction(status)))
          .catch(() => {});
      },
    });
  };

  // ------------------------------------------------------- chat model switch

  /**
   * Chat-capable models for the switcher. Unusable entries stay listed so the
   * user can see why they are disabled, but they cannot be selected.
   */
  const chatCandidates = models.filter((m) => (m.tasks ?? [m.task]).includes('chat'));
  /**
   * A persisted id that is no longer in the inventory (a deleted custom
   * endpoint, a hand-edited config) must not leave the picker blank: fall back
   * to the first usable model and let the user see what is actually running.
   */
  const preferred = chatCandidates.some((m) => m.id === state.ai.preferredChatModelId)
    ? state.ai.preferredChatModelId
    : (chatCandidates.find((m) => m.recommended && m.usable !== false && m.present)?.id ??
      chatCandidates.find((m) => m.usable !== false && m.present)?.id ??
      null);
  /**
   * Whether chat is currently on a user-supplied endpoint. Drives three
   * honesty fixes: the footnote must not claim "nothing leaves this machine",
   * the header must not nag about missing local weights as if they were the
   * only way to chat, and the status label must not print `custom:` at the user.
   */
  const activeModel = models.find((m) => m.id === preferred) ?? null;
  const activeIsRemote = activeModel?.backend === 'remote';
  const activeHost = activeIsRemote ? hostOf(activeModel?.baseUrl ?? '') : null;
  const phaseLabel =
    state.ai.phase === 'ready'
      ? `ready — ${shortModelName(state.ai.modelId ?? chatModel?.id, activeIsRemote ? activeModel?.label : null)}`
      : state.ai.phase === 'error'
        ? 'error'
        : state.ai.phase === 'stopped'
          ? 'off (starts on first use)'
          : // Name the stage. "starting…" for twenty seconds is indistinguishable
            // from a hang, and the three stages take very different amounts of
            // time (spawn ≈ 50 ms, weights ≈ 1.3 s, verification ≈ 30 ms).
            state.ai.startupPhase === 'downloading-engine'
            ? 'downloading AI engine…'
            : state.ai.startupPhase === 'loading'
            ? 'loading weights…'
            : state.ai.startupPhase === 'verifying'
              ? 'verifying inference…'
              : state.ai.startupPhase === 'spawning'
                ? 'starting engine…'
                : 'starting…';
  const refBusy = refSyncing || Boolean(refStatus?.syncing);
  const refLabel = refBusy
    ? 'Ref syncing…'
    : refStatus?.installed
      ? `Ref ${refStatus.shortCommit}${refStatus.lastError ? ' !' : ''}`
      : refStatus?.lastError
        ? 'Ref offline'
        : 'Ref …';
  const refTitle = refStatus
    ? [
        `Official Spid3r reference (github.com/${refStatus.repo})`,
        refStatus.installed
          ? `Synced: ${refStatus.docsCount} docs, ${refStatus.examplesCount} examples @ ${refStatus.shortCommit} (${
              refStatus.syncedAt ? new Date(refStatus.syncedAt).toLocaleString() : 'unknown time'
            })`
          : 'Not synced yet — AI uses the built-in language guides until the first sync completes.',
        refStatus.lastError ? `Last sync error: ${refStatus.lastError}` : '',
        'Click to check GitHub now and update the local reference used by AI.',
      ]
        .filter(Boolean)
        .join('\n')
    : 'Official Spid3r reference status — click to sync';
  /**
   * Whether the fix for a failed engine lives in the model manager rather than
   * in "press Retry again". A missing/corrupt weight file or an engine that
   * cannot generate will never come back on its own.
   */
  const needsModelSetup =
    state.ai.errorKind === 'model' || state.ai.errorKind === 'inference' || state.ai.errorKind === 'spawn';
  /**
   * Entries the picker lists but cannot select — weights absent. Each one needs
   * a one-click path to the model manager: a disabled <option> is a dead end
   * otherwise, because the only other route (the "AI: Model Setup" palette
   * entry) is undiscoverable from a grayed row.
   */
  const hasUsableChatModel = chatCandidates.some((m) => m.usable !== false && m.present);
  const missingModelIds = hasUsableChatModel
    ? []
    : Array.from(
        new Set([
          ...(chatModel && !chatModel.present ? [chatModel.id] : []),
          ...(codeModel && !codeModel.present ? [codeModel.id] : []),
          ...chatCandidates.filter((m) => !(m.usable !== false && m.present)).map((m) => m.id),
        ])
      );
  const activeTarget = onGetTarget();
  const selectionTextNow = activeTarget?.selectionText ?? '';
  const hasFileOrSelection = Boolean(activeTarget && (activeTarget.text.trim() || selectionTextNow.trim()));
  const canCodeViaActive = !activeIsRemote || (activeModel?.tasks ?? []).includes('code') || Boolean(codeModel?.present);
  const journalChanges = onListAiChanges();
  const switching = switchingModel !== null;
  const switchModel = (modelId: string) => {
    if (!ai || switching) return;
    if (modelId === state.ai.preferredChatModelId && state.ai.phase !== 'error' && state.ai.phase !== 'stopped') {
      return;
    }
    // A background auto-repair holds the bridge's single inference slot; drop
    // it before switching so the guard sees no request in flight and the
    // switch lands immediately instead of failing with "a request is still
    // running".
    cancelAutoRepairs();
    setSwitchingModel(modelId);
    dispatch({ type: 'setAiStatus', phase: 'starting', modelId, lastError: null });
    ai.selectModel(modelId, {
      onDone: () => {
        setSwitchingModel(null);
        // The status frame already refreshed the reducer; make the chip honest.
        dispatch({ type: 'setAiStatus', phase: 'ready', modelId, lastError: null });
        onToast(`Chat model: ${shortModelName(modelId)}`, 'success');
      },
      onError: (message) => {
        setSwitchingModel(null);
        onToast(message, 'error');
        void AiClient.fetchStatus()
          .then(({ status }) => dispatch(statusToAction(status)))
          .catch(() => {});
      },
    });
  };

  return (
    <div className="aipane" ref={paneRef}>
      <div className="aipane__header">
        <span className="aipane__title">CHAT</span>
        <span className={`status-dot status-dot--${state.ai.phase === 'ready' ? 'ready' : state.ai.phase === 'error' ? 'error' : 'connecting'}`} />
        <span className="aipane__phase" title={state.ai.modelId ?? phaseLabel}>{phaseLabel}</span>
        {state.ai.phase === 'ready' && state.ai.startupMs ? (
          <span className="aipane__startup" title="How long the engine took to load and prove it can generate">
            {Math.round(state.ai.startupMs / 100) / 10}s
          </span>
        ) : null}
        {state.ai.phase === 'error' && state.ai.enabled && (
          <button className="mini" onClick={startEngine} title="Restart the AI engine">
            Retry
          </button>
        )}
        {state.ai.phase === 'stopped' && state.ai.enabled && (
          <button className="mini" onClick={startEngine} title="Start the AI engine now">
            Start AI
          </button>
        )}
        {missingModelIds.length > 0 ? (
          <button
            className="mini"
            style={{ color: 'var(--warning)' }}
            onClick={() => onOpenSetup(missingModelIds[0])}
            title={
              activeIsRemote
                ? 'Chat runs on your custom endpoint. Generate, Refactor and inline completion still need local weights — download one here.'
                : 'Open the model manager and start the download (resumable, SHA-256 verified)'
            }
          >
            {activeIsRemote
              ? 'local code model missing — download'
              : missingModelIds.length === 1
                ? `${missingModelIds[0]} — download`
                : 'model weights missing — set up'}
          </button>
        ) : null}
        <div style={{ flex: 1 }} />
        <button
          type="button"
          className="mini ref-chip"
          data-testid="ref-chip"
          data-state={refBusy ? 'syncing' : refStatus?.installed ? 'synced' : refStatus?.lastError ? 'offline' : 'pending'}
          onClick={() => void syncReferenceNow()}
          title={refTitle}
          aria-label={refTitle}
        >
          {refLabel}
        </button>
        <button
          className="mini"
          onClick={() => onOpenSetup()}
          title="Manage local AI models, download weights, and tune runtime settings"
        >
          Models
        </button>
        <button
          className="mini"
          onClick={onOpenProviders}
          title="Add or manage OpenAI-compatible Custom API providers"
        >
          + API
        </button>
        <button
          className={`iconbtn${state.ai.projectContext ? ' iconbtn--active' : ''}`}
          onClick={() => dispatch({ type: 'toggleAiProjectContext' })}
          title="Project context: include a real index of workspace .mt files in AI requests"
          aria-pressed={state.ai.projectContext}
        >
          <Codicon name="book" size={14} />
        </button>
        <button
          className="iconbtn"
          disabled={busy}
          onClick={newConversation}
          title="New chat — starts a new conversation and keeps this one in the list"
          data-testid="chat-new"
        >
          <Codicon name="add" size={15} />
        </button>
        <button
          className="iconbtn"
          onClick={() => dispatch({ type: 'toggleAi' })}
          title={state.ai.enabled ? 'Disable AI' : 'Enable AI'}
        >
          <Codicon name="circle-slash" size={14} />
        </button>
        <button
          className="iconbtn"
          onClick={() => dispatch({ type: 'setAiChatVisible', visible: false })}
          title="Hide Chat (Ctrl+Alt+I)"
        >
          <Codicon name="close" size={14} />
        </button>
      </div>

      {state.ai.enabled && (
        <div className="aipane__convos" data-testid="chat-convos">
          {renaming ? (
            <input
              className="aipane__convos-rename"
              value={renameText}
              autoFocus
              onChange={(e) => setRenameText(e.target.value)}
              onBlur={renameConversation}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  renameConversation();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setRenaming(false);
                }
              }}
              aria-label="Conversation name"
            />
          ) : (
            <select
              className="aipane__convos-select"
              value={convId ?? ''}
              onChange={(e) => openConversation(e.target.value)}
              title="Switch conversation — every thread is kept"
              aria-label="Conversation"
              data-testid="chat-convo-select"
            >
              {convos.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                  {c.messages.length ? ` (${Math.ceil(c.messages.length / 2)})` : ''}
                </option>
              ))}
            </select>
          )}
          <button
            className="iconbtn iconbtn--sm"
            onClick={() => {
              setRenameText(store.get(convId)?.title ?? '');
              setRenaming(true);
            }}
            title="Rename this conversation"
            aria-label="Rename conversation"
          >
            <Codicon name="pencil" size={13} />
          </button>
          <button
            className={confirmDeleteThread ? 'mini' : 'iconbtn iconbtn--sm'}
            style={confirmDeleteThread ? { color: 'var(--error)' } : undefined}
            disabled={busy}
            onClick={deleteConversation}
            title={confirmDeleteThread ? 'Click again to delete this conversation' : 'Delete this conversation'}
            aria-label={confirmDeleteThread ? 'Confirm delete conversation' : 'Delete conversation'}
          >
            {confirmDeleteThread ? 'Confirm delete' : <Codicon name="trash" size={13} />}
          </button>
          {deleted && (
            <button
              className="mini"
              onClick={() => {
                store.restore(deleted);
                setConvId(deleted.id);
                setMessages(deleted.messages);
                setInput(deleted.draft);
                announceScope(deleted.id);
                setDeleted(null);
              }}
              title="Put the deleted conversation back"
            >
              Undo delete
            </button>
          )}
        </div>
      )}

      {/**
       * A failed engine, explained. The old surface put the raw message in the
       * header where it was clipped to a few characters, and offered "Retry" for
       * all four failure classes — including the two that Retry cannot fix
       * (corrupt weights, a missing engine binary). This banner carries the
       * message, the actionable hint, and the button that actually applies.
       */}
      {state.ai.enabled && state.ai.phase === 'error' && (state.ai.lastError || state.ai.hint) && (
        <div className="aipane__alert" role="status" data-testid="ai-engine-error">
          <div className="aipane__alert-body">
            <div className="aipane__alert-title">{state.ai.lastError || 'The AI engine is not running'}</div>
            {state.ai.hint && <div className="aipane__alert-hint">{state.ai.hint}</div>}
          </div>
          <div className="aipane__alert-actions">
            {needsModelSetup && (
              <button
                className="mini"
                onClick={() => onOpenSetup(missingModelIds[0] ?? undefined)}
                title="Open the model manager to verify or re-download the weights"
              >
                Model setup
              </button>
            )}
            <button className="mini mini--primary" onClick={startEngine} title="Try to start the engine again">
              Retry
            </button>
          </div>
        </div>
      )}

      {!state.ai.enabled && state.ai.autoDisabledByHardware && (
        <div className="aipane__alert" role="status" data-testid="ai-hardware-disabled">
          <div className="aipane__alert-body">
            <div className="aipane__alert-title">Local AI turned off by default</div>
            <div className="aipane__alert-hint">
              {state.ai.aiRecommendation?.reason ||
                'This PC has limited RAM/CPU for local GGUF inference. Use a fast cloud endpoint (+ API) or enable manually.'}
            </div>
          </div>
          <div className="aipane__alert-actions">
            <button className="mini" onClick={onOpenProviders}>
              + API
            </button>
            <button
              className="mini mini--primary"
              onClick={() => dispatch({ type: 'setAiEnabled', enabled: true, autoDisabled: false })}
            >
              Enable Anyway
            </button>
          </div>
        </div>
      )}

      {!state.ai.enabled && !state.ai.autoDisabledByHardware && (
        <div className="empty">AI is disabled. The IDE works fine without it — enable to use the assistant.</div>
      )}

      {state.ai.enabled && (
        <>
          {missionState && (
            <div className="aipane__mission" data-testid="ai-mission-timeline">
              <div className="aipane__mission-head">
                <span className="aipane__mission-badge">{formatMissionState(missionState.state)}</span>
                <span className="aipane__mission-actor">
                  {missionState.actor === 'ternary-bonsai-2-9b-q2_0'
                    ? 'Bonsai 9B'
                    : missionState.actor === 'qwen2.5-coder-7b-q4km'
                      ? 'Qwen2.5 7B'
                      : missionState.actor || 'Orchestrator'}
                </span>
                <div style={{ flex: 1 }} />
                {missionState.runId && missionState.checkpointId && !missionState.active && (
                  <button
                    type="button"
                    className="mini"
                    data-testid="ai-mission-rollback"
                    onClick={() => rollbackMission(missionState.runId!, missionState.checkpointId)}
                    title="Restore files to the pre-mission checkpoint snapshot"
                  >
                    Rollback
                  </button>
                )}
                <button
                  type="button"
                  className="mini"
                  onClick={() =>
                    setMissionState((prev) => (prev ? { ...prev, expanded: !prev.expanded } : prev))
                  }
                >
                  {missionState.expanded ? 'Hide' : 'Details'}
                </button>
                {!missionState.active && (
                  <button
                    type="button"
                    className="iconbtn iconbtn--sm"
                    aria-label="Dismiss mission timeline"
                    onClick={() => setMissionState(null)}
                  >
                    <Codicon name="close" size={12} />
                  </button>
                )}
              </div>
              {missionState.message && (
                <div className="aipane__mission-msg">{missionState.message}</div>
              )}
              {missionState.expanded && missionState.events.length > 0 && (
                <div className="aipane__mission-steps">
                  {missionState.events.slice(-6).map((evt, idx) => (
                    <div key={`${evt.ts ?? idx}-${evt.state}`} className="aipane__mission-step">
                      <span className="aipane__mission-step-state">{formatMissionState(evt.state)}</span>
                      <span className="aipane__mission-step-msg">{evt.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div
            className="aipane__list"
            ref={listRef}
            onScroll={() => {
              const el = listRef.current;
              if (!el) return;
              const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              stickToBottomRef.current = atBottom;
              setPinned(atBottom);
            }}
          >
            {messages.length === 0 && (
              <div className="empty aipane__welcome">
                <span className="aipane__welcome-icon">
                  <Codicon name="sparkle" size={40} />
                </span>
                <div className="aipane__welcome-title">Ask Spid3r</div>
                <div className="aipane__welcome-sub">
                  {activeIsRemote ? (
                    <>
                      Assistant on {activeHost ?? 'your endpoint'} — messages leave this machine.
                      <br />
                      Ask about the open file, or select code and use <strong>Explain</strong>.
                    </>
                  ) : (
                    <>
                      Local assistant — nothing leaves this machine.
                      <br />
                      Select code and use <strong>Refactor</strong>, describe a change and use <strong>Generate</strong>, or just ask.
                    </>
                  )}
                </div>
              </div>
            )}
            {messages.map((m, i) => {
              // Only run the fence regex when there is a fence to find. This
              // was a per-message, per-token regex over the whole transcript.
              const code = m.content.includes('```') ? extractCode(m.content) : null;
              // The prompt names the file more reliably than the reply does;
              // a *different* .matrix file means "create", not "splice into
              // whatever buffer happens to be open".
              const promptText = i > 0 && messages[i - 1]?.role === 'user' ? messages[i - 1].content : '';
              const named = code ? suggestNewFile(promptText, m.content, activePath) : null;
              const asNewFile = Boolean(named && named !== activePath);
              return (
              <div
                key={m.id}
                className={`aipane__msg aipane__msg--${m.role}${m.error ? ' aipane__msg--error' : ''}`}
                onDragOver={(e) => {
                  if (m.role === 'assistant' && !m.streaming && dragBlockRef.current && dragBlockRef.current.msgIdx !== i) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                  }
                }}
                onDrop={(e) => {
                  if (m.role !== 'assistant' || m.streaming) return;
                  const targetBlock = (e.target as HTMLElement | null)?.closest('.aipane__codeblock');
                  if (targetBlock) return; // handled by codeblock onDrop
                  const rawPayload = e.dataTransfer.getData('application/x-spid3r-codeblock');
                  let src = dragBlockRef.current;
                  if (!src && rawPayload) {
                    try {
                      src = JSON.parse(rawPayload);
                    } catch {
                      src = null;
                    }
                  }
                  dragBlockRef.current = null;
                  setDraggingBlockKey(null);
                  if (!src || src.msgIdx === i) return;
                  e.preventDefault();
                  handleMoveCodeBlock(src.msgIdx, src.codeIdx, i);
                }}
              >
                {/* VS Code Copilot Chat anatomy: an avatar + role row above each
                    message, "You" and "Copilot" alike. The stream status lives
                    in this row too — "Thinking…" below wasted a whole line. */}
                <div className="aipane__msg-head">
                  <span className="aipane__msg-avatar" aria-hidden>
                    <Codicon name={m.role === 'user' ? 'account' : 'sparkle'} size={13} />
                  </span>
                  <span className="aipane__msg-role">{m.role === 'user' ? 'You' : 'Spid3r'}</span>
                  {m.streaming && m.role === 'assistant' && !m.content && (
                    <span className="aipane__msg-status">
                      {state.ai.phase === 'starting' ? 'starting engine…' : 'thinking…'}
                    </span>
                  )}
                  {m.meta && <span className="aipane__msg-meta">{m.meta}</span>}
                  {/* A quiet clock, not a headline: the useful question is
                      "how long ago did I ask this", and a full date belongs in
                      the tooltip. Messages restored from storage keep the time
                      they were actually sent. */}
                  {m.at && (
                    <time className="aipane__msg-time" dateTime={new Date(m.at).toISOString()} title={new Date(m.at).toLocaleString()}>
                      {new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </time>
                  )}
                </div>
                {m.proposal ? (
                  <>
                    {m.content && (
                      <details className="aipane__raw">
                        <summary>model reply</summary>
                        <div className="aipane__msg-text">{m.content}</div>
                      </details>
                    )}
                    <DiffView
                      proposal={m.proposal}
                      status={m.proposalStatus ?? 'pending'}
                      isNewFile={Boolean(m.newFile)}
                      onApprove={(p) => applyProposal(i, p)}
                      onReject={() => rejectProposal(i)}
                      onUndo={() => void undoProposal(i, m.proposal?.path ?? activePath ?? '')}
                      onRedo={() => void redoProposal(i, m.proposal?.path ?? activePath ?? '')}
                      onRevert={() => void revertProposal(i, m.proposal?.path ?? activePath ?? '')}
                      onFix={(p) => fixProposalInline(i, p)}
                    />
                  </>
                ) : m.role === 'assistant' ? (
                  <div className="aipane__msg-text">
                    {m.content ? (
                      <FormattedReply
                        msgIdx={i}
                        msgId={m.id}
                        content={m.content}
                        streaming={Boolean(m.streaming)}
                        error={Boolean(m.error)}
                        fixingBlocks={fixingBlocks}
                        blockUndoMap={blockUndoMap}
                        blockFixStatus={blockFixStatus}
                        draggingBlockKey={draggingBlockKey}
                        onDragStartBlock={(src) => {
                          dragBlockRef.current = src;
                          setDraggingBlockKey(`${src.msgIdx}:${src.codeIdx}`);
                        }}
                        onDragEndBlock={() => {
                          dragBlockRef.current = null;
                          setDraggingBlockKey(null);
                        }}
                        onDropBlock={(toMsgIdx, toCodeIdx, rawPayload, edge) => {
                          let src = dragBlockRef.current;
                          if (!src && rawPayload) {
                            try {
                              src = JSON.parse(rawPayload);
                            } catch {
                              src = null;
                            }
                          }
                          dragBlockRef.current = null;
                          setDraggingBlockKey(null);
                          if (!src) return;
                          handleMoveCodeBlock(src.msgIdx, src.codeIdx, toMsgIdx, toCodeIdx, edge);
                        }}
                        onMoveBlock={(fromCodeIdx, toCodeIdx) =>
                          handleMoveCodeBlock(i, fromCodeIdx, i, toCodeIdx)
                        }
                        onMagicFixBlock={(codeIdx, seg, issue, forceAi) =>
                          magicFixCodeBlock(i, codeIdx, seg, issue, forceAi)
                        }
                        onMagicFixLines={(codeIdx, seg, startLine, endLine) =>
                          magicFixCodeBlockLines(i, codeIdx, seg, startLine, endLine)
                        }
                        onUndoFixBlock={(codeIdx) => undoFixCodeBlock(i, codeIdx)}
                        onDismissFixStatus={(codeIdx) => setFixStatus(`${m.id}:${codeIdx}`, null)}
                        onQuoteCode={(text) => insertTextIntoComposer(text)}
                        onInsertCode={onInsertCode}
                        aiOnline={Boolean(ai && state.ai.enabled)}
                        magicFixEnabled={magicFixEnabled}
                        onToast={onToast}
                      />
                    ) : null}
                  </div>
                ) : (
                  <>
                    <div className="aipane__msg-text">{m.content}</div>
                    {/* The transcript keeps the attachment record after the
                        composer chips are cleared — otherwise the answer reads
                        as if it were grounded in nothing. */}
                    {m.attached && m.attached.length > 0 && (
                      <div className="aipane__chips aipane__chips--sent" data-testid="ai-msg-attached">
                        {m.attached.map((file) => (
                          <span key={file} className="aipane__chip" title={`Attached read-only for this turn: ${file}`}>
                            <span className="aipane__chip-label">{file}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {/* Editing an earlier question is the difference between a
                        conversation and a log: a typo, a missing detail or a
                        wrong file is corrected in place. */}
                    {m.role === 'user' && !busy && (
                      <div className="aipane__msg-actions aipane__msg-actions--user">
                        <button
                          className="mini"
                          onClick={() => editPrompt(i)}
                          title="Edit this message and send it again — the reply below is replaced"
                        >
                          Edit
                        </button>
                        <button
                          className="mini"
                          onClick={() => {
                            void copyText(m.content).then((ok) => {
                              if (!ok) {
                                onToast('Clipboard access was denied.', 'warning');
                                return;
                              }
                              onToast('Copied the message.', 'info');
                            });
                          }}
                        >
                          Copy
                        </button>
                      </div>
                    )}
                  </>
                )}
                {m.agentProposals && m.agentProposals.length > 0 && (
                  <div className="aipane__perms">
                    {/* One instruction, several files: approving them one at a
                        time is right, but doing it eight times by hand is not.
                        "Apply all" still goes through the same per-file gate. */}
                    {(() => {
                      const usable = m.agentProposals!.filter((p) => !p.error);
                      const pendingCount = usable.filter((p) => (m.agentStatus?.[p.path] ?? 'pending') === 'pending').length;
                      if (pendingCount < 2) return null;
                      return (
                        <div className="aipane__perms-head">
                          <span className="aipane__perms-title">
                            {pendingCount} of {usable.length} file{usable.length === 1 ? '' : 's'} awaiting approval
                          </span>
                          <button
                            className="mini mini--primary"
                            disabled={busy}
                            onClick={() => void applyAllAgent(i, m.agentProposals!)}
                            title="Apply every pending file in this turn (each one is written and compiler-checked in turn)"
                          >
                            Apply all
                          </button>
                        </div>
                      );
                    })()}
                    {m.agentProposals.map((p, k) =>
                      p.error ? (
                        <div key={`${p.path}-err-${k}`} className="perm-card">
                          <div className="perm-card__head">
                            <span className="perm-card__badge perm-card__badge--edit">SKIPPED</span>
                            <span className="perm-card__summary">{p.path}</span>
                          </div>
                          <div className="perm-card__warn">{p.error}</div>
                        </div>
                      ) : (
                        <DiffView
                          key={`${p.path}-${p.strategy ?? 'edit'}-${k}`}
                          proposal={p}
                          status={m.agentStatus?.[p.path] ?? 'pending'}
                          isNewFile={Boolean(p.isNewFile)}
                          writesToDisk
                          onApprove={() => applyAgentProposal(i, p)}
                          onReject={() => rejectAgentProposal(i, p)}
                          onUndo={() => void undoAgentProposal(i, p)}
                          onRedo={() => void redoAgentProposal(i, p)}
                          onRevert={() => void revertAgentProposal(i, p)}
                        />
                      )
                    )}
                  </div>
                )}
                {m.permissions && m.permissions.length > 0 && (
                  <div className="aipane__perms">
                    {m.permissions.map((perm) => (
                      <PermissionCard
                        key={perm.id}
                        item={perm}
                        onPathChange={(nextPath) => {
                          updatePermission(i, perm.id, (cur) => ({
                            ...cur,
                            editablePath: nextPath,
                            proposal: null,
                            proposeError: undefined,
                          }));
                          if (pathPreviewTimersRef.current[perm.id]) {
                            window.clearTimeout(pathPreviewTimersRef.current[perm.id]);
                          }
                          pathPreviewTimersRef.current[perm.id] = window.setTimeout(() => {
                            void previewPermissionDiff(i, { ...perm, editablePath: nextPath });
                          }, 350);
                        }}
                        onAllow={() => void approvePermission(i, perm)}
                        onDeny={() => denyPermission(i, perm.id)}
                        onRunAfterFile={(filePath) => {
                          const parsed = parseSpid3rCommand(`spid3r run ${filePath}`);
                          if (!parsed.valid) return;
                          void onRunCommand({
                            action: parsed.action,
                            file: parsed.file,
                            displayCommand: parsed.displayCommand,
                          }).then((res) => {
                            updatePermission(i, perm.id, (cur) => ({ ...cur, result: res }));
                          });
                        }}
                        onFixError={(errText) => magicFixPermission(i, perm, errText)}
                      />
                    ))}
                  </div>
                )}
                {/* Turn-level actions stay available after a diff exists: a
                    user who has just reverted a change is exactly the user who
                    wants to ask for a different one. The code-specific buttons
                    are suppressed then, because the card owns them. */}
                {m.role === 'assistant' && !m.streaming && m.content && (
                  <div className="aipane__msg-actions">
                    {m.error && m.retry && (
                      <button className="mini" disabled={busy} onClick={() => retryMessage(i, m.retry!)}>
                        Retry
                      </button>
                    )}
                    {!m.error && !m.proposal && !m.permissions?.length && code && asNewFile && (
                      <button
                        className="mini"
                        disabled={proposing === i}
                        onClick={() => proposeNewFile(i, named as string, code)}
                        title={`Create ${named} with this code — the compiler checks it first, then the file is written only if you approve`}
                      >
                        {proposing === i ? 'Checking…' : `Create ${named}`}
                      </button>
                    )}
                    {!m.error && !m.proposal && !m.permissions?.length && code && !asNewFile && (
                      <button
                        className="mini"
                        disabled={proposing === i}
                        onClick={() => proposeChatCode(i, code)}
                        title="Diff this code against the editor and check it with the compiler before applying (replaces the selection, or inserts at the cursor)"
                      >
                        {proposing === i ? 'Diffing…' : 'Apply as diff'}
                      </button>
                    )}
                    <button
                      className="mini"
                      onClick={() => {
                        void copyText(code ?? m.content).then((ok) => {
                          if (!ok) {
                            onToast('Clipboard access was denied.', 'warning');
                            return;
                          }
                          setCopiedIdx(i);
                          setTimeout(() => setCopiedIdx((cur) => (cur === i ? null : cur)), 1500);
                        });
                      }}
                    >
                      {copiedIdx === i ? 'Copied' : 'Copy'}
                    </button>
                    {!m.error && !m.proposal && (
                      <button className="mini" onClick={() => insert(m.content)} title="Insert the code block at the cursor">
                        Insert at cursor
                      </button>
                    )}
                    {!m.error && m.retry && (
                      <button
                        className="mini"
                        disabled={busy}
                        onClick={() => regenerate(i)}
                        title="Ask again for this turn — the current answer is replaced"
                      >
                        Regenerate
                      </button>
                    )}
                    {/*
                      Continue appears on exactly the answers that need it: a
                      reply the user stopped, or one the engine cut off at its
                      ceiling. The old surface had no way to finish either
                      without retyping the question.
                    */}
                    {!m.error && (m.content.endsWith('[stopped]') || m.content.includes('[incomplete') || m.content.includes('began repeating itself')) && (
                      <button
                        className="mini"
                        disabled={busy}
                        onClick={() => continueReply(i)}
                        title="Keep generating this answer from where it stopped"
                      >
                        Continue
                      </button>
                    )}
                  </div>
                )}
              </div>
              );
            })}
            {/*
              Sticky, not absolutely positioned: the old chip used
              `bottom: 118px` against the pane, so a composer that grew past
              118 px (a pasted 5000-char draft) clipped it. As the last child of
              the scroll container it sits at the bottom of the visible
              transcript no matter how tall the composer gets.
            */}
            {!pinned && (
              <button
                className="aipane__jump"
                onClick={() => {
                  const el = listRef.current;
                  if (!el) return;
                  el.scrollTop = el.scrollHeight;
                  stickToBottomRef.current = true;
                  setPinned(true);
                }}
                title="Jump to the newest message"
              >
                ↓ Latest
              </button>
            )}
          </div>

          {journalOpen && onListJournalStacks && (
            <div className="aipane__journal" data-testid="ai-journal-drawer">
              <div className="aipane__journal-head">
                <span>AI Change Journal</span>
                <button className="mini" onClick={() => setJournalOpen(false)}>Close</button>
              </div>
              {(() => {
                const stacks = onListJournalStacks();
                if (!stacks.length) return <div className="empty" style={{ padding: 8 }}>No AI edits recorded in this chat.</div>;
                return stacks.map((st) => (
                  <div key={st.path} className="aipane__journal-row">
                    <span className="aipane__journal-path" title={st.path}>
                      {st.path} ({st.cursor}/{st.entries.length})
                    </span>
                    <div className="aipane__journal-actions">
                      <button className="mini" disabled={st.cursor === 0} onClick={() => void onUndoChange(st.path)}>Undo</button>
                      <button className="mini" disabled={st.cursor >= st.entries.length} onClick={() => void onRedoChange(st.path)}>Redo</button>
                      <button className="mini" disabled={st.cursor === 0} onClick={() => void onRevertChange(st.path)}>Revert</button>
                    </div>
                  </div>
                ));
              })()}
            </div>
          )}

          <div className="aipane__quick">
            <button
              className="mini"
              disabled={busy || !activeTarget || !canCodeViaActive || (!activeTarget.text.trim() && !input.trim())}
              onClick={() => runCodeTask('generate', input)}
              title={
                !activeTarget
                  ? 'Open a file first'
                  : !canCodeViaActive
                    ? 'Active Custom API does not have code tasks enabled (enable in Custom API or download local weights)'
                    : 'Replace the selection (or the whole file) with code generated from the instruction'
              }
            >
              <Codicon name="wand" size={14} />
              <span>Generate</span>
            </button>
            <button
              className="mini"
              disabled={busy || !selectionTextNow.trim() || !canCodeViaActive}
              onClick={() => runCodeTask('refactor', input)}
              title={
                !selectionTextNow.trim()
                  ? 'Select code in the editor to refactor'
                  : !canCodeViaActive
                    ? 'Active Custom API does not have code tasks enabled'
                    : 'Refactor the selected code — shown as a diff first'
              }
            >
              <Codicon name="lightbulb" size={14} />
              <span>Refactor</span>
            </button>
            <button
              className="mini"
              disabled={busy || !input.trim() || !canCodeViaActive}
              onClick={() => runAgent(input)}
              title={
                !input.trim()
                  ? 'Type a multi-file instruction in the prompt box first'
                  : !canCodeViaActive
                    ? 'Active Custom API does not have code tasks enabled'
                    : 'Change several files from one instruction — each file arrives as its own diff, compiler-checked'
              }
            >
              <Codicon name="files" size={14} />
              <span>Multi-file</span>
            </button>
            <button
              className="mini"
              disabled={busy || !input.trim()}
              data-testid="ai-mission-btn"
              onClick={() => runMission(input)}
              title={
                !input.trim()
                  ? 'Describe the engineering goal in the prompt box first'
                  : 'Run Autonomous Dual-Master Mission with checkpoint rollback'
              }
            >
              <Codicon name="rocket" size={14} />
              <span>Mission</span>
            </button>
            <button
              className="mini"
              disabled={busy || !hasFileOrSelection}
              onClick={() => runExplain(input)}
              title={!hasFileOrSelection ? 'Open a file or select code first' : 'Explain the selected code or active file'}
            >
              <Codicon name="comment-discussion" size={14} />
              <span>Explain</span>
            </button>
            <button
              className="mini"
              disabled={busy || problemCount === 0}
              onClick={fixProblems}
              title={problemCount === 0 ? 'No diagnostics in the active file — save (Ctrl+S) to check' : 'Fix problems — send this file\'s compiler diagnostics to the assistant'}
            >
              <Codicon name="tools" size={14} />
              <span>Fix{problemCount ? ` (${problemCount})` : ''}</span>
            </button>
            {journalChanges.length > 0 && (
              <button
                className={`mini${journalOpen ? ' mini--primary' : ''}`}
                onClick={() => setJournalOpen((v) => !v)}
                data-testid="ai-journal-btn"
                title="View, undo, redo, or revert AI changes in this conversation"
              >
                <span>Journal ({journalChanges.length})</span>
              </button>
            )}
            {busy && (
              <button className="mini" onClick={stopGeneration}>
                <Codicon name="debug-stop" size={14} />
                <span>Stop</span>
              </button>
            )}
          </div>

          <div
            className={`aipane__composer${composerDropActive ? ' is-drop-target' : ''}`}
            data-testid="ai-composer"
            onDragOver={(e) => {
              const types = e.dataTransfer?.types ?? [];
              if (
                types.includes('application/x-spid3r-file') ||
                types.includes('application/x-spid3r-codeblock') ||
                types.includes('text/plain')
              ) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                if (!composerDropActive) setComposerDropActive(true);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setComposerDropActive(false);
              }
            }}
            onDrop={(e) => {
              setComposerDropActive(false);
              const fileDrop = e.dataTransfer?.getData('application/x-spid3r-file');
              if (fileDrop) {
                e.preventDefault();
                attachFile(fileDrop);
                requestAnimationFrame(() => taRef.current?.focus());
                return;
              }
              const blockRaw = e.dataTransfer?.getData('application/x-spid3r-codeblock');
              if (blockRaw) {
                e.preventDefault();
                try {
                  const parsed = JSON.parse(blockRaw) as { lang?: string; code?: string };
                  const codeBody = normalizeCodeText(parsed.code || '');
                  if (codeBody) {
                    const pad = input.trim().length > 0 && !input.endsWith('\n') ? '\n' : '';
                    insertTextIntoComposer(`${pad}\`\`\`${parsed.lang || 'spid3r'}\n${codeBody}\n\`\`\`\n`);
                    return;
                  }
                } catch {
                  /* fall through to plain text */
                }
              }
              const plain = e.dataTransfer?.getData('text/plain');
              if (plain) {
                e.preventDefault();
                insertTextIntoComposer(plain);
              }
            }}
          >
            {/* Editing an earlier turn: say so, and make it cancellable. A send
                here replaces the turn and everything after it. */}
            {editingIndex !== null && (
              <div className="aipane__editing" data-testid="ai-editing-banner">
                <span>
                  Editing your message — sending replaces it and everything after it.
                </span>
                <button
                  className="mini"
                  onClick={() => {
                    setEditingIndex(null);
                    setInput('');
                  }}
                >
                  Cancel
                </button>
              </div>
            )}
            {/* Resize affordance on the top edge, the way IDE chat inputs do it.
                Double-click returns the box to its content-driven height. */}
            <div
              className="aipane__resizer"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize the message box"
              title="Drag to resize · double-click to reset"
              onPointerDown={onComposerDragStart}
              onDoubleClick={() => setComposerFloor(null)}
            />
            {(attached.length > 0 || attachedSnippets.length > 0) && (
              <div className="aipane__chips" data-testid="ai-chips">
                {attached.map((file) => (
                  <span key={file} className="aipane__chip" title={file}>
                    <span className="aipane__chip-label">{file}</span>
                    <button
                      className="aipane__chip-x"
                      onClick={() => setAttached((cur) => cur.filter((p) => p !== file))}
                      title={`Remove ${file}`}
                      aria-label={`Remove ${file}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
                {attachedSnippets.map((snip) => {
                  const refLabel = formatLineRef(snip.path, snip.startLine, snip.endLine);
                  return (
                    <span
                      key={snip.id}
                      className="aipane__chip aipane__chip--snippet"
                      data-testid="ai-snippet-chip"
                      title={`${snip.path} (L${snip.startLine}-L${snip.endLine})\n${snip.code}`}
                    >
                      <span className="aipane__chip-label">{refLabel}</span>
                      <button
                        className="aipane__chip-x"
                        onClick={() => setAttachedSnippets((cur) => cur.filter((s) => s.id !== snip.id))}
                        title={`Remove ${refLabel}`}
                        aria-label={`Remove ${refLabel}`}
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
            {/*
              In flow, above the textarea, rather than a floating popover:
              `.aipane__composer` clips its overflow for the rounded corners, so
              an absolutely positioned list was cut off at the card edge. Capped
              at five rows with its own scroll, so the transcript keeps most of
              the pane while the picker is open.
            */}
            {atQuery !== null && atCandidates.length > 0 && (
              <div className="aipane__at" data-testid="ai-at-picker" role="listbox" aria-label="Attach a workspace file">
                {atCandidates.map((file, i) => (
                  <button
                    key={file}
                    role="option"
                    aria-selected={i === atIndex}
                    className={`aipane__at-item${i === atIndex ? ' is-active' : ''}`}
                    // mousedown + preventDefault: keeps focus in the textarea so
                    // the user can keep typing straight after picking.
                    onMouseDown={(e) => {
                      e.preventDefault();
                      attachFile(file);
                    }}
                    title={file}
                  >
                    {file}
                  </button>
                ))}
              </div>
            )}
            {slashQuery !== null && slashCandidates.length > 0 && atQuery === null && (
              <div className="aipane__at" data-testid="ai-slash-picker" role="listbox" aria-label="Slash commands">
                {slashCandidates.map((item, i) => (
                  <button
                    key={item.cmd}
                    role="option"
                    aria-selected={i === slashIndex}
                    className={`aipane__at-item${i === slashIndex ? ' is-active' : ''}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setInput(item.cmd === '/clear' ? '/clear' : `${item.cmd} `);
                      setSlashIndex(0);
                      taRef.current?.focus();
                    }}
                  >
                    <strong>{item.cmd}</strong> — {item.desc}
                  </button>
                ))}
              </div>
            )}
            <div className="aipane__input">
              <textarea
                ref={taRef}
                data-testid="ai-chat-input"
                value={input}
                placeholder={busy ? 'Generating… (you can draft the next message)' : 'Ask about Spid3r, use @context or /fix…'}
                title="Enter to send · Shift+Enter for a new line · Paste/drop code or @files"
                onPaste={(e) => {
                  const rawText = e.clipboardData?.getData('text/plain');
                  if (!rawText) return;
                  const clean = normalizeCodeText(rawText);
                  const matched = matchRecentEditorCopy(clean);
                  e.preventDefault();
                  insertTextIntoComposer(clean);
                  if (matched) {
                    setAttachedSnippets((cur) => {
                      const dup = cur.some(
                        (s) =>
                          s.path === matched.path &&
                          s.startLine === matched.startLine &&
                          s.endLine === matched.endLine &&
                          s.code === matched.text
                      );
                      if (dup) return cur;
                      return [
                        ...cur,
                        {
                          id: `${matched.path}:${matched.startLine}-${matched.endLine}:${Date.now()}`,
                          path: matched.path,
                          startLine: matched.startLine,
                          endLine: matched.endLine,
                          language: matched.language || 'spid3r',
                          code: matched.text,
                        },
                      ];
                    });
                  }
                }}
                onChange={(e) => {
                  const value = e.target.value;
                  const caret = e.target.selectionStart ?? value.length;
                  setInput(value);
                  const hit = atTokenAtCaret(value, caret);
                  atSpanRef.current = hit ? { start: hit.start, end: hit.end } : null;
                  setAtQuery(hit ? hit.query : null);
                  setAtIndex(0);
                  setSlashIndex(0);
                }}
                onKeyDown={(e) => {
                  if (atQuery !== null && atCandidates.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setAtIndex((i) => (i + 1) % atCandidates.length);
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setAtIndex((i) => (i - 1 + atCandidates.length) % atCandidates.length);
                      return;
                    }
                    if (e.key === 'Enter' || e.key === 'Tab') {
                      e.preventDefault();
                      attachFile(atCandidates[atIndex] ?? atCandidates[0]);
                      return;
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setAtQuery(null);
                      return;
                    }
                  }
                  if (slashQuery !== null && slashCandidates.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setSlashIndex((i) => (i + 1) % slashCandidates.length);
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setSlashIndex((i) => (i - 1 + slashCandidates.length) % slashCandidates.length);
                      return;
                    }
                    if (e.key === 'Tab') {
                      e.preventDefault();
                      const chosen = slashCandidates[slashIndex] ?? slashCandidates[0];
                      setInput(chosen.cmd === '/clear' ? '/clear' : `${chosen.cmd} `);
                      return;
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    sendChat(input);
                  }
                  if (e.key === 'Escape' && editingIndex !== null && !busy) {
                    setEditingIndex(null);
                    setInput('');
                  }
                }}
                rows={2}
              />
              {busy ? (
                <button className="aipane__send aipane__send--stop" onClick={stopGeneration} title="Stop generation">
                  <Codicon name="debug-stop" size={16} />
                </button>
              ) : (
                <button
                  className="aipane__send"
                  disabled={!input.trim()}
                  onClick={() => sendChat(input)}
                  title="Send message (Enter)"
                >
                  <Codicon name="send" size={16} />
                </button>
              )}
            </div>
            <div className="aipane__actions">
              <button
                type="button"
                className="iconbtn iconbtn--sm"
                title="Add Context (@file, @problems, @selection, @terminal)"
                onClick={() => {
                  const ta = taRef.current;
                  const caret = ta?.selectionStart ?? input.length;
                  const before = input.slice(0, caret);
                  const after = input.slice(caret);
                  const pad = before && !/\s$/.test(before) ? ' @' : '@';
                  const next = `${before}${pad}${after}`;
                  const nextPos = before.length + pad.length;
                  atSpanRef.current = { start: nextPos - 1, end: nextPos };
                  setInput(next);
                  setAtQuery('');
                  requestAnimationFrame(() => {
                    if (!taRef.current) return;
                    taRef.current.focus();
                    taRef.current.setSelectionRange(nextPos, nextPos);
                  });
                }}
              >
                <Codicon name="mention" size={14} />
              </button>
              <button
                type="button"
                className={`mini${effectiveFim ? ' mini--primary' : ''}`}
                data-testid="ai-fim-toggle"
                onClick={() => {
                  const next = !effectiveFim;
                  setFimEnabled(next);
                  setInlineCompletionEnabled(state.ai.enabled && next, true);
                  onToggleCodeSuggestion?.(next);
                  onToast(`Code suggestions ${next ? 'enabled' : 'disabled'}.`, 'info');
                }}
                title="Toggle inline ghost-text completions in the editor"
              >
                {effectiveFim ? 'FIM On' : 'FIM Off'}
              </button>
              {chatCandidates.length > 0 ? (
                <select
                  className="mini aipane__model-select"
                  value={preferred ?? ''}
                  disabled={switching || busy}
                  onChange={(e) => switchModel(e.target.value)}
                  title="Chat model and engine (completion/FIM always runs on the dedicated code model)"
                  aria-label="Chat model"
                >
                  {chatCandidates.map((m) => {
                    const usable = m.usable !== false && m.present;
                    const remote = m.backend === 'remote';
                    const tag = remote ? hostOf(m.baseUrl ?? '') : 'llama';
                    const name = shortModelName(m.id, remote ? m.label : null);
                    return (
                      <option key={m.id} value={m.id} disabled={!usable} title={m.id}>
                        {name} · {tag}
                        {usable ? '' : ' · get'}
                      </option>
                    );
                  })}
                </select>
              ) : (
                <select className="mini aipane__model-select" disabled aria-label="Chat model">
                  <option>{state.ai.phase === 'error' ? 'AI offline' : 'loading models…'}</option>
                </select>
              )}
              <div style={{ flex: 1 }} />
              <span
                className={`aipane__meter${
                  state.ai.ctxTokens && contextEstimate > state.ai.ctxTokens * 0.8 ? ' aipane__meter--high' : ''
                }`}
                data-testid="ai-token-meter"
                title={
                  `About ${contextEstimate.toLocaleString()} tokens in this conversation (4 characters ≈ 1 token).` +
                  (state.ai.ctxTokens
                    ? ` The model's window is ${state.ai.ctxTokens.toLocaleString()} tokens; the oldest turns are trimmed first when it fills.`
                    : '') +
                  ' Attachments are counted once sent.'
                }
              >
                ≈ {fmtTokens(contextEstimate)}
                {state.ai.ctxTokens ? ` / ${fmtTokens(state.ai.ctxTokens)}` : ' tok'}
              </span>
            </div>
          </div>
          <div
            className="aipane__footnote"
            // One line, always: the composer has no room to grow, and a
            // disclaimer that is clipped by the pane edge is worse than a
            // short one. The full sentence is in the tooltip.
            title={
              activeIsRemote
                ? `Chat runs on ${activeHost ?? 'your custom endpoint'} — your messages and any attached code leave this machine. Inline completion stays local. The API key is stored on disk. Verify generated code.`
                : 'Runs locally — nothing leaves this machine. Verify generated code.'
            }
          >
            {activeIsRemote
              ? `Chat runs on ${activeHost ?? 'your endpoint'} — messages and code leave this machine.`
              : 'Runs locally — nothing leaves this machine. Verify generated code.'}
          </div>
        </>
      )}
    </div>
  );
}

function PermissionCard({
  item,
  onPathChange,
  onAllow,
  onDeny,
  onRunAfterFile,
  onFixError,
}: {
  item: PermissionItem;
  onPathChange: (nextPath: string) => void;
  onAllow: () => void;
  onDeny: () => void;
  onRunAfterFile: (filePath: string) => void;
  onFixError: (errText: string) => void;
}) {
  const { action } = item;
  const isFile = action.kind === 'write_file' || action.kind === 'edit_file';
  const effectivePath = isFile ? normalizeWorkspacePath(item.editablePath ?? action.path) : '';
  const isMatrix = isFile && /\.(matrix|mt)$/i.test(effectivePath.trim());
  const parseBlocked = Boolean(isMatrix && item.proposal && !item.proposal.valid);
  const cmdInvalid = action.kind === 'run_command' && !action.parsed.valid;
  // An edit with no located region has nothing safe to write. The bridge says
  // why in `proposeError`; until it answers, the card is "locating…" and Allow
  // stays disabled rather than falling back to a whole-file overwrite.
  const cannotLocate = (action.kind === 'edit_file' || (action.kind === 'write_file' && /\.(matrix|mt|json)$/i.test(effectivePath.trim()))) && !item.proposal;
  const locating = cannotLocate && !item.proposeError;
  const allowDisabled = item.status !== 'pending' || parseBlocked || cmdInvalid || cannotLocate;

  const badgeLabel =
    action.kind === 'write_file'
      ? 'CREATE FILE'
      : action.kind === 'edit_file'
        ? 'UPDATE FILE'
        : cmdInvalid
          ? 'UNSUPPORTED COMMAND'
          : 'RUN SPID3R';
  const badgeMod =
    action.kind === 'write_file' ? 'write' : action.kind === 'edit_file' ? 'edit' : cmdInvalid ? 'blocked' : 'run';

  const diffLines = item.proposal?.diff ? parseDiff(item.proposal.diff) : [];

  return (
    <div className="perm-card" data-testid="ai-permission">
      <div className="perm-card__head">
        <span className={`perm-card__badge perm-card__badge--${badgeMod}`}>{badgeLabel}</span>
        <span className="perm-card__summary">{action.summary}</span>
        {isMatrix && item.proposal && (
          <span className={`diff__badge diff__badge--${item.proposal.valid ? 'ok' : 'bad'}`}>
            {item.proposal.valid
              ? item.proposal.repaired
                ? 'parses · repaired'
                : `parses${item.proposal.strategy ? ` · ${item.proposal.strategy}` : ''}`
              : `check failed${item.proposal.invalidReason ? `: ${item.proposal.invalidReason}` : ''}`}
          </span>
        )}
      </div>

      {locating && <div className="perm-card__warn">Locating the region this code belongs to…</div>}
      {item.proposeError && <div className="perm-card__warn">{item.proposeError}</div>}
      {item.repairNote && (
        <div className="perm-card__warn" data-testid="ai-permission-repair-status">
          {item.repairNote}
        </div>
      )}
      {item.repairError && (
        <div className="perm-card__warn" data-testid="ai-permission-repair-error">
          {item.repairError}
        </div>
      )}

      {action.kind === 'write_file' && item.status === 'pending' && (
        <div className="perm-card__path-row">
          <label className="perm-card__path-label">
            Path:
            <input
              type="text"
              className="perm-card__path-input"
              value={effectivePath}
              onChange={(e) => onPathChange(e.target.value)}
              spellCheck={false}
            />
          </label>
        </div>
      )}

      {action.kind === 'run_command' && (
        <div className="perm-card__cmd">
          <code>$ {action.parsed.displayCommand}</code>
          {!action.parsed.valid && <div className="perm-card__warn">{action.parsed.reason}</div>}
        </div>
      )}

      {isFile && diffLines.length > 0 && (
        <div className="diff__body perm-card__diff">
          {diffLines.slice(0, 60).map((line, idx) => (
            <div key={idx} className={`diff__line diff__line--${line.kind}`}>
              <span className="diff__sign">
                {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : line.kind === 'hunk' ? '@' : ' '}
              </span>
              <span className="diff__text">{line.text}</span>
            </div>
          ))}
        </div>
      )}

      {item.result && (
        <div className={`perm-card__output${item.result.ok ? '' : ' perm-card__output--err'}`}>
          {(item.result.stdout || item.result.stderr || item.result.error || '(no output)').trimEnd()}
          <div className="perm-card__exit">
            exit {item.result.code}
            {item.result.durationMs ? ` · ${item.result.durationMs} ms` : ''}
          </div>
        </div>
      )}

      <div className="perm-card__foot">
        {item.status === 'pending' && cmdInvalid && (
          <>
            <button className="mini" onClick={onDeny} data-testid="ai-permission-dismiss">
              Dismiss
            </button>
            <span className="diff__note">Not a command the IDE can run — nothing was executed.</span>
          </>
        )}
        {item.status === 'pending' && !cmdInvalid && (
          <>
            <button
              className="mini mini--primary"
              disabled={allowDisabled}
              onClick={onAllow}
              title={
                parseBlocked
                  ? 'Fix syntax check errors before allowing'
                  : 'Allow this action'
              }
            >
              Allow
            </button>
            <button className="mini" onClick={onDeny}>
              Deny
            </button>
            <span className="diff__note">Permission required — nothing runs or changes until you click Allow.</span>
          </>
        )}
        {item.status === 'running' && <span className="diff__note">Running…</span>}
        {item.status === 'allowed' && (
          <>
            <span className="diff__note diff__note--ok">
              {isFile ? `Allowed — saved ${effectivePath}.` : 'Allowed — command completed.'}
            </span>
            {isMatrix && (
              <button className="mini" onClick={() => onRunAfterFile(effectivePath)}>
                Run {effectivePath}
              </button>
            )}
          </>
        )}
        {item.status === 'denied' && <span className="diff__note">Denied — no changes were made.</span>}
        {item.status === 'failed' && (
          <>
            <span className="diff__note" style={{ color: 'var(--error)' }}>
              {item.result ? `Command failed (exit ${item.result.code}).` : 'Action failed.'}
            </span>
            {item.result && (
              <button
                className="mini"
                disabled={Boolean(item.repairing)}
                onClick={() => onFixError(item.result?.stderr || item.result?.error || item.result?.stdout || '')}
              >
                {item.repairing ? 'Repairing…' : 'Fix with AI'}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Renders one assistant reply as structured segments.
 *
 * `memo` is load-bearing, not cosmetic: during a stream every token replaces
 * the messages array, so without it every earlier reply in the transcript
 * re-runs `parseChatSegments` + `tokenizeCode` on every token. Measured as the
 * main source of typing jank in a long thread.
 */
function renderInlineRuns(runs: InlineRun[]) {
  return runs.map((run, rIdx) => {
    if (run.kind === 'code') {
      return (
        <code key={rIdx} className="aipane__inline-code">
          {run.text}
        </code>
      );
    }
    if (run.kind === 'bold') return <strong key={rIdx}>{run.text}</strong>;
    if (run.kind === 'italic') return <em key={rIdx}>{run.text}</em>;
    if (run.kind === 'link') {
      return (
        <a key={rIdx} className="aipane__link" href={run.href} target="_blank" rel="noreferrer noopener">
          {run.text}
        </a>
      );
    }
    return <span key={rIdx}>{run.text}</span>;
  });
}

/** Extract exact selected code lines from `.aipane__code-text` nodes (never line-number gutters). */
function extractSelectedCodeText(preEl: HTMLElement): string {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return '';
  const selRange = sel.getRangeAt(0);
  const lineEls = [...preEl.querySelectorAll<HTMLElement>('.aipane__code-line')];
  if (lineEls.length === 0) return normalizeCodeText(sel.toString());

  const collected: string[] = [];
  for (const lineEl of lineEls) {
    const textEl = lineEl.querySelector<HTMLElement>('.aipane__code-text');
    if (!textEl || !selRange.intersectsNode(textEl)) continue;
    const lineRange = document.createRange();
    lineRange.selectNodeContents(textEl);
    try {
      if (selRange.comparePoint(textEl, 0) === -1) {
        lineRange.setStart(selRange.startContainer, selRange.startOffset);
      }
      const endOffset = textEl.childNodes.length;
      if (selRange.comparePoint(textEl, endOffset) === 1) {
        lineRange.setEnd(selRange.endContainer, selRange.endOffset);
      }
      const rawLine = lineRange.toString().replace(/\u200b/g, '');
      // Skip trailing boundary phantom line when browser selection stops at offset 0 of next row
      if (
        rawLine.length === 0 &&
        textEl.textContent &&
        textEl.textContent !== '\u200B' &&
        lineRange.collapsed
      ) {
        continue;
      }
      collected.push(rawLine);
    } catch {
      collected.push((textEl.textContent ?? '').replace(/\u200b/g, ''));
    }
  }
  return normalizeCodeText(collected.join('\n'));
}

const FormattedReply = memo(function FormattedReply({
  msgIdx,
  msgId,
  content,
  streaming,
  error,
  fixingBlocks,
  blockUndoMap,
  blockFixStatus,
  draggingBlockKey,
  onDragStartBlock,
  onDragEndBlock,
  onDropBlock,
  onMoveBlock,
  onMagicFixBlock,
  onMagicFixLines,
  onUndoFixBlock,
  onDismissFixStatus,
  onQuoteCode,
  onInsertCode,
  aiOnline,
  magicFixEnabled = true,
  onToast,
}: {
  msgIdx: number;
  msgId: string;
  content: string;
  streaming: boolean;
  error: boolean;
  fixingBlocks: Record<string, boolean>;
  blockUndoMap: Record<string, { prevCode: string; summary: string }>;
  blockFixStatus: Record<string, BlockFixStatus>;
  draggingBlockKey: string | null;
  onDragStartBlock: (src: { msgIdx: number; codeIdx: number }) => void;
  onDragEndBlock: () => void;
  onDropBlock: (toMsgIdx: number, toCodeIdx: number, rawPayload: string, edge?: 'before' | 'after') => void;
  onMoveBlock: (fromCodeIdx: number, toCodeIdx: number) => void;
  onMagicFixBlock: (
    codeIdx: number,
    seg: { lang: string; code: string; path?: string },
    singleIssue?: MagicFixIssue,
    forceAi?: boolean
  ) => void;
  onMagicFixLines: (
    codeIdx: number,
    seg: { lang: string; code: string; path?: string },
    startLine: number,
    endLine: number
  ) => void;
  onUndoFixBlock: (codeIdx: number) => void;
  onDismissFixStatus?: (codeIdx: number) => void;
  onQuoteCode: (text: string) => void;
  onInsertCode: (text: string) => void;
  aiOnline: boolean;
  magicFixEnabled?: boolean;
  onToast: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}) {
  const [copiedBlock, setCopiedBlock] = useState<number | null>(null);
  const [dropPos, setDropPos] = useState<{ codeIdx: number; edge: 'before' | 'after' } | null>(null);
  const [lineSel, setLineSel] = useState<{ codeIdx: number; anchor: number; start: number; end: number } | null>(null);
  const [quickFixOpenIdx, setQuickFixOpenIdx] = useState<number | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ codeIdx: number; line: number; x: number; y: number } | null>(null);

  useEffect(() => {
    if (quickFixOpenIdx === null && ctxMenu === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setQuickFixOpenIdx(null);
        setCtxMenu(null);
      }
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        !target?.closest('.aipane__quickfix-menu') &&
        !target?.closest('.aipane__codeblock-issues')
      ) {
        setQuickFixOpenIdx(null);
      }
      if (!target?.closest('.aipane__ctx-menu')) {
        setCtxMenu(null);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [quickFixOpenIdx, ctxMenu]);
  const segments = parseChatSegments(content);

  if (segments.length === 0) return <>{content}</>;

  const totalCodeBlocks = segments.filter((s) => s.kind === 'code').length;
  let runningCodeIdx = 0;

  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') {
          const blocks = parseMarkdownBlocks(seg.text);
          return (
            <div key={idx} className="aipane__prose">
              {blocks.map((blk, bIdx) => {
                if (blk.kind === 'heading') {
                  return (
                    <div key={bIdx} className={`aipane__md-h aipane__md-h${blk.level}`}>
                      {renderInlineRuns(parseInlineRuns(blk.text))}
                    </div>
                  );
                }
                if (blk.kind === 'ul') {
                  return (
                    <ul key={bIdx} className="aipane__md-list">
                      {blk.items.map((item, k) => (
                        <li key={k}>{renderInlineRuns(parseInlineRuns(item))}</li>
                      ))}
                    </ul>
                  );
                }
                if (blk.kind === 'ol') {
                  return (
                    <ol key={bIdx} className="aipane__md-list">
                      {blk.items.map((item, k) => (
                        <li key={k}>{renderInlineRuns(parseInlineRuns(item))}</li>
                      ))}
                    </ol>
                  );
                }
                if (blk.kind === 'blockquote') {
                  return (
                    <blockquote key={bIdx} className="aipane__md-quote">
                      {blk.lines.map((line, k) => (
                        <div key={k}>{renderInlineRuns(parseInlineRuns(line))}</div>
                      ))}
                    </blockquote>
                  );
                }
                if (blk.kind === 'table') {
                  return (
                    <table key={bIdx} className="aipane__md-table">
                      <thead>
                        <tr>
                          {blk.headers.map((h, k) => (
                            <th key={k}>{renderInlineRuns(parseInlineRuns(h))}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {blk.rows.map((row, rk) => (
                          <tr key={rk}>
                            {row.map((cell, ck) => (
                              <td key={ck}>{renderInlineRuns(parseInlineRuns(cell))}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  );
                }
                return <p key={bIdx} className="aipane__md-p">{renderInlineRuns(parseInlineRuns(blk.text))}</p>;
              })}
            </div>
          );
        }

        const codeIdx = runningCodeIdx++;
        const blockKey = `${msgId}:${codeIdx}`;
        const isFixing = Boolean(fixingBlocks[blockKey]);
        const undoSnap = blockUndoMap[blockKey];
        const fixState = blockFixStatus[blockKey];
        const issues =
          magicFixEnabled && !streaming && !error && seg.lang !== 'terminal'
            ? detectCodeIssues(seg.code, seg.lang)
            : [];
        const isDragging = draggingBlockKey === `${msgIdx}:${codeIdx}`;
        const dropEdge = dropPos?.codeIdx === codeIdx ? dropPos.edge : null;
        const tokens = tokenizeCode(seg.code, seg.lang);
        const lineRows = splitTokensByLine(tokens);
        const activeLineRange = lineSel?.codeIdx === codeIdx ? lineSel : null;
        const quickFixOpen = magicFixEnabled && quickFixOpenIdx === codeIdx;
        const canFix =
          magicFixEnabled &&
          !streaming &&
          !error &&
          seg.code.trim().length > 0 &&
          seg.lang !== 'terminal' &&
          seg.lang !== 'bash' &&
          seg.lang !== 'sh';

        return (
          <div
            key={`${idx}:${codeIdx}`}
            className={`aipane__codeblock${isDragging ? ' is-dragging' : ''}${
              dropEdge === 'before' ? ' is-drop-before' : dropEdge === 'after' ? ' is-drop-after' : ''
            }`}
            data-lang={seg.lang || 'code'}
            data-codeblock-idx={codeIdx}
            data-testid={`chat-codeblock-${msgIdx}-${codeIdx}`}
            onDragOver={(e) => {
              if (streaming) return;
              if (!e.dataTransfer?.types?.includes('application/x-spid3r-codeblock') && !draggingBlockKey) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
              const edge = e.clientY - rect.top < rect.height / 2 ? 'before' : 'after';
              setDropPos({ codeIdx, edge });
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDropPos((cur) => (cur?.codeIdx === codeIdx ? null : cur));
              }
            }}
            onDrop={(e) => {
              const rawPayload = e.dataTransfer?.getData('application/x-spid3r-codeblock') || '';
              if (!rawPayload && !draggingBlockKey) return;
              e.preventDefault();
              const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
              const edge: 'before' | 'after' = e.clientY - rect.top < rect.height / 2 ? 'before' : 'after';
              setDropPos(null);
              onDropBlock(msgIdx, codeIdx, rawPayload, edge);
            }}
          >
            <div
              className="aipane__codeblock-head"
              data-testid={`codeblock-head-${msgIdx}-${codeIdx}`}
              draggable={!streaming}
              onDragStart={(e) => {
                if (streaming) {
                  e.preventDefault();
                  return;
                }
                const payload = JSON.stringify({
                  msgIdx,
                  codeIdx,
                  lang: seg.lang || 'spid3r',
                  code: seg.code,
                  path: seg.path || '',
                });
                e.dataTransfer.effectAllowed = 'copyMove';
                e.dataTransfer.setData('application/x-spid3r-codeblock', payload);
                e.dataTransfer.setData('text/plain', seg.code);
                const cardEl = (e.currentTarget as HTMLDivElement).closest('.aipane__codeblock');
                if (cardEl && e.dataTransfer.setDragImage) {
                  e.dataTransfer.setDragImage(cardEl, 24, 18);
                }
                onDragStartBlock({ msgIdx, codeIdx });
              }}
              onDragEnd={() => {
                setDropPos(null);
                onDragEndBlock();
              }}
            >
              <div className="aipane__codeblock-meta">
                {!streaming && (
                  <span
                    className="aipane__codeblock-drag"
                    data-testid={`codeblock-drag-${msgIdx}-${codeIdx}`}
                    title="Drag header to reorder inside chat or drop into editor/prompt box"
                    aria-label="Drag code block"
                  >
                    <Codicon name="gripper" size={13} />
                  </span>
                )}
                <span className="aipane__codeblock-lang">{seg.lang || 'spid3r'}</span>
                {issues.length > 0 && (
                  <button
                    type="button"
                    className="aipane__codeblock-issues"
                    data-testid={`codeblock-issues-${msgIdx}-${codeIdx}`}
                    aria-expanded={quickFixOpen}
                    onClick={(e) => {
                      e.stopPropagation();
                      setQuickFixOpenIdx((cur) => (cur === codeIdx ? null : codeIdx));
                    }}
                    title={issues.map((iss) => `L${iss.line}: ${iss.message}`).join('\n') + '\nClick to open Quick Fix menu'}
                  >
                    <Codicon name="lightbulb" size={11} />
                    <span>{issues.length} issue{issues.length === 1 ? '' : 's'}</span>
                  </button>
                )}
                {undoSnap && (
                  <span className="aipane__codeblock-fixed" title={`Applied inline: ${undoSnap.summary}`}>
                    Fixed
                  </span>
                )}
              </div>
              <div className="aipane__codeblock-actions">
                {totalCodeBlocks > 1 && !streaming && (
                  <>
                    <button
                      type="button"
                      className="aipane__code-iconbtn"
                      data-testid={`codeblock-move-up-${msgIdx}-${codeIdx}`}
                      disabled={codeIdx === 0}
                      onClick={() => onMoveBlock(codeIdx, codeIdx - 1)}
                      title="Move code block up"
                      aria-label="Move code block up"
                    >
                      <Codicon name="arrow-up" size={13} />
                    </button>
                    <button
                      type="button"
                      className="aipane__code-iconbtn"
                      data-testid={`codeblock-move-down-${msgIdx}-${codeIdx}`}
                      disabled={codeIdx === totalCodeBlocks - 1}
                      onClick={() => onMoveBlock(codeIdx, codeIdx + 1)}
                      title="Move code block down"
                      aria-label="Move code block down"
                    >
                      <Codicon name="arrow-down" size={13} />
                    </button>
                  </>
                )}
                {canFix && (
                  <button
                    type="button"
                    className={`aipane__code-iconbtn aipane__magic-btn${issues.length > 0 ? ' is-recommended' : ''}`}
                    data-testid={`codeblock-magic-fix-${msgIdx}-${codeIdx}`}
                    disabled={isFixing}
                    onClick={() => {
                      setQuickFixOpenIdx(null);
                      onMagicFixBlock(codeIdx, { lang: seg.lang, code: seg.code, path: seg.path });
                    }}
                    title="Magic Fix inline (VS Code Quick Fix)"
                    aria-label="Magic Fix inline"
                  >
                    <Codicon name={isFixing ? 'loading' : 'wand'} size={13} className={isFixing ? 'codicon-modifier-spin' : ''} />
                    {(issues.length > 0 || isFixing) && <span>{isFixing ? 'Fixing…' : 'Magic Fix'}</span>}
                  </button>
                )}
                {undoSnap && !isFixing && (
                  <button
                    type="button"
                    className="aipane__code-iconbtn aipane__code-undo"
                    data-testid={`codeblock-undo-fix-${msgIdx}-${codeIdx}`}
                    onClick={() => onUndoFixBlock(codeIdx)}
                    title="Undo inline Magic Fix"
                    aria-label="Undo inline Magic Fix"
                  >
                    <Codicon name="discard" size={13} />
                    <span>Undo</span>
                  </button>
                )}
                <button
                  type="button"
                  className="aipane__code-iconbtn"
                  data-testid={`codeblock-copy-${msgIdx}-${codeIdx}`}
                  onClick={() => {
                    const textToCopy = activeLineRange
                      ? sliceExactLines(seg.code, activeLineRange.start, activeLineRange.end)
                      : normalizeCodeText(seg.code);
                    void copyText(textToCopy).then((ok) => {
                      if (!ok) {
                        onToast('Clipboard access was denied.', 'warning');
                        return;
                      }
                      setCopiedBlock(idx);
                      setTimeout(() => setCopiedBlock((cur) => (cur === idx ? null : cur)), 1500);
                    });
                  }}
                  title={
                    copiedBlock === idx
                      ? 'Copied'
                      : activeLineRange
                        ? `Copy lines ${activeLineRange.start}-${activeLineRange.end}`
                        : 'Copy code'
                  }
                  aria-label="Copy code"
                >
                  <Codicon name={copiedBlock === idx ? 'check' : 'copy'} size={13} />
                </button>
                {!streaming && !error && seg.code.trim().length > 0 && (
                  <button
                    type="button"
                    className="aipane__code-iconbtn"
                    data-testid={`codeblock-insert-${msgIdx}-${codeIdx}`}
                    onClick={() =>
                      onInsertCode(
                        activeLineRange
                          ? sliceExactLines(seg.code, activeLineRange.start, activeLineRange.end)
                          : seg.code
                      )
                    }
                    title={
                      activeLineRange
                        ? `Insert lines ${activeLineRange.start}-${activeLineRange.end} at cursor`
                        : 'Insert at cursor'
                    }
                    aria-label="Insert at cursor"
                  >
                    <Codicon name="insert" size={13} />
                  </button>
                )}
              </div>
            </div>
            {fixState && (
              <div
                className={`aipane__fixstatus aipane__fixstatus--${fixState.kind}`}
                data-testid={`codeblock-fix-status-${msgIdx}-${codeIdx}`}
                role="status"
                aria-live="polite"
              >
                <Codicon
                  name={
                    fixState.kind === 'working'
                      ? 'loading'
                      : fixState.kind === 'success'
                        ? 'check'
                        : fixState.kind === 'info'
                          ? 'info'
                          : 'warning'
                  }
                  size={12}
                  className={fixState.kind === 'working' ? 'codicon-modifier-spin' : ''}
                />
                <span className="aipane__fixstatus-msg">{fixState.message}</span>
                {fixState.kind !== 'working' && onDismissFixStatus && (
                  <button
                    type="button"
                    className="aipane__fixstatus-close"
                    title="Dismiss"
                    aria-label="Dismiss fix status"
                    onClick={() => onDismissFixStatus(codeIdx)}
                  >
                    ×
                  </button>
                )}
              </div>
            )}
            {quickFixOpen && (
              <div className="aipane__quickfix-menu" data-testid={`codeblock-quickfix-menu-${msgIdx}-${codeIdx}`} role="menu">
                <div className="aipane__quickfix-head">
                  <span>Quick Fix actions</span>
                  <button type="button" className="mini" onClick={() => setQuickFixOpenIdx(null)} title="Close (Esc)">
                    ×
                  </button>
                </div>
                {issues.map((iss, k) => (
                  <button
                    key={`${iss.line}:${iss.code}:${k}`}
                    type="button"
                    className="aipane__quickfix-item"
                    data-testid={`codeblock-quickfix-item-${msgIdx}-${codeIdx}-${k}`}
                    onClick={() => {
                      setQuickFixOpenIdx(null);
                      onMagicFixBlock(codeIdx, { lang: seg.lang, code: seg.code, path: seg.path }, iss);
                    }}
                  >
                    <Codicon name="lightbulb-autofix" size={12} />
                    <span className="aipane__quickfix-loc">L{iss.line}</span>
                    <span className="aipane__quickfix-msg">{iss.message}</span>
                  </button>
                ))}
                <div className="aipane__quickfix-footer">
                  <button
                    type="button"
                    className="mini mini--primary"
                    data-testid={`codeblock-quickfix-all-${msgIdx}-${codeIdx}`}
                    onClick={() => {
                      setQuickFixOpenIdx(null);
                      onMagicFixBlock(codeIdx, { lang: seg.lang, code: seg.code, path: seg.path });
                    }}
                  >
                    <Codicon name="wand" size={12} />
                    <span>Fix All Inline</span>
                  </button>
                  {aiOnline && (
                    <button
                      type="button"
                      className="mini"
                      data-testid={`codeblock-quickfix-ai-${msgIdx}-${codeIdx}`}
                      onClick={() => {
                        setQuickFixOpenIdx(null);
                        onMagicFixBlock(codeIdx, { lang: seg.lang, code: seg.code, path: seg.path }, undefined, true);
                      }}
                    >
                      AI Repair Inline
                    </button>
                  )}
                  <button
                    type="button"
                    className="mini"
                    onClick={() => {
                      setQuickFixOpenIdx(null);
                      onInsertCode(seg.code);
                    }}
                  >
                    Insert into Editor
                  </button>
                </div>
              </div>
            )}
            {activeLineRange && (
              <div className="aipane__codeblock-linebar" data-testid={`codeblock-linebar-${msgIdx}-${codeIdx}`}>
                <span className="aipane__codeblock-linerange">
                  {activeLineRange.start === activeLineRange.end
                    ? `Selected L${activeLineRange.start}`
                    : `Selected L${activeLineRange.start}–L${activeLineRange.end}`}
                </span>
                {magicFixEnabled && (
                  <button
                    type="button"
                    className="mini mini--primary"
                    data-testid={`codeblock-fix-lines-${msgIdx}-${codeIdx}`}
                    onClick={() =>
                      onMagicFixLines(
                        codeIdx,
                        { lang: seg.lang, code: seg.code, path: seg.path },
                        activeLineRange.start,
                        activeLineRange.end
                      )
                    }
                  >
                    <Codicon name="wand" size={11} />
                    <span>
                      {activeLineRange.start === activeLineRange.end ? 'Magic Fix Line' : 'Magic Fix Lines'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className="mini"
                  data-testid={`codeblock-copy-lines-${msgIdx}-${codeIdx}`}
                  onClick={() => {
                    const text = sliceExactLines(seg.code, activeLineRange.start, activeLineRange.end);
                    void copyText(text).then((ok) => {
                      if (ok) onToast(`Copied exact lines L${activeLineRange.start}-L${activeLineRange.end}`, 'success');
                    });
                  }}
                >
                  Copy Lines
                </button>
                <button
                  type="button"
                  className="mini"
                  data-testid={`codeblock-quote-lines-${msgIdx}-${codeIdx}`}
                  onClick={() => {
                    const text = sliceExactLines(seg.code, activeLineRange.start, activeLineRange.end);
                    onQuoteCode(`\`\`\`${seg.lang || 'spid3r'}\n${text}\n\`\`\`\n`);
                  }}
                >
                  Quote in Chat
                </button>
                <button
                  type="button"
                  className="mini"
                  data-testid={`codeblock-insert-lines-${msgIdx}-${codeIdx}`}
                  onClick={() => {
                    const text = sliceExactLines(seg.code, activeLineRange.start, activeLineRange.end);
                    onInsertCode(text);
                  }}
                >
                  Insert Lines
                </button>
                <button type="button" className="mini" onClick={() => setLineSel(null)} title="Clear line selection">
                  ×
                </button>
              </div>
            )}
            <pre
              className="aipane__codeblock-body"
              onCopy={(e) => {
                const selected = extractSelectedCodeText(e.currentTarget);
                const text =
                  selected ||
                  (activeLineRange ? sliceExactLines(seg.code, activeLineRange.start, activeLineRange.end) : '');
                if (!text || !e.clipboardData) return;
                e.preventDefault();
                e.clipboardData.setData('text/plain', text);
              }}
            >
              <code>
                {lineRows.map((rowToks, rowIdx) => {
                  const ln = rowIdx + 1;
                  const isLineSelected =
                    Boolean(activeLineRange) &&
                    ln >= (activeLineRange?.start ?? 0) &&
                    ln <= (activeLineRange?.end ?? 0);
                  return (
                    <div
                      key={ln}
                      className={`aipane__code-line${isLineSelected ? ' is-selected' : ''}`}
                      data-line={ln}
                      onContextMenu={(e) => {
                        if (streaming || error) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setQuickFixOpenIdx(null);
                        setCtxMenu({ codeIdx, line: ln, x: e.clientX, y: e.clientY });
                      }}
                    >
                      <button
                        type="button"
                        className="aipane__code-ln"
                        data-testid={`codeblock-ln-${msgIdx}-${codeIdx}-${ln}`}
                        title={`Select line ${ln} (Shift+Click for range)`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setLineSel((cur) => {
                            if (e.shiftKey && cur && cur.codeIdx === codeIdx) {
                              const lo = Math.min(cur.anchor, ln);
                              const hi = Math.max(cur.anchor, ln);
                              return { codeIdx, anchor: cur.anchor, start: lo, end: hi };
                            }
                            if (cur && cur.codeIdx === codeIdx && cur.start === ln && cur.end === ln) {
                              return null;
                            }
                            return { codeIdx, anchor: ln, start: ln, end: ln };
                          });
                        }}
                      >
                        {ln}
                      </button>
                      <span className="aipane__code-text">
                        {rowToks.length > 0
                          ? rowToks.map((tok: CodeToken, ti: number) =>
                              tok.kind === 'plain' ? (
                                tok.text
                              ) : (
                                <span key={ti} className={`tok-${tok.kind}`}>
                                  {tok.text}
                                </span>
                              )
                            )
                          : '\u200B'}
                      </span>
                    </div>
                  );
                })}
              </code>
            </pre>
            {ctxMenu?.codeIdx === codeIdx && (
              <div
                className="aipane__ctx-menu"
                data-testid="codeblock-context-menu"
                role="menu"
                style={{
                  left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 236)),
                  top: Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 200)),
                }}
              >
                {magicFixEnabled && (
                  <>
                    <button
                      type="button"
                      className="aipane__ctx-item"
                      data-testid="codeblock-ctx-fix-line"
                      onClick={() => {
                        const targetLine = ctxMenu.line;
                        setCtxMenu(null);
                        onMagicFixLines(codeIdx, { lang: seg.lang, code: seg.code, path: seg.path }, targetLine, targetLine);
                      }}
                    >
                      <Codicon name="wand" size={12} />
                      <span>Magic Fix Line {ctxMenu.line}</span>
                    </button>
                    {activeLineRange && activeLineRange.end > activeLineRange.start && (
                      <button
                        type="button"
                        className="aipane__ctx-item"
                        data-testid="codeblock-ctx-fix-range"
                        onClick={() => {
                          setCtxMenu(null);
                          onMagicFixLines(
                            codeIdx,
                            { lang: seg.lang, code: seg.code, path: seg.path },
                            activeLineRange.start,
                            activeLineRange.end
                          );
                        }}
                      >
                        <Codicon name="wand" size={12} />
                        <span>
                          Magic Fix L{activeLineRange.start}–L{activeLineRange.end}
                        </span>
                      </button>
                    )}
                    {canFix && (
                      <button
                        type="button"
                        className="aipane__ctx-item"
                        data-testid="codeblock-ctx-fix-block"
                        onClick={() => {
                          setCtxMenu(null);
                          onMagicFixBlock(codeIdx, { lang: seg.lang, code: seg.code, path: seg.path });
                        }}
                      >
                        <Codicon name="sparkle" size={12} />
                        <span>Magic Fix Entire Block</span>
                      </button>
                    )}
                    <div className="aipane__ctx-sep" />
                  </>
                )}
                <button
                  type="button"
                  className="aipane__ctx-item"
                  onClick={() => {
                    const lineText = sliceExactLines(seg.code, ctxMenu.line, ctxMenu.line);
                    setCtxMenu(null);
                    void copyText(lineText).then((ok) => {
                      if (ok) onToast(`Copied line ${ctxMenu.line}`, 'success');
                    });
                  }}
                >
                  <Codicon name="copy" size={12} />
                  <span>Copy Line {ctxMenu.line}</span>
                </button>
                <button
                  type="button"
                  className="aipane__ctx-item"
                  onClick={() => {
                    const lineText = sliceExactLines(seg.code, ctxMenu.line, ctxMenu.line);
                    setCtxMenu(null);
                    onInsertCode(lineText);
                  }}
                >
                  <Codicon name="insert" size={12} />
                  <span>Insert Line {ctxMenu.line} at Cursor</span>
                </button>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
});
