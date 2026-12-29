/**
 * Central IDE state. Kept in one reducer so that tab/document/diagnostic
 * transitions are explicit and testable, rather than scattered across
 * component-local useState calls.
 */
import { createContext, useContext } from 'react';
import type { AiHardwareRecommendation } from '../lib/ai';
import type { Diagnostic, EcosystemMode } from '../lib/api';

/**
 * `spid3r run --engine` accepts exactly these three. WebAssembly is a bundle
 * target (`bundle --target wasm`), not an execution engine, so it is not here.
 */
export type Engine = 'tree' | 'vm' | 'native';
/** Tier-1 LLVM JIT mode. Only meaningful on the vm engine. */
export type JitMode = 'off' | 'auto' | 'eager';
export type SidebarView = 'explorer' | 'search' | 'git' | 'outline' | 'run' | 'ecosystem';
export type PanelTab = 'problems' | 'output' | 'terminal' | 'bytecode' | 'profile';
export type TabKind = 'file' | 'preview' | 'media' | 'binary';

export const PREVIEW_TAB_WEB = '__preview__:web';
export const PREVIEW_TAB_MOBILE = '__preview__:mobile-preview';

export function isPreviewTab(tabOrPath: Pick<OpenTab, 'path' | 'kind'> | string | null | undefined): boolean {
  if (!tabOrPath) return false;
  if (typeof tabOrPath === 'string') return tabOrPath.startsWith('__preview__:');
  return tabOrPath.kind === 'preview' || tabOrPath.path.startsWith('__preview__:');
}

/** Media and binary tabs are rendered by read-only viewers, never bound to a Monaco text model. */
export function isViewerTab(tab: Pick<OpenTab, 'kind'> | null | undefined): boolean {
  return tab?.kind === 'media' || tab?.kind === 'binary';
}

/**
 * A request queued for the AI pane by some other surface (the Problems panel,
 * the command palette). The pane consumes it and clears it — state is the
 * channel so no component needs a handle on another component's client.
 */
export type AiRequestKind = 'generate' | 'refactor' | 'explain' | 'diagnose';
export interface AiRequest {
  /** Distinguishes two identical requests so the pane consumes each once. */
  nonce: number;
  kind: AiRequestKind;
  payload: Record<string, unknown>;
}

export interface OpenTab {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  language: string;
  kind?: TabKind;
  previewTarget?: 'web' | 'mobile-preview';
  cursor?: { line: number; column: number };
  pinned?: boolean;
}

export interface FileNode {
  name: string;
  path: string;
  isDir: boolean;
  children?: FileNode[];
  expanded?: boolean;
}

export interface OutputLine {
  kind: 'stdout' | 'stderr' | 'info' | 'command' | 'success' | 'error';
  text: string;
  channel?: 'run' | 'lsp' | 'system' | 'debug';
}

export interface IdeState {
  rootPath: string;
  tree: FileNode[];
  tabs: OpenTab[];
  activePath: string | null;
  splitPath: string | null;
  engine: Engine;
  jit: JitMode;
  sidebarView: SidebarView;
  sidebarVisible: boolean;
  panelTab: PanelTab;
  panelVisible: boolean;
  /**
   * The AI chat lives in its own right sidebar (VS Code Copilot Chat layout),
   * not the bottom panel. Visible by default; toggled from the editor toolbar,
   * the status-bar chip, or Ctrl+Alt+I.
   */
  aiChatVisible: boolean;
  aiChatWidth: number;
  diagnostics: Record<string, Diagnostic[]>;
  output: OutputLine[];
  running: boolean;
  status: string;
  spid3rVersion: string | null;
  spid3rAvailable: boolean;
  lspStatus: 'connecting' | 'ready' | 'error' | 'stopped';
  /** AI runtime state — mirrors the bridge's /ai status (plan §11). */
  ai: {
    phase: 'stopped' | 'starting' | 'ready' | 'error';
    /** Finer than `phase` while starting: spawning → loading → verifying. */
    startupPhase: 'idle' | 'downloading-engine' | 'spawning' | 'loading' | 'verifying' | 'ready';
    modelId: string | null;
    lastError: string | null;
    /** How long the resident engine took to load and verify, in ms. */
    startupMs: number | null;
    /**
     * The resident model's context window, in tokens — null when no engine is
     * running. The composer's meter compares the conversation estimate against
     * this, which is the only way a user can see the window filling up before
     * the oldest turns start being trimmed.
     */
    ctxTokens: number | null;
    /**
     * Why the engine is not running (`spawn`, `port`, `model`, `memory`,
     * `inference`, `crash`, `timeout`, `config`) and one sentence the user can
     * act on. Kept apart from `lastError` because the UI routes on the class:
     * a bad model opens the model manager, a taken port offers Retry.
     */
    errorKind: string | null;
    hint: string | null;
    enabled: boolean;
    autoDisabledByHardware: boolean;
    aiRecommendation: AiHardwareRecommendation | null;
    /** Persisted chat-model preference (null = manifest default). */
    preferredChatModelId: string | null;
    /**
     * Whether requests may include a project index (plan §5F: project context
     * "only when necessary and permitted by the user"). Off by default.
     */
    projectContext: boolean;
  };
  /** One-shot request queued for the AI pane; null when idle. */
  aiRequest: AiRequest | null;
  coverage: Array<{ file: string; percent: number; covered: number; total: number }>;
  profile: { instructions: number; rows: Array<{ count: number; percent: number; opcode: string }> };
  disasm: Array<{ title: string; bytes: number; instructions: Array<{ offset: string; text: string }> }>;
  ecosystem: {
    mode: EcosystemMode;
    projectName: string;
    slug: string;
    /** True when the active root is a folder outside the managed workspace area. */
    isExternal: boolean;
    webServerUrl: string | null;
    mobilePreviewUrl: string | null;
    previewUrl: string | null;
    previewDevice: 'desktop' | 'mobile' | 'tablet';
  };
}

export const initialState: IdeState = {
  rootPath: '',
  tree: [],
  tabs: [],
  activePath: null,
  splitPath: null,
  engine: 'vm',
  jit: 'auto',
  sidebarView: 'explorer',
  sidebarVisible: true,
  panelTab: 'problems',
  panelVisible: true,
  aiChatVisible: true,
  aiChatWidth: 360,
  diagnostics: {},
  output: [],
  running: false,
  status: 'Ready',
  spid3rVersion: null,
  spid3rAvailable: false,
  lspStatus: 'connecting',
  ai: {
    phase: 'stopped',
    startupPhase: 'idle',
    modelId: null,
    lastError: null,
    startupMs: null,
    errorKind: null,
    hint: null,
    ctxTokens: null,
    enabled: true,
    autoDisabledByHardware: false,
    aiRecommendation: null,
    preferredChatModelId: null,
    projectContext: false,
  },
  aiRequest: null,
  coverage: [],
  profile: { instructions: 0, rows: [] },
  disasm: [],
  ecosystem: {
    mode: 'workspace',
    projectName: 'Default Workspace',
    slug: 'default',
    isExternal: false,
    webServerUrl: null,
    mobilePreviewUrl: null,
    previewUrl: null,
    previewDevice: 'desktop',
  },
};

export type Action =
  | { type: 'setTree'; tree: FileNode[]; rootPath: string }
  | { type: 'setExpanded'; path: string; expanded: boolean; children?: FileNode[] }
  | { type: 'openTab'; tab: OpenTab }
  | { type: 'closeTab'; path: string }
  | { type: 'closeTabs'; paths: string[] }
  | { type: 'togglePinTab'; path: string }
  | { type: 'reorderTab'; fromPath: string; toPath: string }
  | { type: 'activateTab'; path: string }
  | { type: 'setSplitPath'; path: string | null }
  | { type: 'setTabContent'; path: string; content: string }
  | { type: 'markSaved'; path: string; content: string }
  | { type: 'setEngine'; engine: Engine }
  | { type: 'setJit'; jit: JitMode }
  | { type: 'setSidebarView'; view: SidebarView }
  | { type: 'toggleSidebar' }
  | { type: 'setSidebarVisible'; visible: boolean }
  | { type: 'setAiChatVisible'; visible: boolean }
  | { type: 'setAiChatWidth'; width: number }
  | { type: 'setPanelTab'; tab: PanelTab }
  | { type: 'togglePanel' }
  | { type: 'setPanelVisible'; visible: boolean }
  | { type: 'setDiagnostics'; path: string; diagnostics: Diagnostic[]; source: 'lsp' | 'check' }
  | { type: 'appendOutput'; lines: OutputLine[] }
  | { type: 'clearOutput' }
  | { type: 'setRunning'; running: boolean }
  | { type: 'setStatus'; status: string }
  | { type: 'setInfo'; version: string | null; available: boolean; rootPath: string }
  | { type: 'setLspStatus'; status: IdeState['lspStatus'] }
  | {
      type: 'setAiStatus';
      phase: IdeState['ai']['phase'];
      modelId: string | null;
      lastError?: string | null;
      preferredChatModelId?: string | null;
      startupPhase?: IdeState['ai']['startupPhase'];
      errorKind?: string | null;
      hint?: string | null;
      startupMs?: number | null;
      ctxTokens?: number | null;
    }
  | { type: 'toggleAi' }
  | { type: 'setAiEnabled'; enabled: boolean; autoDisabled?: boolean }
  | { type: 'setAiRecommendation'; recommendation: AiHardwareRecommendation | null }
  | { type: 'toggleAiProjectContext' }
  | { type: 'requestAi'; kind: AiRequestKind; payload: Record<string, unknown> }
  | { type: 'consumeAiRequest' }
  | { type: 'setCoverage'; coverage: IdeState['coverage'] }
  | { type: 'setProfile'; profile: IdeState['profile'] }
  | { type: 'setDisasm'; disasm: IdeState['disasm'] }
  | { type: 'renameTab'; from: string; to: string; name: string }
  | { type: 'resetWorkspace'; rootPath: string; mode: EcosystemMode; projectName: string; slug: string; isExternal?: boolean }
  | { type: 'setEcosystem'; patch: Partial<IdeState['ecosystem']> };

export function reducer(state: IdeState, action: Action): IdeState {
  switch (action.type) {
    case 'setTree':
      return { ...state, tree: action.tree, rootPath: action.rootPath || state.rootPath };

    case 'setExpanded':
      return {
        ...state,
        tree: updateNode(state.tree, action.path, (n) => ({
          ...n,
          expanded: action.expanded,
          children: action.children ?? n.children,
        })),
      };

    case 'openTab': {
      const exists = state.tabs.find((t) => t.path === action.tab.path);
      if (exists) return { ...state, activePath: action.tab.path };
      return { ...state, tabs: [...state.tabs, action.tab], activePath: action.tab.path };
    }

    case 'closeTab': {
      const idx = state.tabs.findIndex((t) => t.path === action.path);
      if (idx === -1) return state;
      const tabs = state.tabs.filter((t) => t.path !== action.path);
      let activePath = state.activePath;
      if (state.activePath === action.path) {
        activePath = tabs[Math.min(idx, tabs.length - 1)]?.path ?? null;
      }
      // Drop the closed file's diagnostics, or the Problems panel keeps counting
      // a file that is no longer open and clicking the row 404s.
      const diagnostics = { ...state.diagnostics };
      delete diagnostics[action.path];
      const splitPath = state.splitPath === action.path ? null : state.splitPath;
      return { ...state, tabs, activePath, splitPath, diagnostics };
    }

    case 'closeTabs': {
      if (action.paths.length === 0) return state;
      const closing = new Set(action.paths);
      const activeIdx = state.activePath ? state.tabs.findIndex((t) => t.path === state.activePath) : -1;
      const tabs = state.tabs.filter((t) => !closing.has(t.path));
      if (tabs.length === state.tabs.length) return state;
      let activePath = state.activePath;
      if (activePath && closing.has(activePath)) {
        const rightCandidate = state.tabs.slice(Math.max(0, activeIdx + 1)).find((t) => !closing.has(t.path));
        const leftCandidate = [...state.tabs.slice(0, Math.max(0, activeIdx))].reverse().find((t) => !closing.has(t.path));
        activePath = (rightCandidate ?? leftCandidate ?? tabs[0])?.path ?? null;
      }
      const diagnostics = { ...state.diagnostics };
      for (const p of closing) delete diagnostics[p];
      const splitPath = state.splitPath && closing.has(state.splitPath) ? null : state.splitPath;
      return { ...state, tabs, activePath, splitPath, diagnostics };
    }

    case 'togglePinTab': {
      const idx = state.tabs.findIndex((t) => t.path === action.path);
      if (idx === -1) return state;
      const nextTabs = state.tabs.map((t) => (t.path === action.path ? { ...t, pinned: !t.pinned } : t));
      const pinned = nextTabs.filter((t) => t.pinned);
      const unpinned = nextTabs.filter((t) => !t.pinned);
      return { ...state, tabs: [...pinned, ...unpinned] };
    }

    case 'reorderTab': {
      if (action.fromPath === action.toPath) return state;
      const fromIdx = state.tabs.findIndex((t) => t.path === action.fromPath);
      const toIdx = state.tabs.findIndex((t) => t.path === action.toPath);
      if (fromIdx === -1 || toIdx === -1) return state;
      const copy = [...state.tabs];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      const pinned = copy.filter((t) => t.pinned);
      const unpinned = copy.filter((t) => !t.pinned);
      return { ...state, tabs: [...pinned, ...unpinned] };
    }

    case 'activateTab':
      return { ...state, activePath: action.path };

    case 'setSplitPath':
      return { ...state, splitPath: action.path };

    case 'setTabContent':
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.path === action.path ? { ...t, content: action.content } : t)),
      };

    case 'markSaved':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.path === action.path ? { ...t, content: action.content, savedContent: action.content } : t
        ),
      };

    case 'renameTab': {
      // Diagnostics are keyed by path, so a rename has to carry them across or
      // the Problems panel keeps pointing at a file that no longer exists.
      // Markers are not state — they live on the Monaco models — so there is
      // nothing to migrate for them here.
      const diagnostics = { ...state.diagnostics };
      if (action.from !== action.to && diagnostics[action.from]) {
        diagnostics[action.to] = diagnostics[action.from];
        delete diagnostics[action.from];
      }
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.path === action.from ? { ...t, path: action.to, name: action.name } : t
        ),
        activePath: state.activePath === action.from ? action.to : state.activePath,
        splitPath: state.splitPath === action.from ? action.to : state.splitPath,
        diagnostics,
      };
    }

    case 'setEngine':
      return { ...state, engine: action.engine };

    case 'setJit':
      return { ...state, jit: action.jit };

    case 'setSidebarView':
      return { ...state, sidebarView: action.view, sidebarVisible: true };

    case 'toggleSidebar':
      return { ...state, sidebarVisible: !state.sidebarVisible };

    case 'setSidebarVisible':
      return { ...state, sidebarVisible: action.visible };

    case 'setPanelTab':
      return { ...state, panelTab: action.tab, panelVisible: true };

    case 'togglePanel':
      return { ...state, panelVisible: !state.panelVisible };

    case 'setPanelVisible':
      return { ...state, panelVisible: action.visible };

    case 'setAiChatVisible':
      return { ...state, aiChatVisible: action.visible };

    case 'setAiChatWidth':
      return { ...state, aiChatWidth: Math.min(760, Math.max(280, action.width)) };

    case 'setDiagnostics': {
      // Replace only the entries belonging to the reporting source, and deduplicate
      // identical findings across LSP and compiler check passes.
      const previous = state.diagnostics[action.path] ?? [];
      const kept = previous.filter((d) => (d.source ?? 'lsp') !== action.source);
      const rawMerged = action.source === 'check' ? [...action.diagnostics, ...kept] : [...kept, ...action.diagnostics];
      const seen = new Set<string>();
      const merged: Diagnostic[] = [];
      for (const d of rawMerged) {
        // A malformed diagnostic must never take the whole IDE down: this
        // reducer runs during render, so one bad entry used to unmount the
        // app to a blank screen.
        const cleanMsg = String(d.message ?? '')
          .replace(/\s*\[[A-Za-z0-9_-]+\]\s*$/, '')
          .trim()
          .toLowerCase();
        const sig = `${d.line}:${d.col}:${d.code || cleanMsg}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        merged.push(d);
      }
      const diagnostics = { ...state.diagnostics };
      if (merged.length === 0) delete diagnostics[action.path];
      else diagnostics[action.path] = merged;
      return { ...state, diagnostics };
    }

    case 'appendOutput':
      return { ...state, output: [...state.output, ...action.lines].slice(-4000) };

    case 'clearOutput':
      return { ...state, output: [] };

    case 'setRunning':
      return { ...state, running: action.running };

    case 'setStatus':
      return { ...state, status: action.status };

    case 'setInfo':
      return { ...state, spid3rVersion: action.version, spid3rAvailable: action.available, rootPath: action.rootPath };

    case 'setLspStatus':
      return { ...state, lspStatus: action.status };

    case 'setAiStatus':
      return {
        ...state,
        ai: {
          ...state.ai,
          phase: action.phase,
          startupPhase: action.startupPhase ?? (action.phase === 'ready' ? 'ready' : action.phase === 'stopped' ? 'idle' : state.ai.startupPhase),
          modelId: action.modelId,
          preferredChatModelId: action.preferredChatModelId === undefined ? state.ai.preferredChatModelId : action.preferredChatModelId,
          lastError: action.lastError === undefined ? (action.phase === 'ready' ? null : state.ai.lastError) : action.lastError,
          // A ready engine has no failure to explain; keeping a stale kind
          // would leave the pane offering "open the model manager" for a model
          // that is running fine.
          startupMs: action.startupMs === undefined ? state.ai.startupMs : action.startupMs,
          errorKind: action.errorKind === undefined ? (action.phase === 'ready' ? null : state.ai.errorKind) : action.errorKind,
          hint: action.hint === undefined ? (action.phase === 'ready' ? null : state.ai.hint) : action.hint,
          ctxTokens: action.ctxTokens === undefined ? state.ai.ctxTokens : action.ctxTokens,
        },
      };

    case 'toggleAi':
      return {
        ...state,
        ai: {
          ...state.ai,
          enabled: !state.ai.enabled,
          autoDisabledByHardware: state.ai.enabled ? state.ai.autoDisabledByHardware : false,
        },
      };

    case 'setAiEnabled':
      return {
        ...state,
        ai: {
          ...state.ai,
          enabled: action.enabled,
          autoDisabledByHardware: Boolean(action.autoDisabled && !action.enabled),
        },
      };

    case 'setAiRecommendation':
      return { ...state, ai: { ...state.ai, aiRecommendation: action.recommendation } };

    case 'toggleAiProjectContext':
      return { ...state, ai: { ...state.ai, projectContext: !state.ai.projectContext } };

    case 'requestAi':
      // Opening the chat sidebar is part of the request: a Problems-row action
      // that queued work into a hidden pane would look like nothing happened.
      return {
        ...state,
        aiRequest: { nonce: Date.now() + Math.random(), kind: action.kind, payload: action.payload },
        aiChatVisible: true,
      };

    case 'consumeAiRequest':
      return state.aiRequest ? { ...state, aiRequest: null } : state;

    case 'setCoverage':
      return { ...state, coverage: action.coverage };

    case 'setProfile':
      return { ...state, profile: action.profile };

    case 'setDisasm':
      return { ...state, disasm: action.disasm };

    case 'resetWorkspace':
      return {
        ...state,
        rootPath: action.rootPath,
        tree: [],
        tabs: [],
        activePath: null,
        splitPath: null,
        diagnostics: {},
        coverage: [],
        profile: { instructions: 0, rows: [] },
        disasm: [],
        ecosystem: {
          mode: action.mode,
          projectName: action.projectName,
          slug: action.slug,
          isExternal: Boolean(action.isExternal),
          webServerUrl: null,
          mobilePreviewUrl: null,
          previewUrl: null,
          previewDevice: action.mode === 'mobile' ? 'mobile' : 'desktop',
        },
      };

    case 'setEcosystem':
      return { ...state, ecosystem: { ...state.ecosystem, ...action.patch } };

    default:
      return state;
  }
}

function updateNode(nodes: FileNode[], path: string, fn: (n: FileNode) => FileNode): FileNode[] {
  return nodes.map((n) => {
    if (n.path === path) return fn(n);
    if (n.children) return { ...n, children: updateNode(n.children, path, fn) };
    return n;
  });
}

export const IdeContext = createContext<{
  state: IdeState;
  dispatch: React.Dispatch<Action>;
} | null>(null);

export function useIde() {
  const ctx = useContext(IdeContext);
  if (!ctx) throw new Error('useIde must be used inside IdeContext');
  return ctx;
}

export function isDirty(tab: OpenTab): boolean {
  if (isPreviewTab(tab)) return false;
  return tab.content !== tab.savedContent;
}

const IDE_SESSION_KEY = 'spid3r.ide.session.v1';

export interface IdeSessionSnapshot {
  slug?: string;
  tabs?: string[];
  activePath?: string | null;
  splitPath?: string | null;
  sidebarView?: SidebarView;
  sidebarVisible?: boolean;
  panelTab?: PanelTab;
  panelVisible?: boolean;
  aiChatVisible?: boolean;
  aiChatWidth?: number;
  theme?: 'dark' | 'light';
  sidebarWidth?: number;
  panelHeight?: number;
  engine?: Engine;
  jit?: JitMode;
}

export function loadIdeSession(): IdeSessionSnapshot | null {
  try {
    const raw = window.localStorage.getItem(IDE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const snap = parsed as Record<string, unknown>;
    if (snap.panelTab === 'preview') snap.panelTab = 'output';
    return snap as unknown as IdeSessionSnapshot;
  } catch {
    return null;
  }
}

export function saveIdeSession(snapshot: IdeSessionSnapshot): void {
  try {
    window.localStorage.setItem(IDE_SESSION_KEY, JSON.stringify(snapshot));
    if (snapshot.slug) {
      saveProjectSession(snapshot.slug, snapshot);
    }
  } catch {
    /* quota/storage blocked */
  }
}

const IDE_PROJECT_SESSIONS_KEY = 'spid3r.ide.sessions.byProject.v1';

export function loadProjectSession(slug: string): IdeSessionSnapshot | null {
  try {
    const raw = window.localStorage.getItem(IDE_PROJECT_SESSIONS_KEY);
    if (!raw) return null;
    const all = JSON.parse(raw) as Record<string, IdeSessionSnapshot>;
    const entry = all?.[slug];
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

export function saveProjectSession(slug: string, snapshot: IdeSessionSnapshot): void {
  try {
    const raw = window.localStorage.getItem(IDE_PROJECT_SESSIONS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, IdeSessionSnapshot>) : {};
    const next: Record<string, IdeSessionSnapshot> = parsed && typeof parsed === 'object' ? { ...parsed } : {};
    next[slug] = snapshot;
    window.localStorage.setItem(IDE_PROJECT_SESSIONS_KEY, JSON.stringify(next));
  } catch {
    /* quota/storage blocked */
  }
}
