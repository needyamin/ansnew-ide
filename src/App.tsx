import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import * as monaco from 'monaco-editor';
import { Editor, isSpid3rSource, languageForPath } from './components/Editor';
import { Explorer } from './components/Explorer';
import { Panel, writeToTerminal } from './components/Panel';
import { StatusBar } from './components/StatusBar';
import { Tabs } from './components/Tabs';
import { AIPane } from './components/AIPane';
import { Palette, type Command } from './components/Palette';
import { MenuBar, type TopMenu } from './components/MenuBar';
import {
  RunView,
  type DebugSessionUiState,
  type LaunchConfig,
  type TestCaseResult,
  type TestRunState,
} from './components/RunView';
import { EcosystemView } from './components/EcosystemView';
import { SplashScreen } from './components/SplashScreen';
import { EcosystemWizard } from './components/EcosystemWizard';
import { OpenProjectModal, type OpenProjectTab } from './components/OpenProjectModal';
import { Codicon, IconFileCode } from './components/icons';
import {
  IdeContext,
  initialState,
  isDirty,
  isPreviewTab,
  isViewerTab,
  loadIdeSession,
  loadProjectSession,
  PREVIEW_TAB_MOBILE,
  PREVIEW_TAB_WEB,
  reducer,
  saveIdeSession,
  type OpenTab,
  type SidebarView,
} from './state/ide';
import { setupMonaco, applyTheme } from './lib/monaco-setup';
import { LspClient, pathToUri } from './lib/lsp';
import { uriToPath } from './lib/uri';
import { DapClient, type DapStackFrame, type DapVariable } from './lib/dap';
import { AiClient, shortModelName, statusToAction, type Proposal } from './lib/ai';
import {
  isDestructiveSnippetOverwrite,
  minimalLineSpan,
  relocateSpan,
  surgicalRevert,
} from './lib/exact-patch';
import { ChangeJournal } from './lib/change-journal';
import { normalizeWorkspacePath } from './lib/chat-actions';
import { ModelSetup } from './components/ModelSetup';
import { ProvidersSetup } from './components/ProvidersSetup';
import { StorageHubModal, type StorageHubTab } from './components/StorageHubModal';
import { ToolchainSetupModal } from './components/ToolchainSetupModal';
import { KeyboardShortcutsModal } from './components/KeyboardShortcutsModal';
import { AboutModal } from './components/AboutModal';
import { SettingsModal } from './components/SettingsModal';
import { loadIdeSettings, saveIdeSettings, setCodeSuggestionEnabled, setMagicFixEnabled, type IdeSettings } from './lib/settings';
import { applyLocalMagicFixes, stripCodeFence } from './lib/magic-fix';
import { SourceControlView } from './components/SourceControlView';
import { useFocusTrap } from './lib/useFocusTrap';
import { MonacoDiffModal, type DiffModalRequest } from './components/MonacoDiffModal';
import { ConfirmDialog, type ConfirmDialogProps } from './components/ConfirmDialog';
import { registerSpid3rInlineCompletion, setInlineCompletionEnabled, getAiAcceptanceTelemetry } from './lib/completion';
import {
  api,
  ApiError,
  streamExec,
  parseCheckJsonl,
  parseProfile,
  parseCoverage,
  parseDisasm,
  wsUrl,
  type Diagnostic,
  type EcosystemMode,
  type EcosystemProjectMeta,
  type EcosystemSwitchResponse,
  type FsEntry,
  type GitStatusResponse,
  type RecentFolder,
  type SearchMatch,
} from './lib/api';
import { isBinaryPath, isMediaPath } from './lib/file-viewers';

/**
 * Builds the tab payload for a workspace path. Binary media never goes through
 * `/api/fs/read` (which rejects binaries); its viewer streams from
 * `/api/fs/media` instead, so the tab keeps empty content and is never dirty.
 * Other binaries (`.wasm`, `.exe`, archives, …) are refused by `/api/fs/read`
 * with 415; those open in the read-only binary viewer instead of erroring.
 */
async function loadTabFromPath(rel: string): Promise<OpenTab> {
  const name = rel.split('/').pop() || rel;
  if (isMediaPath(rel)) {
    return { path: rel, name, content: '', savedContent: '', language: 'plaintext', kind: 'media' };
  }
  if (isBinaryPath(rel)) {
    return { path: rel, name, content: '', savedContent: '', language: 'plaintext', kind: 'binary' };
  }
  try {
    const fileRes = await api.readFile(rel);
    return {
      path: rel,
      name,
      content: fileRes.content,
      savedContent: fileRes.content,
      language: languageForPath(rel),
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 415) {
      return { path: rel, name, content: '', savedContent: '', language: 'plaintext', kind: 'binary' };
    }
    throw err;
  }
}

interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error' | 'success' | 'warning';
  at?: number;
}

function outlineIconForKind(kind: number): string {
  switch (kind) {
    case 5:
      return 'symbol-class';
    case 6:
      return 'symbol-method';
    case 7:
      return 'symbol-property';
    case 8:
      return 'symbol-field';
    case 9:
      return 'symbol-constructor';
    case 10:
      return 'symbol-enum';
    case 11:
      return 'symbol-interface';
    case 12:
      return 'symbol-function';
    case 13:
      return 'symbol-variable';
    case 14:
      return 'symbol-constant';
    case 22:
      return 'symbol-enum-member';
    case 23:
      return 'symbol-struct';
    default:
      return 'symbol-misc';
  }
}

export function App() {
  const initialSession = useMemo(() => loadIdeSession(), []);
  const [state, dispatch] = useReducer(reducer, initialState);
  const [cursor, setCursor] = useState({ line: 1, column: 1, selected: 0 });
  const [palette, setPalette] = useState<'commands' | 'files' | null>(null);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [notificationHistory, setNotificationHistory] = useState<Toast[]>([]);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [outline, setOutline] = useState<Array<{ name: string; kind: number; line: number; depth: number }>>([]);
  const [booted, setBooted] = useState(false);
  /**
   * True while a workspace switch is applying. The session-persist effect must
   * stay quiet during that window: it would otherwise save the reset state
   * (empty tabs, default sidebar) under the *new* slug and clobber the very
   * per-project session the switch is about to restore.
   */
  const switchingWorkspaceRef = useRef(false);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [bridgeOffline, setBridgeOffline] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<'dark' | 'light'>(() => initialSession?.theme ?? 'dark');
  const [settings, setSettings] = useState<IdeSettings>(() => loadIdeSettings());
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitStatusResponse | null>(null);
  const [gitBusy, setGitBusy] = useState(false);
  const [languageOverrides, setLanguageOverrides] = useState<Record<string, string>>({});
  const [recentFiles, setRecentFiles] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem('spid3r.ide.recentFiles.v1');
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, 15) : [];
    } catch {
      return [];
    }
  });
  const [inputModal, setInputModal] = useState<{
    title: string;
    subtitle: string;
    placeholder: string;
    initialValue: string;
    confirmLabel: string;
    onConfirm: (value: string) => void | Promise<void>;
  } | null>(null);
  const [panelHeightSaved, setPanelHeightSaved] = useState<number>(() => initialSession?.panelHeight ?? 232);

  const searchParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const wizardParam = searchParams?.get('wizard');
  const forceWizard = wizardParam === '1' || (Boolean(searchParams?.has('wizard')) && wizardParam !== '0');
  const forceSplash = Boolean(searchParams?.has('splash'));
  const isAutomated =
    typeof navigator !== 'undefined' && Boolean(navigator.webdriver) && !forceSplash && !forceWizard;
  const [showSplash, setShowSplash] = useState(() => !isAutomated && !forceWizard);
  const [wizardOpen, setWizardOpen] = useState(() => !isAutomated && forceWizard);
  const [ecoProjects, setEcoProjects] = useState<EcosystemProjectMeta[]>([]);
  const [ecoRecentFolders, setEcoRecentFolders] = useState<RecentFolder[]>([]);
  const [ecoBusy, setEcoBusy] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [projectPickerTab, setProjectPickerTab] = useState<OpenProjectTab>('workspace');
  const [searchQuery, setSearchQuery] = useState('');
  const [contentMatches, setContentMatches] = useState<SearchMatch[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchCase, setSearchCase] = useState(false);
  const [searchWord, setSearchWord] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchInclude, setSearchInclude] = useState('');
  const [searchExclude, setSearchExclude] = useState('');
  const [searchFiltersOpen, setSearchFiltersOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceQuery, setReplaceQuery] = useState('');
  const [replaceBusy, setReplaceBusy] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [workspaceFiles, setWorkspaceFiles] = useState<Array<{ path: string; name: string }>>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const closedHistoryRef = useRef<string[]>([]);
  const [closedCount, setClosedCount] = useState(0);
  const [magicFixReview, setMagicFixReview] = useState<{ path: string; uri: string; fnName: string; summary: string } | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<Omit<ConfirmDialogProps, 'onClose'> | null>(null);
  const [breakpoints, setBreakpoints] = useState<Record<string, number[]>>(() => {
    try {
      const raw = localStorage.getItem('spid3r:breakpoints');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed as Record<string, number[]>;
      }
    } catch {
      /* ignore corrupt storage */
    }
    return {};
  });
  const [launchConfig, setLaunchConfig] = useState<LaunchConfig>(() => {
    try {
      const raw = localStorage.getItem('spid3r:launchConfig');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            args: typeof parsed.args === 'string' ? parsed.args : '',
            stopOnEntry: typeof parsed.stopOnEntry === 'boolean' ? parsed.stopOnEntry : true,
            envText: typeof parsed.envText === 'string' ? parsed.envText : '',
          };
        }
      }
    } catch {
      /* ignore corrupt storage */
    }
    return { args: '', stopOnEntry: true, envText: '' };
  });
  const [debugState, setDebugState] = useState<DebugSessionUiState>({
    status: 'idle',
    activeFrameId: null,
    location: null,
    frames: [],
    variables: [],
    watchLog: [],
  });
  const [testState, setTestState] = useState<TestRunState>({
    running: false,
    summary: '',
    cases: [],
  });
  const breakpointsRef = useRef(breakpoints);
  breakpointsRef.current = breakpoints;
  const launchConfigRef = useRef(launchConfig);
  launchConfigRef.current = launchConfig;
  const debugStateRef = useRef(debugState);
  debugStateRef.current = debugState;
  const dapRef = useRef<DapClient | null>(null);
  const debugThreadRef = useRef<number>(1);
  const problemIndexRef = useRef<number>(-1);
  const [manageOpen, setManageOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const manageRef = useRef<HTMLDivElement>(null);

  /** First-run model manager (Phase 8). */
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupTarget, setSetupTarget] = useState<string | null>(null);
  const [providersOpen, setProvidersOpen] = useState(false);
  const [storageHubOpen, setStorageHubOpen] = useState(false);
  const [storageHubTab, setStorageHubTab] = useState<StorageHubTab>('storage');
  const [toolchainOpen, setToolchainOpen] = useState(false);
  const [toolchainBannerDismissed, setToolchainBannerDismissed] = useState(false);
  const [diffRequest, setDiffRequest] = useState<DiffModalRequest | null>(null);

  const closeAllModals = useCallback(() => {
    setPalette(null);
    setSetupOpen(false);
    setProvidersOpen(false);
    setStorageHubOpen(false);
    setToolchainOpen(false);
    setShortcutsOpen(false);
    setSettingsOpen(false);
    setInputModal(null);
    setWizardOpen(false);
    setAboutOpen(false);
    setNotificationsOpen(false);
    setManageOpen(false);
    setDiffRequest(null);
    setConfirmDialog(null);
  }, []);

  const openPalette = useCallback(
    (mode: 'commands' | 'files', initialQuery = '') => {
      closeAllModals();
      setPaletteQuery(initialQuery);
      setPalette(mode);
    },
    [closeAllModals]
  );

  const openSetup = useCallback(
    (modelId?: string) => {
      closeAllModals();
      setSetupTarget(modelId ?? null);
      setSetupOpen(true);
    },
    [closeAllModals]
  );

  const openProviders = useCallback(() => {
    closeAllModals();
    setProvidersOpen(true);
  }, [closeAllModals]);

  const openStorageHub = useCallback(
    (initialTab: StorageHubTab = 'storage') => {
      closeAllModals();
      setStorageHubTab(initialTab);
      setStorageHubOpen(true);
    },
    [closeAllModals]
  );

  const openToolchain = useCallback(() => {
    closeAllModals();
    setToolchainOpen(true);
  }, [closeAllModals]);

  const openWizard = useCallback(() => {
    closeAllModals();
    setWizardOpen(true);
  }, [closeAllModals]);

  const openShortcuts = useCallback(() => {
    closeAllModals();
    setShortcutsOpen(true);
  }, [closeAllModals]);

  const openSettings = useCallback(() => {
    closeAllModals();
    setSettingsOpen(true);
  }, [closeAllModals]);

  const openAbout = useCallback(() => {
    closeAllModals();
    setAboutOpen(true);
  }, [closeAllModals]);

  const [sidebarWidth, setSidebarWidth] = useState(() => initialSession?.sidebarWidth ?? 256);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440
  );
  const [isNarrow, setIsNarrow] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 860px)').matches : false
  );
  const sidebarDragRef = useRef(false);
  const chatDragRef = useRef(false);

  const lspRef = useRef<LspClient | null>(null);
  const aiRef = useRef<AiClient | null>(null);
  /**
   * Every AI change that landed in a buffer, so Undo/Redo/Revert can act on
   * "what the assistant did" rather than "the last keystroke". See
   * lib/change-journal.ts for why Monaco's own stack is not enough.
   */
  const journalRef = useRef(new ChangeJournal({ scope: 'boot' }));

  /**
   * The journal is scoped to the active conversation and persisted, so Undo
   * after a reload still knows what the assistant did — and Undo in one thread
   * can never touch a change another thread made. The pane announces switches
   * with a window event; the workspace root scopes the storage key.
   */
  useEffect(() => {
    const onScope = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (typeof id === 'string' && id) journalRef.current.setScope(id);
    };
    window.addEventListener('spid3r:chat-scope', onScope);
    const onUnload = () => journalRef.current.flush();
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('spid3r:chat-scope', onScope);
      window.removeEventListener('beforeunload', onUnload);
      journalRef.current.flush();
    };
  }, []);
  // Mirror of aiRef for rendering — a ref alone would not trigger a re-render
  // once the client connects, and the AI panel needs the client at render time.
  const [aiClient, setAiClient] = useState<AiClient | null>(null);
  const execRef = useRef<{ kill: () => void } | null>(null);
  // Identifies the current run so a killed process's late exit event cannot
  // clear the state of the run that replaced it.
  const runIdRef = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const toast = useCallback((message: string, kind: Toast['kind'] = 'info') => {
    const id = Date.now() + Math.random();
    const item: Toast = { id, message, kind, at: Date.now() };
    setToasts((t) => [...t, item]);
    setNotificationHistory((prev) => [item, ...prev].slice(0, 30));
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4600);
  }, []);

  const setAndApplyTheme = useCallback((next: 'dark' | 'light') => {
    setThemeMode(next);
    applyTheme(next);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', themeMode);
  }, [themeMode]);

  useEffect(() => {
    saveIdeSettings(settings);
    setMagicFixEnabled(settings.magicFixEnabled);
    setCodeSuggestionEnabled(settings.codeSuggestionEnabled);
    if (!settings.magicFixEnabled) setMagicFixReview(null);
  }, [settings]);

  useEffect(() => {
    const onExternalToast = (e: Event) => {
      const detail = (e as CustomEvent<{ message?: string; kind?: Toast['kind'] }>).detail;
      if (detail?.message) toast(detail.message, detail.kind ?? 'info');
    };
    const onPanelHeight = (e: Event) => {
      const h = Number((e as CustomEvent<{ height?: number }>).detail?.height);
      if (Number.isFinite(h) && h > 0) setPanelHeightSaved(h);
    };
    const onOpenDiff = (e: Event) => {
      const detail = (e as CustomEvent<DiffModalRequest>).detail;
      if (detail && typeof detail.original === 'string' && typeof detail.modified === 'string') {
        closeAllModals();
        setDiffRequest(detail);
      }
    };
    window.addEventListener('spid3r:toast', onExternalToast as EventListener);
    window.addEventListener('spid3r:panelheight-changed', onPanelHeight as EventListener);
    window.addEventListener('spid3r:open-diff', onOpenDiff as EventListener);
    return () => {
      window.removeEventListener('spid3r:toast', onExternalToast as EventListener);
      window.removeEventListener('spid3r:panelheight-changed', onPanelHeight as EventListener);
      window.removeEventListener('spid3r:open-diff', onOpenDiff as EventListener);
    };
  }, [toast, closeAllModals]);

  useEffect(() => {
    try {
      localStorage.setItem('spid3r:breakpoints', JSON.stringify(breakpoints));
    } catch {
      /* ignore quota errors */
    }
  }, [breakpoints]);

  useEffect(() => {
    try {
      localStorage.setItem('spid3r:launchConfig', JSON.stringify(launchConfig));
    } catch {
      /* ignore quota errors */
    }
  }, [launchConfig]);

  useEffect(() => {
    return () => {
      dapRef.current?.dispose();
      dapRef.current = null;
    };
  }, []);

  const pushOutput = useCallback(
    (lines: Array<{ kind: any; text: string; channel?: 'run' | 'lsp' | 'system' | 'debug' }>) =>
      dispatch({ type: 'appendOutput', lines }),
    []
  );

  /** Forwards edited text to the language server (debounced inside the client). */
  const handleContentChange = useCallback((path: string, value: string) => {
    if (isSpid3rSource(path)) {
      lspRef.current?.changeDocument(pathToUri(path), value);
    }
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 860px)');
    if (mq.matches) dispatch({ type: 'setSidebarVisible', visible: false });
    const onChange = (e: MediaQueryListEvent) => {
      setIsNarrow(e.matches);
      if (e.matches) dispatch({ type: 'setSidebarVisible', visible: false });
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (chatDragRef.current) {
        // Right sidebar: the resizer is its left edge, so width follows the
        // cursor mirrored around the window edge.
        const max = Math.max(280, Math.min(760, Math.floor(window.innerWidth * 0.48), window.innerWidth - 320));
        dispatch({ type: 'setAiChatWidth', width: Math.max(280, Math.min(max, window.innerWidth - e.clientX)) });
        return;
      }
      if (!sidebarDragRef.current) return;
      const activityW = window.innerWidth <= 600 ? 40 : 48;
      const max = Math.max(180, Math.min(480, window.innerWidth - 220));
      setSidebarWidth(Math.max(160, Math.min(max, e.clientX - activityW)));
    };
    const onUp = () => {
      sidebarDragRef.current = false;
      chatDragRef.current = false;
      document.body.style.cursor = '';
    };
    const onResize = () => {
      setViewportWidth(window.innerWidth);
      const max = Math.max(180, Math.min(480, window.innerWidth - 220));
      setSidebarWidth((w) => Math.max(160, Math.min(max, w)));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  // ------------------------------------------------------------ boot

  useEffect(() => {
    let cancelled = false;

    (async () => {
      await setupMonaco();
      if (cancelled) return;
      applyTheme(initialSession?.theme ?? 'dark');

      // Ghost-text provider (Phase 5). Registered once, after the language is
      // set up; the getter resolves the live AI client per request.
      registerSpid3rInlineCompletion(monaco, 'spid3r', () => aiRef.current);

      const savedSession = loadIdeSession();
      if (savedSession) {
        if (savedSession.sidebarView) dispatch({ type: 'setSidebarView', view: savedSession.sidebarView });
        if (typeof savedSession.sidebarVisible === 'boolean' && !isNarrow) {
          dispatch({ type: 'setSidebarVisible', visible: savedSession.sidebarVisible });
        }
        if (savedSession.panelTab) dispatch({ type: 'setPanelTab', tab: savedSession.panelTab });
        if (typeof savedSession.panelVisible === 'boolean') {
          dispatch({ type: 'setPanelVisible', visible: savedSession.panelVisible });
        }
        if (typeof savedSession.aiChatVisible === 'boolean') {
          dispatch({ type: 'setAiChatVisible', visible: savedSession.aiChatVisible });
        }
        if (typeof savedSession.aiChatWidth === 'number') {
          dispatch({ type: 'setAiChatWidth', width: savedSession.aiChatWidth });
        }
        if (savedSession.engine) dispatch({ type: 'setEngine', engine: savedSession.engine });
        if (savedSession.jit) dispatch({ type: 'setJit', jit: savedSession.jit });
      }

      try {
        const info = await api.info();
        setBridgeOffline(null);
        dispatch({
          type: 'setInfo',
          version: info.spid3r.version,
          available: info.spid3r.available,
          rootPath: info.workspace,
        });
        if (!info.spid3r.available) {
          toast('spid3r executable not found — install or link the toolchain inside IDE.', 'warning');
        }
        const eco = await api.ecosystemStatus().catch(() => null);
        let effectiveSlug = eco?.active?.slug ?? savedSession?.slug;
        if (eco && !cancelled) {
          setEcoProjects(eco.projects);
          setEcoRecentFolders(eco.recentFolders ?? []);
          let activeEco = eco.active;
          let switchedWorkspace: string | null = null;
          if (
            activeEco.slug === 'default' &&
            savedSession?.slug &&
            savedSession.slug !== 'default' &&
            !forceWizard &&
            eco.projects.some((p) => p.slug === savedSession.slug)
          ) {
            try {
              const switched = await api.ecosystemSelect({ slug: savedSession.slug });
              activeEco = switched.project;
              switchedWorkspace = switched.workspace;
            } catch {
              /* fall back to bridge default */
            }
          }
          effectiveSlug = activeEco.slug;
          dispatch({
            type: 'setEcosystem',
            patch: {
              mode: activeEco.mode,
              projectName: activeEco.name,
              slug: activeEco.slug,
              isExternal: Boolean(activeEco.isExternal),
              webServerUrl: eco.servers.web.url || null,
              mobilePreviewUrl: eco.servers.mobilePreview.url || null,
              previewUrl: eco.servers.web.url
                ? '/eco-preview/web/'
                : eco.servers.mobilePreview.url
                  ? '/eco-preview/mobile-preview/'
                  : null,
            },
          });
          // The bridge can come up on the default workspace (e.g. after a
          // restart) while the saved session belongs to another project. We
          // just switched it back — every workspace-scoped surface (tree, root
          // path, file index, git status, terminal, AI scope) must follow now
          // instead of waiting for a manual reload.
          if (switchedWorkspace && switchedWorkspace !== info.workspace) {
            dispatch({
              type: 'setInfo',
              version: info.spid3r.version,
              available: info.spid3r.available,
              rootPath: switchedWorkspace,
            });
            // Drop anything the first render listed from the old workspace
            // before the switch; the tree and file index reload for the new one.
            dispatch({ type: 'setTree', tree: [], rootPath: switchedWorkspace });
            window.dispatchEvent(
              new CustomEvent('spid3r:workspace-switched', {
                detail: { rootPath: switchedWorkspace, slug: activeEco.slug },
              })
            );
          }
        }

        if (
          !cancelled &&
          savedSession &&
          (!savedSession.slug || savedSession.slug === (effectiveSlug ?? savedSession.slug)) &&
          Array.isArray(savedSession.tabs) &&
          savedSession.tabs.length > 0
        ) {
          const openedPaths: string[] = [];
          for (const rel of savedSession.tabs) {
            if (isPreviewTab(rel)) continue;
            try {
              const tab = await loadTabFromPath(rel);
              openedPaths.push(rel);
              dispatch({ type: 'openTab', tab });
            } catch {
              /* skip deleted file from prior session */
            }
          }
          if (openedPaths.length > 0) {
            const nextActive =
              savedSession.activePath && openedPaths.includes(savedSession.activePath)
                ? savedSession.activePath
                : openedPaths[0];
            dispatch({ type: 'activateTab', path: nextActive });
            if (
              savedSession.splitPath &&
              openedPaths.includes(savedSession.splitPath) &&
              savedSession.splitPath !== nextActive
            ) {
              dispatch({ type: 'setSplitPath', path: savedSession.splitPath });
            }
          }
        }
      } catch (err) {
        const msg = (err as Error).message;
        setBridgeOffline(msg);
        toast(`Bridge unreachable: ${msg}`, 'error');
      }

      if (cancelled) return;
      const lsp = new LspClient({
        getRootPath: () => stateRef.current.rootPath,
        onStatusChange: (status) => {
          dispatch({ type: 'setLspStatus', status });
          // A restarted or reconnected server has no documents, so every provider
          // would return nothing until the buffers are announced again.
          if (status === 'ready') {
            setTimeout(() => {
              const docs = stateRef.current.tabs
                .filter((t) => isSpid3rSource(t.path))
                .map((t) => ({ uri: pathToUri(t.path), text: t.content }));
              if (docs.length) lspRef.current?.reopenDocuments(docs);
            }, 150);
          }
        },
        onLog: (msg) => msg && pushOutput([{ kind: 'info', text: `[lsp] ${msg}`, channel: 'lsp' }]),
        // Never let a navigation miss look like a missing feature.
        onNotice: (message) => toast(message, 'info'),
        onDiagnostics: (uri, markers) => {
          const path = uriToPath(uri, stateRef.current.rootPath);
          const canonicalUri = pathToUri(path);
          const diagnostics: Diagnostic[] = markers.map((m) => ({
            severity:
              m.severity === monaco.MarkerSeverity.Error
                ? 'error'
                : m.severity === monaco.MarkerSeverity.Warning
                  ? 'warning'
                  : 'info',
            code: String(m.code || ''),
            phase: 'semantic',
            lint: null,
            message: m.message,
            file: path,
            line: m.startLineNumber,
            col: m.startColumn,
            len: m.endColumn - m.startColumn,
            help: null,
            source: 'lsp' as const,
          }));

          dispatch({ type: 'setDiagnostics', path, diagnostics, source: 'lsp' });

          const model = monaco.editor
            .getModels()
            .find((mm) => mm.uri.toString() === uri || mm.uri.toString() === canonicalUri);
          if (model) monaco.editor.setModelMarkers(model, 'spid3r-lsp', markers);
        },
      });

      lsp.connect(wsUrl('/lsp'));
      lspRef.current = lsp;
      if (cancelled) return;
      const ai = new AiClient();
      ai.onStatus((status) => {
        if (!cancelled) dispatch(statusToAction(status));
      });
      ai.connect();
      aiRef.current = ai;
      setAiClient(ai);
      // Reflect the AI runtime's phase in the status bar (plan §11) — and
      // keep probing until it answers. A bridge that is not up YET (user is
      // about to run start.bat) must not leave a dead "Retry" screen: the
      // probe self-heals the moment the bridge appears, so the chip flips to
      // ready without any user action. Cheap: one short REST/WS round trip
      // every few seconds while offline.
      const probeStatus = async (): Promise<{ status: any; models: any[]; recommendation?: any } | null> => {
        try {
          return await AiClient.fetchStatus({ retries: 0 });
        } catch {
          return null;
        }
      };
      (async () => {
        let attempts = 0;
        let appliedHwDefault = false;
        for (;;) {
          const result = await probeStatus();
          if (cancelled) return;
          if (result) {
            const { status, models, recommendation } = result;
            dispatch(statusToAction(status));
            if (recommendation) {
              dispatch({ type: 'setAiRecommendation', recommendation });
            }
            if (!appliedHwDefault) {
              appliedHwDefault = true;
              const activeIsRemote = Boolean(status.model?.id?.startsWith('custom:') || status.preferredChatModelId?.startsWith('custom:'));
              if (recommendation && recommendation.effectiveLocalAiEnabled === false && !activeIsRemote) {
                dispatch({ type: 'setAiEnabled', enabled: false, autoDisabled: true });
              }
            }
            // Belt and braces: the socket's own reconnect + status push is the
            // fast path, but a slow REST poll keeps the chip honest even if a
            // reconnect frame is ever lost. 15 s costs one ~3 ms request.
            await new Promise((r) => setTimeout(r, 15000));
            continue;
          }
          attempts++;
          dispatch({
            type: 'setAiStatus',
            phase: 'error',
            modelId: null,
            lastError:
              attempts === 1
                ? 'the bridge is not running — start ANSNEW IDE (start.bat); this panel reconnects by itself'
                : `reconnecting… (${attempts} probes)`,
          });
          await new Promise((r) => setTimeout(r, 4000));
        }
      })();
      if (!cancelled) setBooted(true);
    })();

    return () => {
      cancelled = true;
      lspRef.current?.dispose();
      aiRef.current?.close();
    };
  }, [pushOutput, toast]);

  // ------------------------------------------------------------ files

  // Stopping the server on toggle-off is the §8 one-click "disable AI": the
  // IDE keeps working; the next request lazily restarts the server. The ghost
  // text provider listens to the same switch.
  useEffect(() => {
    setInlineCompletionEnabled(state.ai.enabled && settings.codeSuggestionEnabled, true);
    if (!state.ai.enabled) aiRef.current?.stop();
  }, [state.ai.enabled, settings.codeSuggestionEnabled]);

  useEffect(() => {
    const onToolchainChanged = async () => {
      try {
        const info = await api.info();
        dispatch({
          type: 'setInfo',
          version: info.spid3r.version,
          available: info.spid3r.available,
          rootPath: info.workspace,
        });
        if (info.spid3r.available) {
          setToolchainBannerDismissed(false);
          const docs = stateRef.current.tabs
            .filter((t) => isSpid3rSource(t.path))
            .map((t) => ({ uri: pathToUri(t.path), text: t.content }));
          lspRef.current?.restart(wsUrl('/lsp'));
          setTimeout(() => lspRef.current?.reopenDocuments(docs), 700);
        }
      } catch {
        /* ignore transient bridge errors */
      }
    };
    window.addEventListener('spid3r:toolchain-changed', onToolchainChanged);
    return () => window.removeEventListener('spid3r:toolchain-changed', onToolchainChanged);
  }, []);

  // Persist workspace session & layout (F16)
  useEffect(() => {
    if (!booted || switchingWorkspaceRef.current) return;
    const persistedTabs = state.tabs.filter((t) => !isPreviewTab(t)).map((t) => t.path);
    saveIdeSession({
      slug: state.ecosystem.slug,
      tabs: persistedTabs,
      activePath: isPreviewTab(state.activePath) ? (persistedTabs[0] ?? null) : state.activePath,
      splitPath: isPreviewTab(state.splitPath) ? null : state.splitPath,
      sidebarView: state.sidebarView,
      sidebarVisible: state.sidebarVisible,
      panelTab: state.panelTab,
      panelVisible: state.panelVisible,
      aiChatVisible: state.aiChatVisible,
      aiChatWidth: state.aiChatWidth,
      theme: themeMode,
      sidebarWidth,
      panelHeight: panelHeightSaved,
      engine: state.engine,
      jit: state.jit,
    });
  }, [
    booted,
    sessionEpoch,
    state.ecosystem.slug,
    state.tabs,
    state.activePath,
    state.splitPath,
    state.sidebarView,
    state.sidebarVisible,
    state.panelTab,
    state.panelVisible,
    state.aiChatVisible,
    state.aiChatWidth,
    state.engine,
    state.jit,
    themeMode,
    sidebarWidth,
    panelHeightSaved,
  ]);

  // Recursive workspace file index for Ctrl+P Quick Open & Search filename matching.
  // Responses can resolve out of order around a workspace switch (an in-flight
  // listing from the old workspace landing after the new one), so only the
  // newest request may commit its result.
  const fileIndexSeqRef = useRef(0);
  const refreshFileIndex = useCallback(async () => {
    const seq = ++fileIndexSeqRef.current;
    try {
      const res = await api.listFiles();
      if (seq === fileIndexSeqRef.current) setWorkspaceFiles(res.files || []);
    } catch {
      /* ignore transient offline */
    }
  }, []);

  const gitStatusSeqRef = useRef(0);
  const refreshGitStatus = useCallback(async () => {
    const seq = ++gitStatusSeqRef.current;
    setGitBusy(true);
    try {
      const res = await api.gitStatus();
      if (seq === gitStatusSeqRef.current) setGitStatus(res);
    } catch {
      /* ignore transient offline */
    } finally {
      if (seq === gitStatusSeqRef.current) setGitBusy(false);
    }
  }, []);

  useEffect(() => {
    void refreshFileIndex();
    void refreshGitStatus();
    const onFsChanged = () => {
      void refreshFileIndex();
      void refreshGitStatus();
    };
    window.addEventListener('spid3r:fs-changed', onFsChanged);
    window.addEventListener('spid3r:workspace-switched', onFsChanged);
    return () => {
      window.removeEventListener('spid3r:fs-changed', onFsChanged);
      window.removeEventListener('spid3r:workspace-switched', onFsChanged);
    };
  }, [refreshFileIndex, refreshGitStatus]);

  const gitStatusMap = useMemo(() => {
    const map: Record<string, string> = {};
    if (!gitStatus?.isRepo) return map;
    for (const f of gitStatus.untracked) map[f.path] = 'U';
    for (const f of gitStatus.staged) map[f.path] = f.code;
    for (const f of gitStatus.unstaged) map[f.path] = f.code;
    return map;
  }, [gitStatus]);

  const recordRecentFile = useCallback((relPath: string) => {
    if (!relPath || isPreviewTab(relPath)) return;
    setRecentFiles((prev) => {
      const next = [relPath, ...prev.filter((p) => p !== relPath)].slice(0, 15);
      try {
        window.localStorage.setItem('spid3r.ide.recentFiles.v1', JSON.stringify(next));
      } catch {
        /* ignore storage quota */
      }
      return next;
    });
  }, []);

  // Live filesystem watcher (F17)
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let timer: number | null = null;
    let reconnectTimer: number | null = null;
    const connect = () => {
      if (closed) return;
      try {
        ws = new WebSocket(wsUrl('/fs'));
        ws.onmessage = () => {
          if (timer) window.clearTimeout(timer);
          timer = window.setTimeout(() => {
            window.dispatchEvent(new Event('spid3r:fs-changed'));
          }, 250);
        };
        ws.onclose = () => {
          if (!closed) reconnectTimer = window.setTimeout(connect, 3000);
        };
        ws.onerror = () => ws?.close();
      } catch {
        /* ignore offline ws */
      }
    };
    connect();
    return () => {
      closed = true;
      if (timer) window.clearTimeout(timer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, []);

  const openFile = useCallback(
    async (path: string, name: string): Promise<boolean> => {
      const existing = stateRef.current.tabs.find((t) => t.path === path);
      if (existing) {
        dispatch({ type: 'activateTab', path });
        recordRecentFile(path);
        if (window.matchMedia('(max-width: 860px)').matches) {
          dispatch({ type: 'setSidebarVisible', visible: false });
        }
        return true;
      }
      try {
        const tab = await loadTabFromPath(path);
        dispatch({ type: 'openTab', tab });
        recordRecentFile(path);
        if (isSpid3rSource(path)) {
          lspRef.current?.openDocument(pathToUri(path), tab.content);
        }
        if (window.matchMedia('(max-width: 860px)').matches) {
          dispatch({ type: 'setSidebarVisible', visible: false });
        }
        return true;
      } catch (err) {
        toast(`Could not open ${name}: ${(err as Error).message}`, 'error');
        return false;
      }
    },
    [recordRecentFile, toast]
  );

  // Enable cross-file Go to Definition & Peek/Open links inside Monaco.
  useEffect(() => {
    const openerKey = '__spid3rEditorOpenerRegistered';
    if ((window as any)[openerKey]) return;
    (window as any)[openerKey] = true;
    const disposable = monaco.editor.registerEditorOpener({
      openCodeEditor: async (_source, resource, selectionOrPosition) => {
        const relPath = uriToPath(resource.toString(), stateRef.current.rootPath);
        if (!relPath) return false;
        const name = relPath.split('/').pop() || relPath;
        await openFile(relPath, name);
        if (selectionOrPosition) {
          const line =
            'startLineNumber' in selectionOrPosition
              ? selectionOrPosition.startLineNumber
              : selectionOrPosition.lineNumber;
          const column =
            'startColumn' in selectionOrPosition
              ? selectionOrPosition.startColumn
              : selectionOrPosition.column;
          requestAnimationFrame(() =>
            window.dispatchEvent(
              new CustomEvent('spid3r:reveal', { detail: { path: relPath, line, column } })
            )
          );
        }
        return true;
      },
    });
    return () => {
      disposable.dispose();
      (window as any)[openerKey] = false;
    };
  }, [openFile]);

  /**
   * Creates a file from an approved AI proposal (chat "Create <name>").
   *
   * The write happens here, after approval, never inside the model or the
   * bridge: the model has no filesystem access at all. An existing path is
   * refused rather than overwritten — silently replacing a file the user
   * already had is the one outcome a "create" action must never produce.
   */
  const createFileFromAi = useCallback(
    async (path: string, content: string): Promise<boolean> => {
      const target = normalizeWorkspacePath(path);
      try {
        const exists = await api.readFile(target).then(() => true).catch(() => false);
        if (exists) {
          toast(`${target} already exists — open it and use "Apply as diff" instead.`, 'error');
          return false;
        }
        await api.writeFile(target, content);
        await openFile(target, target.split('/').pop() ?? target);
        window.dispatchEvent(new Event('spid3r:fs-changed'));
        toast(`Created ${target}`, 'success');
        return true;
      } catch (err) {
        toast(`Could not create ${target}: ${(err as Error).message}`, 'error');
        return false;
      }
    },
    [openFile, toast]
  );

  const closeTabsSafe = useCallback(
    (paths: string[]) => {
      if (!paths.length) return;
      const wanted = new Set(paths);
      const targets = stateRef.current.tabs.filter((t) => wanted.has(t.path));
      if (targets.length === 0) return;

      const performClose = (closingList: typeof targets) => {
        for (const t of closingList) {
          if (!isPreviewTab(t)) {
            closedHistoryRef.current = [...closedHistoryRef.current.filter((p) => p !== t.path), t.path].slice(-30);
          }
          if (isSpid3rSource(t.path)) lspRef.current?.closeDocument(pathToUri(t.path));
        }
        setClosedCount(closedHistoryRef.current.length);
        dispatch({ type: 'closeTabs', paths: closingList.map((t) => t.path) });
      };

      const dirtyTabs = targets.filter((t) => isDirty(t));
      if (dirtyTabs.length === 0) {
        performClose(targets);
        return;
      }

      setConfirmDialog({
        title:
          dirtyTabs.length === 1
            ? `Save changes to "${dirtyTabs[0].name}"?`
            : `Save changes to ${dirtyTabs.length} unsaved files?`,
        message: 'Your changes will be lost if you do not save them before closing.',
        items: dirtyTabs.length > 1 ? dirtyTabs.map((t) => t.path) : undefined,
        actions: [
          {
            label: dirtyTabs.length === 1 ? 'Save & Close' : 'Save All & Close',
            variant: 'primary',
            onClick: async () => {
              setConfirmDialog(null);
              try {
                for (const t of dirtyTabs) {
                  await api.writeFile(t.path, t.content);
                  dispatch({ type: 'markSaved', path: t.path, content: t.content });
                }
                performClose(targets);
              } catch (err) {
                toast(`Save failed: ${(err as Error).message}`, 'error');
              }
            },
          },
          {
            label: "Don't Save",
            variant: 'danger',
            onClick: () => {
              setConfirmDialog(null);
              performClose(targets);
            },
          },
          {
            label: 'Cancel',
            variant: 'secondary',
            onClick: () => setConfirmDialog(null),
          },
        ],
      });
    },
    [toast]
  );

  const closeTabSafe = useCallback((path: string) => closeTabsSafe([path]), [closeTabsSafe]);

  const closeOthers = useCallback(
    (keepPath: string) => {
      const paths = stateRef.current.tabs.filter((t) => t.path !== keepPath && !t.pinned).map((t) => t.path);
      closeTabsSafe(paths);
    },
    [closeTabsSafe]
  );

  const closeLeft = useCallback(
    (anchorPath: string) => {
      const idx = stateRef.current.tabs.findIndex((t) => t.path === anchorPath);
      if (idx <= 0) return;
      const paths = stateRef.current.tabs.slice(0, idx).filter((t) => !t.pinned).map((t) => t.path);
      closeTabsSafe(paths);
    },
    [closeTabsSafe]
  );

  const closeRight = useCallback(
    (anchorPath: string) => {
      const idx = stateRef.current.tabs.findIndex((t) => t.path === anchorPath);
      if (idx === -1) return;
      const paths = stateRef.current.tabs.slice(idx + 1).filter((t) => !t.pinned).map((t) => t.path);
      closeTabsSafe(paths);
    },
    [closeTabsSafe]
  );

  const closeSaved = useCallback(() => {
    const paths = stateRef.current.tabs.filter((t) => !t.pinned && !isDirty(t)).map((t) => t.path);
    closeTabsSafe(paths);
  }, [closeTabsSafe]);

  const closeAllTabs = useCallback(() => {
    const paths = stateRef.current.tabs.map((t) => t.path);
    closeTabsSafe(paths);
  }, [closeTabsSafe]);

  const reopenClosedTab = useCallback(async () => {
    while (closedHistoryRef.current.length > 0) {
      const nextPath = closedHistoryRef.current.pop()!;
      setClosedCount(closedHistoryRef.current.length);
      const alreadyOpen = stateRef.current.tabs.some((t) => t.path === nextPath);
      if (alreadyOpen) {
        dispatch({ type: 'activateTab', path: nextPath });
        return;
      }
      const name = nextPath.split('/').pop() || nextPath;
      if (await openFile(nextPath, name)) return;
    }
    toast('No recently closed editors to reopen', 'info');
  }, [openFile, toast]);

  const handleTabRenamed = useCallback((from: string, to: string, content: string) => {
    window.dispatchEvent(new CustomEvent('spid3r:tab-renamed', { detail: { from, to } }));
    if (isSpid3rSource(from)) lspRef.current?.closeDocument(pathToUri(from));
    if (isSpid3rSource(to)) lspRef.current?.openDocument(pathToUri(to), content);
  }, []);

  const formatActiveRef = useRef<(targetPath?: string) => Promise<void>>(async () => {});

  const saveActive = useCallback(async (targetPath?: string) => {
    const path = targetPath ?? stateRef.current.activePath;
    const tab = stateRef.current.tabs.find((t) => t.path === path);
    if (!tab || isPreviewTab(tab) || isViewerTab(tab)) return;
    let contentToWrite = tab.content;
    if (settingsRef.current.formatOnSave && isSpid3rSource(tab.path)) {
      try {
        await formatActiveRef.current(tab.path);
        const latestModel = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(tab.path));
        if (latestModel) contentToWrite = latestModel.getValue();
      } catch {
        /* do not block save if formatter fails */
      }
    }
    try {
      await api.writeFile(tab.path, contentToWrite);
      dispatch({ type: 'markSaved', path: tab.path, content: contentToWrite });
      dispatch({ type: 'setStatus', status: `Saved ${tab.name}` });
      recordRecentFile(tab.path);
      if (isSpid3rSource(tab.path)) void checkFile(tab.path);
      void refreshGitStatus();
    } catch (err) {
      toast(`Save failed: ${(err as Error).message}`, 'error');
    }
  }, [toast, recordRecentFile, refreshGitStatus]);

  const saveAll = useCallback(async () => {
    const dirtyTabs = stateRef.current.tabs.filter((t) => !isPreviewTab(t) && isDirty(t));
    if (dirtyTabs.length === 0) {
      toast('All open files are already saved', 'info');
      return;
    }
    let saved = 0;
    for (const t of dirtyTabs) {
      try {
        await api.writeFile(t.path, t.content);
        dispatch({ type: 'markSaved', path: t.path, content: t.content });
        saved += 1;
      } catch (err) {
        toast(`Save failed (${t.name}): ${(err as Error).message}`, 'error');
      }
    }
    if (saved > 0) {
      void refreshGitStatus();
      toast(`Saved ${saved} file${saved === 1 ? '' : 's'}`, 'success');
    }
  }, [refreshGitStatus, toast]);

  const openSaveAsModal = useCallback(() => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab || isPreviewTab(tab)) {
      toast('Open a file before saving as another name', 'warning');
      return;
    }
    if (isViewerTab(tab)) {
      toast('Media and binary previews cannot be saved as text files.', 'warning');
      return;
    }
    closeAllModals();
    setInputModal({
      title: 'Save As',
      subtitle: 'Enter a workspace-relative path to save a copy of this file.',
      placeholder: tab.path,
      initialValue: tab.path,
      confirmLabel: 'Save As',
      onConfirm: async (nextPathRaw) => {
        const nextPath = nextPathRaw.trim().replace(/^\/+/, '');
        if (!nextPath) return;
        setInputModal(null);
        try {
          await api.writeFile(nextPath, tab.content);
          window.dispatchEvent(new Event('spid3r:fs-changed'));
          const name = nextPath.split('/').pop() || nextPath;
          await openFile(nextPath, name);
          toast(`Saved as ${nextPath}`, 'success');
        } catch (err) {
          toast(`Save As failed: ${(err as Error).message}`, 'error');
        }
      },
    });
  }, [closeAllModals, openFile, toast]);

  const toggleActiveEol = useCallback(
    (nextEol: 'LF' | 'CRLF') => {
      const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
      if (!tab || isPreviewTab(tab) || isViewerTab(tab)) return;
      const updated = nextEol === 'CRLF' ? tab.content.replace(/\r?\n/g, '\r\n') : tab.content.replace(/\r\n/g, '\n');
      const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(tab.path));
      if (model && model.getValue() !== updated) {
        model.setValue(updated);
      } else {
        dispatch({ type: 'setTabContent', path: tab.path, content: updated });
      }
      toast(`End of line converted to ${nextEol}`, 'info');
    },
    [toast]
  );

  const handleGoToLine = useCallback((line: number, column = 1) => {
    const active = stateRef.current.activePath;
    if (!active || isPreviewTab(active)) return;
    const tab = stateRef.current.tabs.find((t) => t.path === active);
    if (isViewerTab(tab)) return;
    window.dispatchEvent(new CustomEvent('spid3r:reveal', { detail: { path: active, line, column } }));
  }, []);

  useEffect(() => {
    if (!booted || settings.autoSave !== 'afterDelay') return;
    const dirtyTabs = state.tabs.filter((t) => !isPreviewTab(t) && isDirty(t));
    if (dirtyTabs.length === 0) return;
    const timer = window.setTimeout(() => {
      for (const t of dirtyTabs) {
        void saveActive(t.path);
      }
    }, settings.autoSaveDelayMs);
    return () => window.clearTimeout(timer);
  }, [booted, state.tabs, settings.autoSave, settings.autoSaveDelayMs, saveActive]);

  /** Compiler diagnostics, kept separate from the live LSP ones. */
  const checkFile = useCallback(
    async (path: string) => {
      try {
        const res = await api.exec({ action: 'check', file: path });
        // Exit code 1 means "diagnostics were produced", not failure.
        // Keep the diagnostic's own `file` — `check` reports the path it was
        // given, but stamping it unconditionally would mislabel findings that
        // come from an imported module.
        const diagnostics = parseCheckJsonl(res.stdout).map((d) => ({
          ...d,
          file: d.file || path,
          source: 'check' as const,
        }));
        dispatch({ type: 'setDiagnostics', path, diagnostics, source: 'check' });
      } catch (err) {
        pushOutput([{ kind: 'error', text: `check failed: ${(err as Error).message}` }]);
      }
    },
    [pushOutput]
  );

  /**
   * Updates an existing workspace file from an approved AI card or agent turn.
   *
   * The rule that matters: the bytes written are derived from a baseline the
   * client just read, never from "whatever the model said". Previously a card
   * for a file that was not open in a tab wrote `content` — the model's
   * fragment — straight over the file, so approving "add a method" could leave
   * a file containing only that method. Now the baseline is read from disk and
   * the proposal's span is applied to it; a span that no longer matches the
   * baseline is refused instead of silently corrupting the file.
   */
  const updateFileFromAi = useCallback(
    async (path: string, content: string, proposal?: Proposal): Promise<boolean> => {
      const target = normalizeWorkspacePath(path);
      try {
        const existingTab = stateRef.current.tabs.find((t) => t.path === target);
        let baseline: string | null = existingTab ? existingTab.content : null;
        if (baseline === null) {
          baseline = await api
            .readFile(target)
            .then((r) => r.content)
            .catch(() => null);
        }
        if (baseline === null) {
          toast(`Could not read ${target} — nothing was written.`, 'error');
          return false;
        }

        let nextContent: string;
        if (proposal) {
          const located = relocateSpan(baseline, proposal.original, proposal.regionStart, proposal.regionEnd);
          if (!located) {
            toast(
              `${target} changed since this change was proposed — ask the AI again so the diff is recomputed.`,
              'error'
            );
            return false;
          }
          nextContent = baseline.slice(0, located.start) + proposal.proposed + baseline.slice(located.end);
        } else if (isDestructiveSnippetOverwrite(baseline, content)) {
          // AI returned a short snippet without a precomputed span: anchor it via the AST/patch engine
          // instead of replacing the entire file and destroying surrounding code.
          const patched = await api.aiPatch({ baseline, proposed: content }).catch(() => null);
          if (!patched?.ok || typeof patched.text !== 'string') {
            toast(
              `Blocked partial overwrite of ${target} (${patched?.error || 'could not locate target region'}). Ask the AI to target a specific function or block.`,
              'error'
            );
            return false;
          }
          nextContent = patched.text;
        } else {
          // Whole-file create or verified full-file replacement.
          nextContent = content;
        }

        if (existingTab) {
          const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(target));
          if (model) {
            const editor = monaco.editor.getEditors().find((e) => e.getModel() === model);
            const curVal = model.getValue();
            const diffSpan = minimalLineSpan(curVal, nextContent);
            if (diffSpan.changed) {
              const s = model.getPositionAt(diffSpan.start);
              const e = model.getPositionAt(diffSpan.end);
              const range = new monaco.Range(s.lineNumber, s.column, e.lineNumber, e.column);
              if (editor) {
                editor.executeEdits('spid3r-ai', [{ range, text: diffSpan.replacement, forceMoveMarkers: true }]);
              } else {
                model.pushEditOperations([], [{ range, text: diffSpan.replacement }], () => null);
              }
              nextContent = model.getValue();
            }
          }
          await api.writeFile(target, nextContent);
          dispatch({ type: 'markSaved', path: target, content: nextContent });
          dispatch({ type: 'activateTab', path: target });
        } else {
          await api.writeFile(target, nextContent);
          await openFile(target, target.split('/').pop() ?? target);
          window.dispatchEvent(new Event('spid3r:fs-changed'));
        }
        void checkFile(target);
        // Journal the whole-file transition, so a chat card or an agent turn
        // that wrote straight to disk is still undoable from the transcript.
        journalRef.current.record(target, baseline, nextContent, proposal ? 'AI edit' : 'AI write');
        toast(`Updated ${target}`, 'success');
        return true;
      } catch (err) {
        toast(`Could not update ${target}: ${(err as Error).message}`, 'error');
        return false;
      }
    },
    [checkFile, openFile, toast]
  );

  /** Runs a permission-approved Spid3r CLI command via the bridge. */
  const runSpid3rCommand = useCallback(
    async (req: {
      action: string;
      file?: string;
      engine?: string;
      jit?: string;
      displayCommand: string;
    }): Promise<{ ok: boolean; code: number; stdout: string; stderr: string; durationMs?: number; error?: string }> => {
      // An approved command must be VISIBLE. It used to run silently: output
      // went to the Output buffer while the panel stayed on Problems (or was
      // closed), so clicking Allow looked like a no-op even though the bridge
      // had executed it. Open the Terminal tab and echo the command and its
      // real output there, so Allow behaves like running it in a terminal.
      dispatch({ type: 'setPanelTab', tab: 'terminal' });
      const cmdLine = req.displayCommand.trim().startsWith('$ ')
        ? req.displayCommand.trim()
        : `$ ${req.displayCommand.trim()}`;
      writeToTerminal(`\x1b[36m${cmdLine}\x1b[0m\n`);
      pushOutput([{ kind: 'command', text: req.displayCommand, channel: 'run' }]);
      try {
        if (req.file) {
          const tab = stateRef.current.tabs.find((t) => t.path === req.file);
          if (tab && tab.content !== tab.savedContent) {
            await api.writeFile(tab.path, tab.content);
            dispatch({ type: 'markSaved', path: tab.path, content: tab.content });
          }
        }
        const effectiveEngine = req.engine ?? (req.action.startsWith('run') ? stateRef.current.engine : undefined);
        const effectiveJit =
          req.jit ?? (req.action === 'run' && effectiveEngine === 'vm' ? stateRef.current.jit : undefined);
        const res = await api.exec({
          action: req.action,
          file: req.file,
          engine: effectiveEngine,
          jit: effectiveJit,
        });
        const lines: Array<{ kind: 'stdout' | 'stderr' | 'success' | 'error'; text: string }> = [];
        if (res.stdout.trim()) {
          lines.push({ kind: 'stdout', text: res.stdout.trimEnd() });
          writeToTerminal(res.stdout.endsWith('\n') ? res.stdout : `${res.stdout}\n`);
        }
        if (res.stderr.trim()) {
          lines.push({ kind: 'stderr', text: res.stderr.trimEnd() });
          const errText = res.stderr.endsWith('\n') ? res.stderr : `${res.stderr}\n`;
          writeToTerminal(`\x1b[31m${errText}\x1b[0m`);
        }
        lines.push({
          kind: res.code === 0 ? 'success' : 'error',
          text: `Process exited with code ${res.code}${res.durationMs ? ` in ${res.durationMs}ms` : ''}`,
        });
        pushOutput(lines.map((l) => ({ ...l, channel: 'run' as const })));
        writeToTerminal(
          `\x1b[90m[exit ${res.code}${res.durationMs ? ` · ${res.durationMs} ms` : ''}]\x1b[0m\n`
        );
        return { ok: res.code === 0, code: res.code, stdout: res.stdout, stderr: res.stderr, durationMs: res.durationMs };
      } catch (err) {
        const message = (err as Error).message;
        writeToTerminal(`\x1b[31mCommand failed: ${message}\x1b[0m\n`);
        pushOutput([{ kind: 'error', text: `Command failed: ${message}`, channel: 'run' }]);
        return { ok: false, code: -1, stdout: '', stderr: message, error: message };
      }
    },
    [pushOutput]
  );

  // ------------------------------------------------------------ run

  const ensureTabSaved = useCallback(async (tab: { path: string; content: string; savedContent: string }) => {
    if (tab.content !== tab.savedContent) {
      await api.writeFile(tab.path, tab.content).catch(() => {});
      dispatch({ type: 'markSaved', path: tab.path, content: tab.content });
    }
  }, []);

  const parseLaunchArgs = useCallback((raw: string): string[] => {
    const out: string[] = [];
    const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      out.push(m[1] ?? m[2] ?? m[3]);
    }
    return out;
  }, []);

  const parseLaunchEnv = useCallback((raw: string): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = val;
    }
    return env;
  }, []);

  const stopRun = useCallback(() => {
    if (!stateRef.current.running) return;
    // Bump the id first so the process we are about to kill is treated as stale.
    runIdRef.current++;
    execRef.current?.kill();
    execRef.current = null;
    dispatch({ type: 'setRunning', running: false });
    pushOutput([{ kind: 'info', text: '— stopped —', channel: 'run' }]);
  }, [pushOutput]);

  const runActive = useCallback(
    async (withProfile = false) => {
      // Guard against a double click starting two processes with one handle.
      if (stateRef.current.running) return;

      const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
      if (!tab) {
        toast('Open a file first.', 'warning');
        return;
      }
      if (!isSpid3rSource(tab.path)) {
        toast('Only Spid3r files (.mt, magic) can run with F5 — use Terminal for other files.', 'warning');
        return;
      }

      // Persist first so the compiler sees exactly what is on screen.
      await ensureTabSaved(tab);

      const engine = withProfile ? 'vm' : stateRef.current.engine;
      const jit = stateRef.current.jit;
      const cfg = launchConfigRef.current;
      const args = parseLaunchArgs(cfg.args);
      const env = parseLaunchEnv(cfg.envText);
      const argsSuffix = args.length ? ` -- ${args.join(' ')}` : '';
      const cmdText = `spid3r run --engine=${engine}${engine === 'vm' && !withProfile ? ` --jit=${jit}` : ''}${withProfile ? ' --prof' : ''} ${tab.path}${argsSuffix}`;

      dispatch({ type: 'setRunning', running: true });
      dispatch({ type: 'setPanelVisible', visible: true });
      // Keep Run output in the Output panel; never paint script logs into the interactive Terminal PTY.
      dispatch({ type: 'setPanelTab', tab: 'output' });
      pushOutput([{ kind: 'command', text: cmdText, channel: 'run' }]);

      // Captured locally rather than read back from state: the final chunk may
      // land after the exit event, and state updates are asynchronous.
      let captured = '';
      // Carry buffers: a chunk boundary can land mid-line, so partial lines are
      // held until their newline arrives instead of being emitted as fragments.
      let outCarry = '';
      let errCarry = '';

      const emitLines = (chunk: string, kind: 'stdout' | 'stderr', final = false) => {
        let buffer = (kind === 'stdout' ? outCarry : errCarry) + chunk;
        const parts = buffer.split('\n');
        buffer = final ? '' : (parts.pop() ?? '');
        if (kind === 'stdout') outCarry = buffer;
        else errCarry = buffer;
        if (parts.length) pushOutput(parts.map((text) => ({ kind, text, channel: 'run' as const })));
      };

      const runId = ++runIdRef.current;

      const handle = streamExec(
        {
          action: withProfile ? 'run-prof' : 'run',
          file: tab.path,
          engine,
          jit,
          extra: args.length ? args : undefined,
          env: Object.keys(env).length ? env : undefined,
        },
        {
          onStdout: (chunk) => {
            captured += chunk;
            emitLines(chunk, 'stdout');
          },
          onStderr: (chunk) => {
            captured += chunk;
            emitLines(chunk, 'stderr');
          },
          onExit: (code, durationMs) => {
            if (runId !== runIdRef.current) return; // superseded by Stop or a new run
            emitLines('', 'stdout', true);
            emitLines('', 'stderr', true);
            dispatch({ type: 'setRunning', running: false });
            execRef.current = null;
            pushOutput([
              {
                kind: code === 0 ? 'success' : 'error',
                text: `Process exited with code ${code}${durationMs ? ` in ${durationMs}ms` : ''}`,
                channel: 'run',
              },
            ]);

            if (withProfile) {
              const prof = parseProfile(captured);
              if (prof.rows.length) {
                dispatch({ type: 'setProfile', profile: prof });
                dispatch({ type: 'setPanelTab', tab: 'profile' });
              }
            }
          },
        }
      );
      execRef.current = handle;
    },
    [ensureTabSaved, parseLaunchArgs, parseLaunchEnv, pushOutput, toast]
  );

  /** Compiles and disassembles so the Bytecode pane has content. */
  const loadBytecode = useCallback(
    async (path: string) => {
      if (!isSpid3rSource(path)) {
        toast('Bytecode disassembly is only available for Spid3r source files (.mt, magic).', 'warning');
        return;
      }
      const tab = stateRef.current.tabs.find((t) => t.path === path);
      if (tab) await ensureTabSaved(tab);
      try {
        const compile = await api.exec({ action: 'compile', file: path });
        if (compile.code !== 0) {
          pushOutput([{ kind: 'error', text: compile.stderr || 'compile failed', channel: 'run' }]);
          dispatch({ type: 'setPanelVisible', visible: true });
          dispatch({ type: 'setPanelTab', tab: 'output' });
          toast('Compile failed — see Output for details', 'error');
          return;
        }
        const outFile = /(^|\/)magic$/i.test(path) ? `${path}.matrixc` : path.replace(/\.(matrix|mt)$/i, '.matrixc');
        const disasm = await api.exec({ action: 'disasm', file: outFile });
        if (disasm.code !== 0) {
          pushOutput([{ kind: 'error', text: disasm.stderr || 'disasm failed', channel: 'run' }]);
          dispatch({ type: 'setPanelVisible', visible: true });
          dispatch({ type: 'setPanelTab', tab: 'output' });
          toast('Disassembly failed', 'error');
          return;
        }
        const sections = parseDisasm(disasm.stdout);
        dispatch({ type: 'setDisasm', disasm: sections });
        dispatch({ type: 'setPanelVisible', visible: true });
        dispatch({ type: 'setPanelTab', tab: 'bytecode' });
      } catch (err) {
        toast(`Disassembly failed: ${(err as Error).message}`, 'error');
      }
    },
    [ensureTabSaved, pushOutput, toast]
  );

  const runCoverage = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return;
    if (!isSpid3rSource(tab.path)) {
      toast('Coverage is only available for Spid3r source files.', 'warning');
      return;
    }
    await ensureTabSaved(tab);
    try {
      const res = await api.exec({ action: 'run-coverage', file: tab.path, engine: stateRef.current.engine });
      const rows = parseCoverage(res.stdout);
      dispatch({ type: 'setCoverage', coverage: rows });
      pushOutput([{ kind: 'info', text: res.stdout.trim() || `exit ${res.code}`, channel: 'run' }]);
      dispatch({ type: 'setPanelVisible', visible: true });
      dispatch({ type: 'setPanelTab', tab: 'output' });
    } catch (err) {
      toast(`Coverage failed: ${(err as Error).message}`, 'error');
    }
  }, [ensureTabSaved, pushOutput, toast]);

  const buildNative = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return;
    if (!isSpid3rSource(tab.path)) {
      toast('Native build only applies to Spid3r source files.', 'warning');
      return;
    }
    await ensureTabSaved(tab);
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    pushOutput([{ kind: 'command', text: `spid3r build ${tab.path} --release`, channel: 'run' }]);
    try {
      const res = await api.exec({ action: 'build', file: tab.path });
      pushOutput([
        {
          kind: res.code === 0 ? 'success' : 'error',
          text: (res.stdout + res.stderr).trim() || `exit ${res.code}`,
          channel: 'run',
        },
      ]);
      toast(res.code === 0 ? 'Native build complete' : 'Build failed', res.code === 0 ? 'success' : 'error');
    } catch (err) {
      pushOutput([{ kind: 'error', text: (err as Error).message, channel: 'run' }]);
      toast(`Build failed: ${(err as Error).message}`, 'error');
    }
  }, [ensureTabSaved, pushOutput, toast]);

  const bundleWasm = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return;
    if (!isSpid3rSource(tab.path)) {
      toast('WebAssembly bundle only applies to Spid3r source files.', 'warning');
      return;
    }
    await ensureTabSaved(tab);
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    pushOutput([{ kind: 'command', text: `spid3r bundle ${tab.path} --target wasm`, channel: 'run' }]);
    try {
      const res = await api.exec({ action: 'bundle-wasm', file: tab.path });
      pushOutput([
        {
          kind: res.code === 0 ? 'success' : 'error',
          text: (res.stdout + res.stderr).trim() || `exit ${res.code}`,
          channel: 'run',
        },
      ]);
      toast(res.code === 0 ? 'WASM bundle complete' : 'Bundle failed', res.code === 0 ? 'success' : 'error');
    } catch (err) {
      pushOutput([{ kind: 'error', text: (err as Error).message, channel: 'run' }]);
      toast(`Bundle failed: ${(err as Error).message}`, 'error');
    }
  }, [ensureTabSaved, pushOutput, toast]);

  /**
   * Runs the same file on every engine and reports wall-clock time side by side.
   * This is the one thing a general-purpose editor structurally cannot do, and
   * it is the fastest way to catch a semantic divergence between backends.
   */
  const runComparison = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) {
      toast('Open a file first.', 'warning');
      return;
    }
    if (!isSpid3rSource(tab.path)) {
      toast('Engine comparison only applies to Spid3r source files.', 'warning');
      return;
    }
    if (stateRef.current.running) {
      toast('Stop the current run before comparing engines.', 'warning');
      return;
    }
    await ensureTabSaved(tab);

    const comparisonId = ++runIdRef.current;
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    dispatch({ type: 'setRunning', running: true });
    pushOutput([{ kind: 'command', text: `comparing engines on ${tab.path}`, channel: 'run' }]);

    const engines = ['tree', 'vm', 'native'] as const;
    const results: Array<{ engine: string; ms: number; code: number; firstLine: string; output: string }> = [];

    try {
      for (const engine of engines) {
        const started = performance.now();
        const res = await api.exec({ action: 'run', file: tab.path, engine, jit: stateRef.current.jit });
        const ms = Math.round(performance.now() - started);
        results.push({
          engine,
          ms,
          code: res.code,
          firstLine: res.stdout.trim().split('\n')[0] || '',
          output: res.stdout.trim(),
        });
      }

      const fastest = Math.min(...results.map((r) => r.ms));
      pushOutput([
        { kind: 'info', text: '', channel: 'run' },
        { kind: 'info', text: 'ENGINE      TIME      EXIT   FIRST LINE', channel: 'run' },
      ]);
      for (const r of results) {
        const bar = r.ms === fastest ? ' ← fastest' : '';
        pushOutput([
          {
            kind: r.code === 0 ? 'stdout' : 'error',
            text: `${r.engine.padEnd(10)} ${String(r.ms + 'ms').padStart(7)}   ${String(r.code).padStart(3)}   ${r.firstLine}${bar}`,
            channel: 'run',
          },
        ]);
      }

      // A divergence in stdout between engines is a compiler bug worth shouting about.
      const outputs = new Set(results.map((r) => r.output));
      pushOutput([
        outputs.size === 1
          ? { kind: 'success', text: 'All engines produced identical output.', channel: 'run' }
          : { kind: 'error', text: 'Divergence: engines produced different output — investigate.', channel: 'run' },
      ]);
    } catch (err) {
      pushOutput([{ kind: 'error', text: `Comparison failed: ${(err as Error).message}`, channel: 'run' }]);
      toast(`Engine comparison failed: ${(err as Error).message}`, 'error');
    } finally {
      // Always clear the running flag if nothing else superseded this comparison.
      if (comparisonId === runIdRef.current) dispatch({ type: 'setRunning', running: false });
    }
  }, [ensureTabSaved, pushOutput, toast]);

  const formatActive = useCallback(async (targetPath?: string) => {
    const path = targetPath ?? stateRef.current.activePath;
    const tab = stateRef.current.tabs.find((t) => t.path === path);
    if (!tab || isViewerTab(tab)) return;
    const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(tab.path));
    if (!model) return;
    // `getEditors()[0]` is whichever editor Monaco registered first, which is
    // not necessarily the one showing the active document. Target the editor
    // whose model we just resolved, and fall back to the first only if that
    // editor is not currently mounted.
    const editors = monaco.editor.getEditors();
    const editor = editors.find((e) => e.getModel() === model) ?? editors[0];
    const action = editor?.getAction('editor.action.formatDocument');
    await action?.run();
  }, []);
  formatActiveRef.current = formatActive;

  /**
   * Phase 2 deliverable: end-to-end AI streaming, visible in the Output panel.
   * Completes the active file's text via the FIM model. This is a plumbing
   * proof, not the Phase 5 completion UX — ghost text comes later.
   */
  const aiTestCompletion = useCallback(() => {
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    const ai = aiRef.current;
    if (!ai) {
      toast('AI client is not connected yet', 'warning');
      return;
    }
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    const prefix = tab ? tab.content.slice(0, 1500) : '// Spid3r scratchpad\n';
    pushOutput([{ kind: 'command', text: `$ ai complete "${tab?.name ?? 'scratch'}" (prefix ${prefix.length} chars)` }]);
    ai.complete(
      { task: 'completion', prefix, suffix: '', maxTokens: 96 },
      {
        onToken: (delta) => pushOutput([{ kind: 'stdout', text: delta }]),
        onDone: (result) =>
          pushOutput([
            {
              kind: 'success',
              text: `— done: TTFB ${result.ttfbMs ?? '?'} ms, total ${result.totalMs} ms`,
            },
          ]),
        onError: (message) => pushOutput([{ kind: 'error', text: `AI error: ${message}` }]),
      },
    );
  }, [pushOutput, toast]);

  const aiShowStatus = useCallback(async () => {
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    try {
      const { status, models } = await AiClient.fetchStatus();
      const present = models.filter((m) => m.present);
      pushOutput([
        { kind: 'info', text: `AI server: ${status.phase}${status.model ? ` (${status.model.id} on :${status.port})` : ''}` },
        { kind: 'info', text: `Models present: ${present.map((m) => `${m.id} [${m.task}]`).join(', ') || 'none — see models/manifests/models.json'}` },
      ]);
    } catch (err) {
      pushOutput([{ kind: 'error', text: `AI status: ${(err as Error).message}` }]);
    }
  }, [pushOutput]);

  /**
   * Shows the real project index the model is grounded in (plan §5B/§9).
   * Reading it is the honest way to answer "what does the AI actually see?" —
   * if a file is missing here, it is missing from every prompt too.
   */
  const aiShowProject = useCallback(async () => {
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    try {
      const { files, truncated } = await AiClient.fetchProject();
      pushOutput([
        {
          kind: 'info',
          text: `Project index: ${files.length} Spid3r file(s)${truncated ? ' (truncated at the index cap)' : ''}`,
        },
      ]);
      for (const f of files.slice(0, 20)) {
        pushOutput([
          {
            kind: 'stdout',
            text: `${f.path} (${f.lines} lines) — ${f.decls.join(', ') || 'no declarations'}`,
          },
        ]);
      }
      if (!files.length) {
        pushOutput([{ kind: 'info', text: 'No .mt files under the workspace root.' }]);
      }
    } catch (err) {
      pushOutput([{ kind: 'error', text: `Project index: ${(err as Error).message}` }]);
    }
  }, [pushOutput]);

  /**
   * Performance report (plan §14 Phase 7 / §16: "report the numbers, don't
   * imply them"). Everything here is measured — threads and context are what
   * the resident server was started with, the request figures are the last
   * generation this process actually served.
   */
  const aiShowPerf = useCallback(async () => {
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    // The report is three lines; the default 232 px panel clips the headline.
    window.dispatchEvent(new CustomEvent('spid3r:panelheight', { detail: { height: 330 } }));
    try {
      const { status, models } = await AiClient.fetchStatus();
      const p = status.perf;
      const mb = (n?: number) => (n ? `${Math.round(n / 1e6)} MB` : '—');
      // Three lines, deliberately: the panel is ~230 px tall, and a four-line
      // report pushes its own headline out of view.
      pushOutput([
        {
          kind: 'info',
          text: `AI ${status.phase}${status.model ? ` · ${status.model.id}` : ''} · ${status.backend ?? 'cpu'} · ${status.threads ?? '—'} threads · ctx ${status.ctxTokens ?? '—'} · resident ~${mb(status.residentBytes)}`,
        },
        {
          kind: 'stdout',
          text: p
            ? `last ${p.task} (${p.model ?? '?'}): TTFB ${p.ttfbMs ?? '—'} ms · ${p.genTokens} tokens · ${p.genTokPerSec ?? '—'} tok/s · prompt ${p.promptTokens ?? '?'} tokens`
            : 'no request measured since the server started',
        },
        {
          kind: 'stdout',
          text: (() => {
            const t = getAiAcceptanceTelemetry();
            const pct = t.shown > 0 ? ` (${Math.round((100 * t.accepted) / t.shown)}%)` : '';
            return `inline suggestions: ${t.shown} shown · ${t.accepted} accepted${pct} · ${t.partialAccepted} partial`;
          })(),
        },
        {
          kind: 'info',
          text: `models: ${models
            .filter((m) => m.present)
            .map((m) => `${m.id} [${(m.tasks ?? [m.task]).join('+')}, ${m.quant ?? 'quant ?'}]`)
            .join(', ') || 'none present'}`,
        },
      ]);
    } catch (err) {
      pushOutput([{ kind: 'error', text: `AI performance: ${(err as Error).message}` }]);
    }
  }, [pushOutput]);

  /** Queues an assistant action into the AI pane (palette + Problems panel). */
  const queueAi = useCallback((kind: 'generate' | 'refactor' | 'explain' | 'diagnose', payload: Record<string, unknown>) => {
    dispatch({ type: 'requestAi', kind, payload });
  }, []);

  /** Fix the active file's problems: the first real diagnostic batch goes to the model. */
  const aiFixProblems = useCallback(() => {
    const path = stateRef.current.activePath;
    const diagnostics = path ? stateRef.current.diagnostics[path] ?? [] : [];
    if (!path || !diagnostics.length) {
      toast('No problems in the active file. Save (Ctrl+S) to run the compiler check.', 'info');
      return;
    }
    const tab = stateRef.current.tabs.find((t) => t.path === path);
    queueAi('diagnose', {
      diagnostics: diagnostics.slice(0, 5).map((d) => ({
        severity: d.severity,
        code: d.code,
        phase: d.phase,
        message: d.message,
        line: d.line,
        col: d.col,
        help: d.help,
        source: d.source,
      })),
      path,
      text: tab?.content,
    });
  }, [queueAi, toast]);

  /**
   * Inserts AI-suggested code at the active cursor (plan §5B: insert at the
   * cursor; §13: model output is untrusted — this inserts, never executes).
   * Target the editor showing the active model, same lookup as formatActive.
   */
  const insertAtCursor = useCallback((text: string) => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) {
      toast('Open a file first to insert code.', 'warning');
      return;
    }
    const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(tab.path));
    const editors = monaco.editor.getEditors();
    const editor = editors.find((e) => e.getModel() === model) ?? editors[0];
    if (!editor || !model) return;
    const selection = editor.getSelection();
    if (!selection) return;
    editor.executeEdits('spid3r-ai', [{ range: selection, text, forceMoveMarkers: true }]);
    editor.focus();
  }, [toast]);

  /** Current selection text for the AI chat's explain action. */
  const getSelection = useCallback((): string | null => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return null;
    const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(tab.path));
    const editors = monaco.editor.getEditors();
    const editor = editors.find((e) => e.getModel() === model) ?? editors[0];
    const selection = editor?.getSelection();
    if (!editor || !model || !selection || selection.isEmpty()) return null;
    return model.getValueInRange(selection);
  }, []);

  /**
   * The buffer plus the character range an AI proposal would replace
   * (Phase 6). Offsets, not positions: the proposal travels as offsets so it
   * survives the round trip through the bridge unchanged.
   */
  const getAiTarget = useCallback(() => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return null;
    const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(tab.path));
    const editors = monaco.editor.getEditors();
    const editor = editors.find((e) => e.getModel() === model);
    const text = model?.getValue() ?? tab.content;
    const selection = editor?.getSelection();
    if (!model || !editor || !selection || selection.isEmpty()) {
      // No selection: generate/refactor treat the whole file as the region, but
      // chat "apply" inserts at the cursor instead of replacing the file — so
      // the cursor offset travels too.
      const cursor = model && selection ? model.getOffsetAt(selection.getPosition()) : 0;
      return { path: tab.path, text, start: 0, end: text.length, cursor, selectionText: '' };
    }
    const start = model.getOffsetAt(selection.getStartPosition());
    const end = model.getOffsetAt(selection.getEndPosition());
    return { path: tab.path, text, start, end, cursor: start, selectionText: text.slice(start, end) };
  }, []);

  /**
   * Applies an approved AI proposal (plan §5E). Two properties matter:
   *  - it is an editor edit, so it lands on the undo stack and the user can
   *    take it back with Ctrl+Z — the same privilege as typing;
   *  - it is refused when the buffer no longer matches the text the proposal
   *    was computed against, because applying a stale diff silently corrupts
   *    code.
   */
  const applyProposal = useCallback((proposal: Proposal): boolean => {
    // A proposal built from the active buffer may carry no path; the tab it
    // belongs to is the one the user is looking at.
    const target = normalizeWorkspacePath(proposal.path || stateRef.current.activePath || '');
    const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(target));
    if (!model) return false;
    const current = model.getValue();
    const located = relocateSpan(current, proposal.original, proposal.regionStart, proposal.regionEnd);
    if (!located) return false;
    const start = model.getPositionAt(located.start);
    const end = model.getPositionAt(located.end);
    const range = new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column);
    const editors = monaco.editor.getEditors();
    const editor = editors.find((e) => e.getModel() === model);
    if (editor) {
      editor.executeEdits('spid3r-ai', [{ range, text: proposal.proposed, forceMoveMarkers: true }]);
      editor.focus();
    } else {
      model.pushEditOperations([], [{ range, text: proposal.proposed }], () => null);
      dispatch({ type: 'activateTab', path: target });
    }
    // Journal the result, not the intent: `model.getValue()` is what the buffer
    // actually holds now, and that is what Undo has to put back.
    journalRef.current.record(
      target,
      current,
      model.getValue(),
      proposal.repaired ? 'AI apply (repaired)' : 'AI apply'
    );
    return true;
  }, []);

  /**
   * Replaces only the minimal changed span through the editor, preserving cursor, folds,
   * and unrelated edits on Monaco's undo stack while marking the tab dirty.
   */
  const setBufferContent = useCallback(async (path: string, text: string): Promise<boolean> => {
    const target = normalizeWorkspacePath(path);
    const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(target));
    if (model) {
      const cur = model.getValue();
      const span = minimalLineSpan(cur, text);
      if (!span.changed) return true;
      const start = model.getPositionAt(span.start);
      const end = model.getPositionAt(span.end);
      const range = new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column);
      const editor = monaco.editor.getEditors().find((e) => e.getModel() === model);
      if (editor) editor.executeEdits('spid3r-ai-journal', [{ range, text: span.replacement, forceMoveMarkers: true }]);
      else model.pushEditOperations([], [{ range, text: span.replacement }], () => null);
      return true;
    }
    const tab = stateRef.current.tabs.find((t) => t.path === target);
    if (tab) {
      dispatch({ type: 'setTabContent', path: target, content: text });
      return true;
    }
    try {
      await api.writeFile(target, text);
      dispatch({ type: 'markSaved', path: target, content: text });
      window.dispatchEvent(new Event('spid3r:fs-changed'));
      return true;
    } catch (err) {
      toast(`Could not restore ${target}: ${(err as Error).message}`, 'error');
      return false;
    }
  }, [toast]);

  /**
   * The buffer's text as the user sees it, for the journal's divergence guard.
   * A persisted journal can outlive the text it was recorded against — a reload,
   * a git checkout, or the user's own edits — and writing `before` over a file
   * that moved on would destroy work that has nothing to do with the AI.
   */
  const currentTextOf = useCallback((path: string): string | null => {
    const target = normalizeWorkspacePath(path);
    const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(target));
    if (model) return model.getValue();
    const tab = stateRef.current.tabs.find((t) => t.path === target);
    return tab ? tab.content : null;
  }, []);

  const readCurrentTextOf = useCallback(async (path: string): Promise<string | null> => {
    const local = currentTextOf(path);
    if (local !== null) return local;
    try {
      const target = normalizeWorkspacePath(path);
      const res = await api.readFile(target);
      return res?.ok ? String(res.content ?? '') : null;
    } catch {
      return null;
    }
  }, [currentTextOf]);

  /** Takes back the last AI change to a file cleanly without clobbering unrelated edits. */
  const undoAiChange = useCallback(
    async (path: string): Promise<boolean> => {
      const target = normalizeWorkspacePath(path);
      const record = journalRef.current.peekUndo(target);
      if (!record) {
        toast(`Nothing to undo in ${target} — the assistant has no change recorded for it.`, 'info');
        return false;
      }
      const current = await readCurrentTextOf(target);
      const revertPlan =
        current === null
          ? { ok: true as const, text: record.before }
          : surgicalRevert(current, record.before, record.after);
      if (!revertPlan.ok) {
        toast(
          `${target} changed right inside the AI-edited block — undo would overwrite your edits. Use Ctrl+Z in the editor.`,
          'warning'
        );
        return false;
      }
      if (!(await setBufferContent(target, revertPlan.text))) return false;
      journalRef.current.markUndone(target);
      toast(`Undid the AI change to ${target} — Ctrl+S to save.`, 'success');
      return true;
    },
    [readCurrentTextOf, setBufferContent, toast]
  );

  /** Re-applies an AI change that was undone cleanly. */
  const redoAiChange = useCallback(
    async (path: string): Promise<boolean> => {
      const target = normalizeWorkspacePath(path);
      const record = journalRef.current.peekRedo(target);
      if (!record) {
        toast(`Nothing to redo in ${target}.`, 'info');
        return false;
      }
      const current = await readCurrentTextOf(target);
      const redoPlan =
        current === null
          ? { ok: true as const, text: record.after }
          : surgicalRevert(current, record.after, record.before);
      if (!redoPlan.ok) {
        toast(`${target} changed right inside that block since undo — redo would overwrite your edits.`, 'warning');
        return false;
      }
      if (!(await setBufferContent(target, redoPlan.text))) return false;
      journalRef.current.markRedone(target);
      toast(`Re-applied the AI change to ${target} — Ctrl+S to save.`, 'success');
      return true;
    },
    [readCurrentTextOf, setBufferContent, toast]
  );

  /**
   * Puts the AI-edited regions back the way they were before the assistant first touched the file,
   * preserving unrelated user edits outside the AI hunks when safe.
   */
  const revertAiChange = useCallback(
    async (path: string): Promise<boolean> => {
      const target = normalizeWorkspacePath(path);
      const revert = journalRef.current.peekRevert(target);
      if (!revert) {
        toast(`Nothing to revert in ${target}.`, 'info');
        return false;
      }
      const current = await readCurrentTextOf(target);
      const revertPlan =
        current === null
          ? { ok: true as const, text: revert.text }
          : surgicalRevert(current, revert.text, revert.expect);
      if (!revertPlan.ok) {
        toast(
          `${target} changed right inside the assistant's edited block — revert would overwrite your work. Save or copy it first.`,
          'warning'
        );
        return false;
      }
      if (!(await setBufferContent(target, revertPlan.text))) return false;
      journalRef.current.markReverted(target);
      toast(
        `Reverted ${revert.count} AI change${revert.count === 1 ? '' : 's'} to ${target} — Ctrl+S to save.`,
        'success'
      );
      return true;
    },
    [readCurrentTextOf, setBufferContent, toast]
  );

  /** Problems-row action (Feature D): queue a diagnosis for the AI pane. */
  const diagnoseProblem = useCallback(
    (d: Diagnostic & { path: string }) => {
      const tab = stateRef.current.tabs.find((t) => t.path === d.path);
      dispatch({
        type: 'requestAi',
        kind: 'diagnose',
        payload: {
          diagnostics: [
            {
              severity: d.severity,
              code: d.code,
              phase: d.phase,
              message: d.message,
              line: d.line,
              col: d.col,
              help: d.help,
              source: d.source,
            },
          ],
          path: d.path,
          text: tab?.content,
        },
      });
    },
    []
  );

  useEffect(() => {
    const onQuickFix = (e: Event) => {
      const detail = (e as CustomEvent<Diagnostic & { path: string }>).detail;
      if (detail) diagnoseProblem(detail);
    };
    window.addEventListener('spid3r:ai-quickfix', onQuickFix);
    return () => window.removeEventListener('spid3r:ai-quickfix', onQuickFix);
  }, [diagnoseProblem]);

  // VS Code-style inline Magic Fix for functions / code blocks inside Monaco without creating chat noise.
  useEffect(() => {
    const onMagicFixFn = (e: Event) => {
      if (!settingsRef.current.magicFixEnabled) {
        toast('Magic Fix is disabled in Preferences (Settings -> Editor & AI: Magic Fix).', 'info');
        return;
      }
      const detail = (e as CustomEvent<{
        path: string;
        uri?: string;
        scope?: 'line' | 'selection' | 'function' | 'file';
        fnName?: string;
        startLine: number;
        endLine: number;
        language?: string;
        diagnostic?: Record<string, unknown> | null;
      }>).detail;
      if (!detail?.path && !detail?.uri) return;
      const model = monaco.editor
        .getModels()
        .find((m) => (detail.uri && m.uri.toString() === detail.uri) || (detail.path && m.uri.toString() === pathToUri(detail.path)));
      if (!model) return;

      const sLine = Math.max(1, Math.min(detail.startLine, model.getLineCount()));
      const eLine = Math.max(sLine, Math.min(detail.endLine, model.getLineCount()));
      const range = new monaco.Range(sLine, 1, eLine, model.getLineMaxColumn(eLine));
      const fnText = model.getValueInRange(range);
      const isSingleLine = detail.scope === 'line';
      const scopeLabel = detail.fnName || (isSingleLine ? `line ${sLine}` : detail.path);
      const local = applyLocalMagicFixes(fnText, detail.language || languageForPath(detail.path), {
        singleLine: isSingleLine,
      });

      const applyInlineEdit = (nextText: string, label: string) => {
        if (!nextText || nextText === fnText) {
          toast(`No automatic fixes needed in ${scopeLabel}.`, 'info');
          return;
        }
        const editors = monaco.editor.getEditors();
        const targetEditor = editors.find((ed) => ed.getModel() === model) ?? editors[0];
        if (targetEditor) {
          targetEditor.pushUndoStop();
          targetEditor.executeEdits('spid3r-magic-fix', [{ range, text: nextText, forceMoveMarkers: true }]);
          targetEditor.pushUndoStop();
          targetEditor.focus();
        } else {
          model.pushStackElement();
          model.applyEdits([{ range, text: nextText, forceMoveMarkers: true }]);
          model.pushStackElement();
        }
        toast(`Magic Fix updated ${scopeLabel} inline (${label})`, 'success');
        setMagicFixReview({ path: detail.path, uri: model.uri.toString(), fnName: scopeLabel, summary: label });
      };

      const ai = aiRef.current;
      const selectedModelId =
        stateRef.current.ai.preferredChatModelId || stateRef.current.ai.modelId || undefined;

      // Magic Fix must communicate with the model selected in the AI pane and
      // apply that model's repair. Local transforms are only the fallback when
      // AI is disabled or the selected model cannot answer.
      if (ai && stateRef.current.ai.enabled) {
        const modelLabel = selectedModelId ? shortModelName(selectedModelId) : 'selected AI model';
        toast(`Magic Fix: asking ${modelLabel}…`, 'info');
        const fullText = model.getValue();
        ai.repair(
          {
            text: fullText,
            path: detail.path,
            code: fnText,
            candidate: fullText,
            diagnostic: detail.diagnostic ?? null,
            instruction:
              `Fix issues in ${scopeLabel} (lines ${sLine}-${eLine}) inline cleanly.` +
              (local.changed
                ? ` A local formatter suggested: ${local.appliedFixes.join(', ') || 'formatting'}.`
                : ''),
            modelId: selectedModelId,
            requireModel: true,
          },
          {
            onDone: (res) => {
              const modelName = res.modelId ? shortModelName(res.modelId) : modelLabel;
              const prop = res.proposal;
              if (prop && prop.regionStart >= 0 && prop.regionEnd >= prop.regionStart && prop.proposed !== prop.original) {
                const startPos = model.getPositionAt(prop.regionStart);
                const endPos = model.getPositionAt(prop.regionEnd);
                const propRange = new monaco.Range(
                  startPos.lineNumber,
                  startPos.column,
                  endPos.lineNumber,
                  endPos.column
                );
                const editors = monaco.editor.getEditors();
                const targetEditor = editors.find((ed) => ed.getModel() === model) ?? editors[0];
                if (targetEditor) {
                  targetEditor.pushUndoStop();
                  targetEditor.executeEdits('spid3r-magic-fix', [
                    { range: propRange, text: prop.proposed, forceMoveMarkers: true },
                  ]);
                  targetEditor.pushUndoStop();
                  targetEditor.focus();
                } else {
                  model.pushStackElement();
                  model.applyEdits([{ range: propRange, text: prop.proposed, forceMoveMarkers: true }]);
                  model.pushStackElement();
                }
                toast(`Magic Fix updated ${detail.fnName || detail.path} inline (${modelName})`, 'success');
                setMagicFixReview({
                  path: detail.path,
                  uri: model.uri.toString(),
                  fnName: detail.fnName || detail.path,
                  summary: `AI repair · ${modelName}`,
                });
                return;
              }
              const proposed = !prop && res.text ? stripCodeFence(res.text).trim() : '';
              if (proposed && proposed !== fnText) {
                applyInlineEdit(proposed, `AI repair · ${modelName}`);
                return;
              }
              if (local.changed) {
                applyInlineEdit(local.fixedCode, local.appliedFixes.join(', ') || 'local fix');
              } else {
                toast(`No changes were needed in ${scopeLabel}${res.modelId ? ` (${modelName})` : ''}.`, 'info');
              }
            },
            onError: (msg) => {
              const cleanMsg = String(msg || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
              if (local.changed) {
                applyInlineEdit(local.fixedCode, `${local.appliedFixes.join(', ') || 'local fix'} (local fallback)`);
                toast(
                  `Selected model could not repair ${scopeLabel} — applied local Magic Fix instead.`,
                  'warning'
                );
              } else {
                toast(cleanMsg.slice(0, 140) || `No automatic fixes available for ${detail.fnName || 'this block'}.`, 'warning');
              }
            },
          }
        );
        return;
      }

      if (local.changed) {
        applyInlineEdit(local.fixedCode, local.appliedFixes.join(', ') || 'local fix');
        return;
      }

      if (detail.diagnostic) {
        toast('No automatic local fix matched this diagnostic — connect an AI model to auto-fix it.', 'info');
        return;
      }
      applyInlineEdit(local.fixedCode, local.appliedFixes.join(', ') || 'local fix');
    };
    window.addEventListener('spid3r:magic-fix-function', onMagicFixFn);
    return () => window.removeEventListener('spid3r:magic-fix-function', onMagicFixFn);
  }, [toast]);

  const toAbsWorkspacePath = useCallback((relPath: string) => {
    const root = (stateRef.current.rootPath || '').trim();
    if (!root) return relPath;
    const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
    const cleanRoot = root.replace(/[\\/]+$/, '');
    const cleanRel = relPath.replace(/^[/\\]+/, '').replace(/[\\/]+/g, sep);
    return `${cleanRoot}${sep}${cleanRel}`;
  }, []);

  const toRelWorkspacePath = useCallback((rawPath: string | undefined, fallbackPath: string) => {
    if (!rawPath) return fallbackPath;
    const rel = uriToPath('file:///' + rawPath.replace(/\\/g, '/').replace(/^\/+/, ''), stateRef.current.rootPath);
    return rel || fallbackPath;
  }, []);

  const loadFrameVariables = useCallback(async (client: DapClient, frameId: number): Promise<DapVariable[]> => {
    try {
      const scopes = await client.scopes(frameId);
      const vars: DapVariable[] = [];
      for (const sc of scopes.slice(0, 2)) {
        if (!sc.variablesReference) continue;
        const variables = await client.variables(sc.variablesReference);
        for (const v of variables) {
          vars.push(v);
          if (vars.length >= 80) break;
        }
        if (vars.length >= 80) break;
      }
      return vars;
    } catch {
      return [];
    }
  }, []);

  const refreshDebugInspect = useCallback(
    async (client: DapClient, threadId: number, fallbackPath: string) => {
      try {
        const stackFrames = await client.stackTrace(threadId);
        const mappedFrames: DapStackFrame[] = stackFrames.map((f) => ({
          ...f,
          source: f.source?.path ? { ...f.source, path: toRelWorkspacePath(f.source.path, fallbackPath) } : f.source,
        }));
        const top = mappedFrames[0];
        const activeFrameId = top ? top.id : null;
        const variables = activeFrameId !== null ? await loadFrameVariables(client, activeFrameId) : [];
        const locPath = top?.source?.path || fallbackPath;
        const locLine = top?.line || 1;
        setDebugState((prev) => ({
          ...prev,
          status: 'paused',
          activeFrameId,
          location: top ? { path: locPath, line: locLine } : null,
          frames: mappedFrames,
          variables,
        }));
        if (top && locPath) {
          const name = locPath.split('/').pop() || locPath;
          await openFile(locPath, name);
          requestAnimationFrame(() =>
            window.dispatchEvent(
              new CustomEvent('spid3r:reveal', {
                detail: { path: locPath, line: locLine, column: Math.max(1, top.column || 1) },
              })
            )
          );
        }
      } catch (err) {
        pushOutput([{ kind: 'error', text: `[dap] Inspect failed: ${(err as Error).message}`, channel: 'debug' }]);
      }
    },
    [loadFrameVariables, openFile, pushOutput, toRelWorkspacePath]
  );

  const stopDebug = useCallback(() => {
    const client = dapRef.current;
    dapRef.current = null;
    if (client) {
      void client
        .disconnect(true)
        .catch(() => {})
        .finally(() => client.dispose());
    }
    setDebugState({
      status: 'idle',
      activeFrameId: null,
      location: null,
      frames: [],
      variables: [],
      watchLog: [],
    });
  }, []);

  const debugActive = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) {
      toast('Open a Spid3r file first.', 'warning');
      return;
    }
    if (!isSpid3rSource(tab.path)) {
      toast('Debugging (DAP) is only available for Spid3r source files.', 'warning');
      return;
    }
    stopDebug();
    await ensureTabSaved(tab);

    const cfg = launchConfigRef.current;
    const args = parseLaunchArgs(cfg.args);
    const env = parseLaunchEnv(cfg.envText);
    const fallbackPath = tab.path;

    dispatch({ type: 'setSidebarView', view: 'run' });
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    pushOutput([{ kind: 'command', text: `spid3r debug --dap ${tab.path}`, channel: 'debug' }]);
    setDebugState({
      status: 'running',
      activeFrameId: null,
      location: null,
      frames: [],
      variables: [],
      watchLog: [],
    });

    const client = new DapClient({
      onStopped: (body) => {
        if (dapRef.current !== client) return;
        const tid = body.threadId || 1;
        debugThreadRef.current = tid;
        pushOutput([
          {
            kind: 'info',
            text: `[dap] Paused (${body.reason}${body.description ? `: ${body.description}` : ''})`,
            channel: 'debug',
          },
        ]);
        void refreshDebugInspect(client, tid, fallbackPath);
      },
      onContinued: () => {
        if (dapRef.current !== client) return;
        setDebugState((prev) => ({
          ...prev,
          status: 'running',
          location: null,
        }));
      },
      onOutput: (body) => {
        const text = body.output.replace(/\r?\n$/, '');
        if (!text) return;
        pushOutput([
          {
            kind: body.category === 'stderr' ? 'error' : 'stdout',
            text,
            channel: 'debug',
          },
        ]);
      },
      onTerminated: () => {
        if (dapRef.current !== client) return;
        pushOutput([{ kind: 'info', text: '[dap] Debuggee exited.', channel: 'debug' }]);
        dapRef.current = null;
        client.dispose();
        setDebugState((prev) => ({
          ...prev,
          status: 'idle',
          activeFrameId: null,
          location: null,
          frames: [],
          variables: [],
        }));
      },
      onClose: () => {
        if (dapRef.current !== client) return;
        dapRef.current = null;
        setDebugState((prev) => ({
          ...prev,
          status: 'idle',
          activeFrameId: null,
          location: null,
          frames: [],
          variables: [],
        }));
      },
      onError: (err) => {
        if (dapRef.current !== client) return;
        pushOutput([{ kind: 'error', text: `[dap] ${err.message}`, channel: 'debug' }]);
      },
    });
    dapRef.current = client;

    try {
      await client.connect(wsUrl('/dap'));
      await client.initialize();
      await client.launch({
        program: toAbsWorkspacePath(tab.path),
        stopOnEntry: cfg.stopOnEntry,
        args,
        env: Object.keys(env).length ? env : undefined,
      });
      for (const [bpPath, bpLines] of Object.entries(breakpointsRef.current)) {
        if (bpLines.length) {
          await client.setBreakpoints(toAbsWorkspacePath(bpPath), bpLines);
        }
      }
      await client.configurationDone();
    } catch (err) {
      pushOutput([{ kind: 'error', text: `[dap] Start failed: ${(err as Error).message}`, channel: 'debug' }]);
      toast(`Debug start failed: ${(err as Error).message}`, 'error');
      stopDebug();
    }
  }, [
    ensureTabSaved,
    parseLaunchArgs,
    parseLaunchEnv,
    pushOutput,
    refreshDebugInspect,
    stopDebug,
    toAbsWorkspacePath,
    toast,
  ]);

  const debugContinue = useCallback(() => {
    const client = dapRef.current;
    if (!client) return;
    setDebugState((prev) => ({ ...prev, status: 'running', location: null }));
    void client.continue(debugThreadRef.current).catch((err) => toast(`Continue failed: ${(err as Error).message}`, 'error'));
  }, [toast]);

  const debugPause = useCallback(() => {
    const client = dapRef.current;
    if (!client) return;
    void client.pause(debugThreadRef.current).catch((err) => toast(`Pause failed: ${(err as Error).message}`, 'error'));
  }, [toast]);

  const debugStepOver = useCallback(() => {
    const client = dapRef.current;
    if (!client) return;
    setDebugState((prev) => ({ ...prev, status: 'running' }));
    void client.next(debugThreadRef.current).catch((err) => toast(`Step Over failed: ${(err as Error).message}`, 'error'));
  }, [toast]);

  const debugStepInto = useCallback(() => {
    const client = dapRef.current;
    if (!client) return;
    setDebugState((prev) => ({ ...prev, status: 'running' }));
    void client.stepIn(debugThreadRef.current).catch((err) => toast(`Step Into failed: ${(err as Error).message}`, 'error'));
  }, [toast]);

  const debugStepOut = useCallback(() => {
    const client = dapRef.current;
    if (!client) return;
    setDebugState((prev) => ({ ...prev, status: 'running' }));
    void client.stepOut(debugThreadRef.current).catch((err) => toast(`Step Out failed: ${(err as Error).message}`, 'error'));
  }, [toast]);

  const selectDebugFrame = useCallback(
    async (frameId: number) => {
      const client = dapRef.current;
      if (!client) return;
      const frame = debugStateRef.current.frames.find((f) => f.id === frameId);
      const variables = await loadFrameVariables(client, frameId);
      setDebugState((prev) => ({
        ...prev,
        activeFrameId: frameId,
        location: frame?.source?.path ? { path: frame.source.path, line: frame.line } : prev.location,
        variables,
      }));
      if (frame?.source?.path) {
        const name = frame.source.path.split('/').pop() || frame.source.path;
        await openFile(frame.source.path, name);
        requestAnimationFrame(() =>
          window.dispatchEvent(
            new CustomEvent('spid3r:reveal', {
              detail: { path: frame.source!.path!, line: frame.line, column: Math.max(1, frame.column || 1) },
            })
          )
        );
      }
    },
    [loadFrameVariables, openFile]
  );

  const evaluateDebugExpr = useCallback(async (expr: string) => {
    const client = dapRef.current;
    if (!client) return;
    try {
      const res = await client.evaluate(expr, debugStateRef.current.activeFrameId ?? undefined);
      setDebugState((prev) => ({
        ...prev,
        watchLog: [{ expr, result: res.result ?? String(res) }, ...prev.watchLog].slice(0, 30),
      }));
    } catch (err) {
      setDebugState((prev) => ({
        ...prev,
        watchLog: [{ expr, result: (err as Error).message, isError: true }, ...prev.watchLog].slice(0, 30),
      }));
    }
  }, []);

  const toggleBreakpoint = useCallback(
    (path: string, line: number) => {
      setBreakpoints((prev) => {
        const cur = prev[path] || [];
        const exists = cur.includes(line);
        const nextLines = exists ? cur.filter((l) => l !== line) : [...cur, line].sort((a, b) => a - b);
        const nextMap = { ...prev };
        if (nextLines.length) nextMap[path] = nextLines;
        else delete nextMap[path];
        if (dapRef.current) {
          void dapRef.current.setBreakpoints(toAbsWorkspacePath(path), nextLines).catch(() => {});
        }
        return nextMap;
      });
    },
    [toAbsWorkspacePath]
  );

  const removeBreakpoint = useCallback(
    (path: string, line: number) => {
      setBreakpoints((prev) => {
        const cur = prev[path] || [];
        const nextLines = cur.filter((l) => l !== line);
        const nextMap = { ...prev };
        if (nextLines.length) nextMap[path] = nextLines;
        else delete nextMap[path];
        if (dapRef.current) {
          void dapRef.current.setBreakpoints(toAbsWorkspacePath(path), nextLines).catch(() => {});
        }
        return nextMap;
      });
    },
    [toAbsWorkspacePath]
  );

  const jumpBreakpoint = useCallback(
    async (path: string, line: number) => {
      const name = path.split('/').pop() || path;
      await openFile(path, name);
      requestAnimationFrame(() =>
        window.dispatchEvent(new CustomEvent('spid3r:reveal', { detail: { path, line, column: 1 } }))
      );
    },
    [openFile]
  );

  const toggleTerminal = useCallback(() => {
    if (stateRef.current.panelVisible && stateRef.current.panelTab === 'terminal') {
      dispatch({ type: 'setPanelVisible', visible: false });
    } else {
      dispatch({ type: 'setPanelVisible', visible: true });
      dispatch({ type: 'setPanelTab', tab: 'terminal' });
    }
  }, []);

  const createNewTerminal = useCallback(() => {
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'terminal' });
    requestAnimationFrame(() => window.dispatchEvent(new Event('spid3r:terminal-new')));
  }, []);

  const stepProblem = useCallback(
    async (dir: -1 | 1) => {
      const all = Object.entries(stateRef.current.diagnostics).flatMap(([path, list]) =>
        list.map((d) => ({ ...d, path }))
      );
      if (all.length === 0) {
        toast('No problems in workspace.', 'info');
        return;
      }
      const next =
        problemIndexRef.current < 0
          ? dir > 0
            ? 0
            : all.length - 1
          : (problemIndexRef.current + dir + all.length) % all.length;
      problemIndexRef.current = next;
      const target = all[next];
      const name = target.path.split('/').pop() || target.path;
      await openFile(target.path, name);
      dispatch({ type: 'setPanelVisible', visible: true });
      dispatch({ type: 'setPanelTab', tab: 'problems' });
      requestAnimationFrame(() =>
        window.dispatchEvent(
          new CustomEvent('spid3r:reveal', { detail: { path: target.path, line: target.line, column: target.col } })
        )
      );
    },
    [openFile, toast]
  );

  const runTests = useCallback(
    async (filter?: string) => {
      setTestState({ running: true, summary: 'Running tests…', cases: [] });
      dispatch({ type: 'setPanelVisible', visible: true });
      dispatch({ type: 'setPanelTab', tab: 'output' });
      const cmdLabel = `spid3r test${filter ? ` --filter ${filter}` : ''}`;
      pushOutput([{ kind: 'command', text: cmdLabel, channel: 'run' }]);
      try {
        const res = await api.exec({ action: 'test', extra: filter ? ['--filter', filter] : [] });
        const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
        const cases: TestCaseResult[] = [];
        for (const line of raw.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean) continue;
          const passM = /^(?:PASS|✓|\[\s*OK\s*\]|ok)\s+(.+)$/i.exec(clean);
          if (passM) {
            cases.push({ name: passM[1].trim(), ok: true });
            continue;
          }
          const failM = /^(?:FAIL|✕|✗|\[\s*FAIL\s*\]|FAILED)\s+(.+)$/i.exec(clean);
          if (failM) {
            cases.push({ name: failM[1].trim(), ok: false, detail: clean });
          }
        }
        pushOutput([{ kind: res.code === 0 ? 'success' : 'error', text: raw || `exit ${res.code}`, channel: 'run' }]);
        const passed = cases.filter((c) => c.ok).length;
        const failed = cases.filter((c) => !c.ok).length;
        const summary =
          cases.length > 0
            ? `${passed} passed, ${failed} failed (exit ${res.code})`
            : raw.split(/\r?\n/).find((l) => l.trim()) || `Tests exited with code ${res.code}`;
        setTestState({ running: false, summary, cases });
        toast(res.code === 0 ? 'Tests finished' : 'Tests reported failures', res.code === 0 ? 'success' : 'warning');
      } catch (err) {
        const msg = (err as Error).message;
        pushOutput([{ kind: 'error', text: msg, channel: 'run' }]);
        setTestState({ running: false, summary: `Test runner error: ${msg}`, cases: [] });
        toast(`Test run failed: ${msg}`, 'error');
      }
    },
    [pushOutput, toast]
  );

  // ------------------------------------------------------------ outline

  useEffect(() => {
    const tab = state.tabs.find((t) => t.path === state.activePath);
    if (!tab || !isSpid3rSource(tab.path) || state.lspStatus !== 'ready') {
      setOutline([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      const syms = await lspRef.current?.documentSymbols(pathToUri(tab.path));
      if (cancelled || !syms) return;
      const flat: Array<{ name: string; kind: number; line: number; depth: number }> = [];
      const walk = (items: any[], depth: number) => {
        for (const s of items) {
          flat.push({ name: s.name, kind: s.kind, line: (s.selectionRange || s.range).start.line + 1, depth });
          if (s.children) walk(s.children, depth + 1);
        }
      };
      walk(syms as any[], 0);
      setOutline(flat);
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [state.activePath, state.tabs, state.lspStatus]);

  // ------------------------------------------------------------ ecosystem

  const refreshWorkspaceTree = useCallback(async () => {
    try {
      window.dispatchEvent(new Event('spid3r:fs-changed'));
      const eco = await api.ecosystemStatus().catch(() => null);
      if (eco) setEcoProjects(eco.projects);
    } catch (err) {
      toast(`Could not refresh workspace: ${(err as Error).message}`, 'error');
    }
  }, [toast]);

  const openPreviewTab = useCallback((preferred?: 'web' | 'mobile-preview') => {
    const eco = stateRef.current.ecosystem;
    const target: 'web' | 'mobile-preview' =
      preferred ||
      (eco.webServerUrl
        ? 'web'
        : eco.mobilePreviewUrl
          ? 'mobile-preview'
          : eco.mode === 'mobile' || eco.mode === 'native'
            ? 'mobile-preview'
            : 'web');
    const path = target === 'mobile-preview' ? PREVIEW_TAB_MOBILE : PREVIEW_TAB_WEB;
    const name = target === 'mobile-preview' ? 'Preview: Mobile' : 'Preview: Website';
    dispatch({
      type: 'openTab',
      tab: {
        path,
        name,
        content: '',
        savedContent: '',
        language: 'plaintext',
        kind: 'preview',
        previewTarget: target,
      },
    });
  }, []);

  const switchPreviewTarget = useCallback(
    (from: 'web' | 'mobile-preview', to: 'web' | 'mobile-preview') => {
      if (from === to) return;
      const oldPath = from === 'mobile-preview' ? PREVIEW_TAB_MOBILE : PREVIEW_TAB_WEB;
      const newPath = to === 'mobile-preview' ? PREVIEW_TAB_MOBILE : PREVIEW_TAB_WEB;
      const wasSplit = stateRef.current.splitPath === oldPath;
      dispatch({ type: 'closeTab', path: oldPath });
      openPreviewTab(to);
      if (wasSplit) dispatch({ type: 'setSplitPath', path: newPath });
    },
    [openPreviewTab]
  );

  const applyEcosystemSwitch = useCallback(
    async (res: EcosystemSwitchResponse, restoreSaved = false) => {
      // Read the target project's saved session BEFORE resetWorkspace changes
      // the active slug; otherwise the persist effect can overwrite it with
      // the reset state mid-switch.
      const savedProj = restoreSaved ? loadProjectSession(res.project.slug) : null;
      switchingWorkspaceRef.current = true;
      try {
        for (const tab of stateRef.current.tabs) {
          if (isSpid3rSource(tab.path)) lspRef.current?.closeDocument(pathToUri(tab.path));
        }
        dispatch({
          type: 'resetWorkspace',
          rootPath: res.workspace,
          mode: res.project.mode,
          projectName: res.project.name,
          slug: res.project.slug,
          isExternal: Boolean(res.project.isExternal),
        });
        lspRef.current?.restart(wsUrl('/lsp'));
        aiRef.current?.reconnect();
        window.dispatchEvent(
          new CustomEvent('spid3r:workspace-switched', { detail: { rootPath: res.workspace, slug: res.project.slug } })
        );

        const treeRes = await api.listDir('.');
        const toNode = (e: { name: string; path: string; isDir: boolean }) => ({
          name: e.name,
          path: e.path,
          isDir: e.isDir,
          children: e.isDir ? [] : undefined,
          expanded: false,
        });
        dispatch({ type: 'setTree', tree: treeRes.items.map(toNode), rootPath: res.workspace });

        const desiredTabs =
          savedProj && Array.isArray(savedProj.tabs) && savedProj.tabs.length > 0 ? savedProj.tabs : res.openFiles;
        let openedCount = 0;
        const openedPaths: string[] = [];

        for (const rel of desiredTabs) {
          if (isPreviewTab(rel)) continue;
          try {
            const tab = await loadTabFromPath(rel);
            openedCount += 1;
            openedPaths.push(rel);
            dispatch({ type: 'openTab', tab });
            if (isSpid3rSource(rel)) {
              setTimeout(() => lspRef.current?.openDocument(pathToUri(rel), tab.content), 350);
            }
          } catch {
            /* skip missing optional file */
          }
        }
        if (openedCount === 0 && desiredTabs !== res.openFiles) {
          for (const rel of res.openFiles) {
            try {
              const tab = await loadTabFromPath(rel);
              openedPaths.push(rel);
              dispatch({ type: 'openTab', tab });
              if (isSpid3rSource(rel)) {
                setTimeout(() => lspRef.current?.openDocument(pathToUri(rel), tab.content), 350);
              }
            } catch {
              /* skip missing optional file */
            }
          }
        }
        const nextActive =
          savedProj?.activePath && openedPaths.includes(savedProj.activePath)
            ? savedProj.activePath
            : res.activeFile ?? openedPaths[0] ?? null;
        if (nextActive) dispatch({ type: 'activateTab', path: nextActive });
        if (savedProj?.splitPath && openedPaths.includes(savedProj.splitPath) && savedProj.splitPath !== nextActive) {
          dispatch({ type: 'setSplitPath', path: savedProj.splitPath });
        }

        const eco = await api.ecosystemStatus().catch(() => null);
        if (eco) {
          setEcoProjects(eco.projects);
          setEcoRecentFolders(eco.recentFolders ?? []);
        }

        if (savedProj?.sidebarView) {
          dispatch({ type: 'setSidebarView', view: savedProj.sidebarView });
        } else if (
          res.project.mode === 'mobile' ||
          res.project.mode === 'native' ||
          res.project.mode === 'web' ||
          res.project.mode === 'combined'
        ) {
          dispatch({ type: 'setSidebarView', view: 'ecosystem' });
        } else {
          dispatch({ type: 'setSidebarView', view: 'explorer' });
        }
        try {
          window.localStorage.setItem('spid3r.ide.wizardDone', '1');
        } catch {
          /* ignore */
        }
        setWizardOpen(false);
        toast(
          res.project.isExternal
            ? `Opened folder ${res.project.name}`
            : `Opened ${res.project.name} (${res.project.mode})`,
          'success'
        );
      } finally {
        switchingWorkspaceRef.current = false;
        // Re-run the persist effect now that the final state has settled.
        setSessionEpoch((e) => e + 1);
      }
    },
    [toast]
  );

  const confirmUnsavedBeforeSwitch = useCallback(
    (actionLabel: string, proceed: () => Promise<void>) => {
      const dirtyTabs = stateRef.current.tabs.filter((t) => isDirty(t));
      if (dirtyTabs.length === 0) {
        void proceed();
        return;
      }
      setConfirmDialog({
        title: `Save ${dirtyTabs.length} unsaved file${dirtyTabs.length === 1 ? '' : 's'} before ${actionLabel}?`,
        message: 'Switching workspaces will replace the open tabs in this window.',
        items: dirtyTabs.map((t) => t.path),
        actions: [
          {
            label: 'Save All & Switch',
            variant: 'primary',
            onClick: async () => {
              setConfirmDialog(null);
              try {
                for (const t of dirtyTabs) {
                  await api.writeFile(t.path, t.content);
                  dispatch({ type: 'markSaved', path: t.path, content: t.content });
                }
                await proceed();
              } catch (err) {
                toast(`Save failed: ${(err as Error).message}`, 'error');
              }
            },
          },
          {
            label: 'Discard & Switch',
            variant: 'danger',
            onClick: async () => {
              setConfirmDialog(null);
              await proceed();
            },
          },
          { label: 'Cancel', variant: 'secondary', onClick: () => setConfirmDialog(null) },
        ],
      });
    },
    [toast]
  );

  const handleCreateEcosystem = useCallback(
    async (mode: EcosystemMode, name: string) => {
      const runCreate = async () => {
        setEcoBusy(true);
        try {
          const res = await api.ecosystemCreate({ mode, name });
          await applyEcosystemSwitch(res);
        } catch (err) {
          toast(`Could not create project: ${(err as Error).message}`, 'error');
        } finally {
          setEcoBusy(false);
        }
      };
      confirmUnsavedBeforeSwitch('creating project', runCreate);
    },
    [applyEcosystemSwitch, confirmUnsavedBeforeSwitch, toast]
  );

  const handleSelectEcosystem = useCallback(
    async (slug: string) => {
      const runSelect = async () => {
        setEcoBusy(true);
        try {
          const res = await api.ecosystemSelect({ slug });
          await applyEcosystemSwitch(res, true);
        } catch (err) {
          toast(`Could not switch project: ${(err as Error).message}`, 'error');
        } finally {
          setEcoBusy(false);
        }
      };
      confirmUnsavedBeforeSwitch('switching project', runSelect);
    },
    [applyEcosystemSwitch, confirmUnsavedBeforeSwitch, toast]
  );

  const handleDeleteEcosystem = useCallback(
    async (slug: string) => {
      const deletingActive = stateRef.current.ecosystem.slug === slug;
      const runDelete = async () => {
        setEcoBusy(true);
        try {
          const res = await api.ecosystemDelete(slug);
          if (res.switchedToDefault && res.workspace && res.project) {
            await applyEcosystemSwitch({
              ok: true,
              workspace: res.workspace,
              project: res.project,
              openFiles: res.openFiles || [],
              activeFile: res.activeFile ?? null,
            });
          } else if (res.projects) {
            setEcoProjects(res.projects);
          }
          toast(`Deleted project "${slug}"`, 'info');
        } catch (err) {
          toast(`Delete failed: ${(err as Error).message}`, 'error');
        } finally {
          setEcoBusy(false);
        }
      };
      if (deletingActive) {
        confirmUnsavedBeforeSwitch('deleting active project', runDelete);
      } else {
        await runDelete();
      }
    },
    [applyEcosystemSwitch, confirmUnsavedBeforeSwitch, toast]
  );

  const handleRenameEcosystem = useCallback(
    async (slug: string, newName: string) => {
      setEcoBusy(true);
      try {
        const res = await api.ecosystemRename({ slug, newName });
        setEcoProjects(res.projects);
        if (res.renamedActive) {
          dispatch({
            type: 'setEcosystem',
            patch: { projectName: res.project.name, slug: res.project.slug },
          });
          dispatch({
            type: 'setInfo',
            version: stateRef.current.spid3rVersion,
            available: stateRef.current.spid3rAvailable,
            rootPath: res.workspace,
          });
          window.dispatchEvent(new Event('spid3r:fs-changed'));
        }
        toast(`Renamed project to "${res.project.name}"`, 'success');
      } catch (err) {
        toast(`Rename failed: ${(err as Error).message}`, 'error');
      } finally {
        setEcoBusy(false);
      }
    },
    [toast]
  );

  const refreshEcoProjects = useCallback(async () => {
    const eco = await api.ecosystemStatus().catch(() => null);
    if (eco) {
      setEcoProjects(eco.projects);
      setEcoRecentFolders(eco.recentFolders ?? []);
    }
  }, []);

  const handlePickerOpenProject = useCallback(
    async (slug: string) => {
      const runOpen = async () => {
        setEcoBusy(true);
        try {
          const res = await api.ecosystemSelect({ slug });
          await applyEcosystemSwitch(res, true);
          setProjectPickerOpen(false);
        } catch (err) {
          toast(`Could not open project: ${(err as Error).message}`, 'error');
        } finally {
          setEcoBusy(false);
        }
      };
      confirmUnsavedBeforeSwitch('switching project', runOpen);
    },
    [applyEcosystemSwitch, confirmUnsavedBeforeSwitch, toast]
  );

  /**
   * Opens any folder from the computer as the active workspace (VS Code style).
   * The bridge validates the path, detects Spid3r metadata when present, and
   * every workspace-scoped surface follows the new root through applyEcosystemSwitch.
   */
  const handlePickerOpenFolder = useCallback(
    async (folderPath: string) => {
      const runOpen = async () => {
        setEcoBusy(true);
        try {
          const res = await api.ecosystemOpenFolder(folderPath);
          await applyEcosystemSwitch(res, true);
          setProjectPickerOpen(false);
        } catch (err) {
          toast(`Could not open folder: ${(err as Error).message}`, 'error');
        } finally {
          setEcoBusy(false);
        }
      };
      confirmUnsavedBeforeSwitch('opening folder', runOpen);
    },
    [applyEcosystemSwitch, confirmUnsavedBeforeSwitch, toast]
  );

  useEffect(() => {
    if (state.sidebarVisible && state.sidebarView === 'search') {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [state.sidebarVisible, state.sidebarView]);

  useEffect(() => {
    // A workspace switch must not leave results from the previous workspace on
    // screen: clear immediately and re-run the query against the new root.
    setContentMatches([]);
    setSearchTruncated(false);
    setSearchError(null);
    if (!state.sidebarVisible || state.sidebarView !== 'search') return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchBusy(false);
      return;
    }
    let cancelled = false;
    setSearchBusy(true);
    setSearchError(null);
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.search(q, {
          caseSensitive: searchCase,
          wholeWord: searchWord,
          regex: searchRegex,
          include: searchInclude.trim() || undefined,
          exclude: searchExclude.trim() || undefined,
        });
        if (!cancelled) {
          setContentMatches(res.matches);
          setSearchTruncated(Boolean(res.truncated));
          setSearchError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setContentMatches([]);
          setSearchTruncated(false);
          setSearchError((err as Error).message);
        }
      } finally {
        if (!cancelled) setSearchBusy(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    searchQuery,
    searchCase,
    searchWord,
    searchRegex,
    searchInclude,
    searchExclude,
    state.sidebarVisible,
    state.sidebarView,
    state.rootPath,
  ]);

  const executeReplaceAll = useCallback(async () => {
    const q = searchQuery.trim();
    if (!q) return;
    setReplaceBusy(true);
    try {
      const res = await api.replace({
        query: q,
        replacement: replaceQuery,
        caseSensitive: searchCase,
        wholeWord: searchWord,
        regex: searchRegex,
        include: searchInclude.trim() || undefined,
        exclude: searchExclude.trim() || undefined,
      });
      for (const relPath of res.updatedPaths) {
        const open = stateRef.current.tabs.find((t) => t.path === relPath);
        if (open) {
          const fresh = await api.readFile(relPath);
          dispatch({ type: 'markSaved', path: relPath, content: fresh.content });
          const model = monaco.editor.getModels().find((m) => m.uri.toString() === pathToUri(relPath));
          if (model && model.getValue() !== fresh.content) {
            model.setValue(fresh.content);
          }
          if (isSpid3rSource(relPath)) lspRef.current?.changeDocument(pathToUri(relPath), fresh.content);
        }
      }
      window.dispatchEvent(new Event('spid3r:fs-changed'));
      const refreshed = await api.search(q, {
        caseSensitive: searchCase,
        wholeWord: searchWord,
        regex: searchRegex,
        include: searchInclude.trim() || undefined,
        exclude: searchExclude.trim() || undefined,
      });
      setContentMatches(refreshed.matches);
      setSearchTruncated(Boolean(refreshed.truncated));
      toast(`Replaced ${res.replacements} occurrence(s) in ${res.filesChanged} file(s)`, 'success');
    } catch (err) {
      toast(`Replace failed: ${(err as Error).message}`, 'error');
    } finally {
      setReplaceBusy(false);
    }
  }, [searchQuery, replaceQuery, searchCase, searchWord, searchRegex, searchInclude, searchExclude, toast]);

  const requestReplaceAll = useCallback(() => {
    const q = searchQuery.trim();
    if (!q || contentMatches.length === 0) return;
    const targetFiles = [...new Set(contentMatches.map((m) => m.path))];
    setConfirmDialog({
      title: `Replace ${contentMatches.length}+ occurrences?`,
      message: `Replace "${q}" with "${replaceQuery}" across ${targetFiles.length} file(s)?`,
      items: targetFiles.slice(0, 12),
      actions: [
        {
          label: 'Replace All',
          variant: 'primary',
          onClick: async () => {
            setConfirmDialog(null);
            await executeReplaceAll();
          },
        },
        { label: 'Cancel', variant: 'secondary', onClick: () => setConfirmDialog(null) },
      ],
    });
  }, [searchQuery, replaceQuery, contentMatches, executeReplaceAll]);

  useEffect(() => {
    if (!manageOpen) return;
    const onDown = (e: MouseEvent) => {
      if (manageRef.current && !manageRef.current.contains(e.target as Node)) setManageOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setManageOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [manageOpen]);

  const editorAction = useCallback((id: string) => {
    window.dispatchEvent(new CustomEvent('spid3r:editor-action', { detail: { id } }));
  }, []);

  // ------------------------------------------------------------ keyboard

  const openFolderPrompt = useCallback(
    (tab: OpenProjectTab = 'workspace') => {
      closeAllModals();
      void refreshEcoProjects();
      setProjectPickerTab(tab);
      setProjectPickerOpen(true);
    },
    [closeAllModals, refreshEcoProjects]
  );

  const hasOpenModal = Boolean(
    palette ||
      setupOpen ||
      providersOpen ||
      storageHubOpen ||
      toolchainOpen ||
      shortcutsOpen ||
      settingsOpen ||
      inputModal ||
      projectPickerOpen ||
      wizardOpen ||
      aboutOpen ||
      diffRequest ||
      confirmDialog
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (aboutOpen || notificationsOpen)) {
        e.preventDefault();
        setAboutOpen(false);
        setNotificationsOpen(false);
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const target = e.target as HTMLElement | null;
      const insideMonaco = Boolean(target?.closest('.monaco-editor'));
      const isFormInput =
        !insideMonaco &&
        Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable));

      if (mod && e.shiftKey && !e.altKey && key === 'p') {
        e.preventDefault();
        openPalette('commands');
      } else if (mod && !e.shiftKey && !e.altKey && key === 'p') {
        e.preventDefault();
        openPalette('files');
      } else if (mod && e.shiftKey && !e.altKey && key === 't') {
        e.preventDefault();
        void reopenClosedTab();
      } else if (mod && !e.shiftKey && !e.altKey && e.key === 'Tab') {
        e.preventDefault();
        const tabs = stateRef.current.tabs;
        if (tabs.length > 1) {
          const curIdx = tabs.findIndex((t) => t.path === stateRef.current.activePath);
          const next = tabs[(curIdx + 1) % tabs.length];
          if (next) dispatch({ type: 'activateTab', path: next.path });
        }
      } else if (mod && e.shiftKey && !e.altKey && e.key === 'Tab') {
        e.preventDefault();
        const tabs = stateRef.current.tabs;
        if (tabs.length > 1) {
          const curIdx = tabs.findIndex((t) => t.path === stateRef.current.activePath);
          const prev = tabs[(curIdx - 1 + tabs.length) % tabs.length];
          if (prev) dispatch({ type: 'activateTab', path: prev.path });
        }
      } else if (mod && !e.shiftKey && !e.altKey && key === 'o') {
        e.preventDefault();
        openPalette('files');
      } else if (mod && e.shiftKey && !e.altKey && key === 's') {
        e.preventDefault();
        openSaveAsModal();
      } else if (mod && !e.shiftKey && !e.altKey && key === ',') {
        e.preventDefault();
        openSettings();
      } else if (e.altKey && !mod && !e.shiftKey && key === 'z') {
        e.preventDefault();
        setSettings((prev) => {
          const nextWrap = prev.wordWrap === 'on' ? 'off' : 'on';
          toast(`Word Wrap: ${nextWrap}`, 'info');
          return { ...prev, wordWrap: nextWrap };
        });
      } else if (mod && !e.shiftKey && !e.altKey && key === 's') {
        e.preventDefault();
        void saveActive();
      } else if (hasOpenModal || isFormInput) {
        return;
      } else if (mod && e.shiftKey && !e.altKey && key === 'e') {
        e.preventDefault();
        dispatch({ type: 'setSidebarView', view: 'explorer' });
      } else if (mod && e.shiftKey && !e.altKey && key === 'f') {
        e.preventDefault();
        dispatch({ type: 'setSidebarView', view: 'search' });
      } else if (mod && e.shiftKey && !e.altKey && key === 'g') {
        e.preventDefault();
        dispatch({ type: 'setSidebarView', view: 'git' });
        void refreshGitStatus();
      } else if (mod && e.shiftKey && !e.altKey && key === 'd') {
        e.preventDefault();
        dispatch({ type: 'setSidebarView', view: 'run' });
      } else if (mod && e.shiftKey && !e.altKey && key === 'm') {
        e.preventDefault();
        dispatch({ type: 'setPanelTab', tab: 'problems' });
      } else if (mod && e.shiftKey && !e.altKey && key === 'b') {
        e.preventDefault();
        void buildNative();
      } else if (mod && e.altKey && !e.shiftKey && key === 'i') {
        e.preventDefault();
        dispatch({ type: 'setAiChatVisible', visible: !stateRef.current.aiChatVisible });
      } else if (mod && e.altKey && !e.shiftKey && key === 'n') {
        e.preventDefault();
        openWizard();
      } else if (mod && !e.shiftKey && !e.altKey && key === 'j') {
        e.preventDefault();
        dispatch({ type: 'togglePanel' });
      } else if (mod && !e.shiftKey && !e.altKey && key === 'b') {
        e.preventDefault();
        dispatch({ type: 'toggleSidebar' });
      } else if (mod && e.code === 'Backquote') {
        e.preventDefault();
        toggleTerminal();
      } else if (e.key === 'F8' && !mod && !e.altKey) {
        e.preventDefault();
        void stepProblem(e.shiftKey ? -1 : 1);
      } else if (e.key === 'F10' && !mod && !e.shiftKey && !e.altKey && debugStateRef.current.status === 'paused') {
        e.preventDefault();
        debugStepOver();
      } else if (e.key === 'F11' && !mod && !e.shiftKey && !e.altKey && debugStateRef.current.status === 'paused') {
        e.preventDefault();
        debugStepInto();
      } else if (e.key === 'F11' && !mod && e.shiftKey && !e.altKey && debugStateRef.current.status === 'paused') {
        e.preventDefault();
        debugStepOut();
      } else if (e.key === 'F5' && !e.shiftKey && !e.altKey && !mod) {
        e.preventDefault();
        if (debugStateRef.current.status === 'paused') debugContinue();
        else void runActive();
      } else if (e.key === 'F5' && e.shiftKey && !e.altKey && !mod) {
        e.preventDefault();
        if (debugStateRef.current.status !== 'idle') stopDebug();
        else stopRun();
      } else if (!insideMonaco && stateRef.current.activePath) {
        if (mod && !e.shiftKey && !e.altKey && key === 'g') {
          e.preventDefault();
          editorAction('editor.action.gotoLine');
        } else if (mod && e.shiftKey && !e.altKey && key === 'o') {
          e.preventDefault();
          editorAction('editor.action.quickOutline');
        } else if (e.key === 'F12' && !mod && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          editorAction('editor.action.revealDefinition');
        } else if (mod && !e.shiftKey && !e.altKey && key === 'f') {
          e.preventDefault();
          editorAction('actions.find');
        } else if (mod && !e.shiftKey && !e.altKey && key === 'h') {
          e.preventDefault();
          editorAction('editor.action.startFindReplaceAction');
        } else if (e.shiftKey && e.altKey && !mod && key === 'f') {
          e.preventDefault();
          void formatActive();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    hasOpenModal,
    aboutOpen,
    notificationsOpen,
    saveActive,
    runActive,
    stopRun,
    buildNative,
    formatActive,
    editorAction,
    openPalette,
    openWizard,
    openSettings,
    openSaveAsModal,
    refreshGitStatus,
    toast,
    reopenClosedTab,
    toggleTerminal,
    stepProblem,
    debugContinue,
    debugStepOver,
    debugStepInto,
    debugStepOut,
    stopDebug,
  ]);

  // ------------------------------------------------------------ commands

  const triggerExplorerCreate = useCallback((kind: 'file' | 'folder') => {
    const needsSwitch = !stateRef.current.sidebarVisible || stateRef.current.sidebarView !== 'explorer';
    if (needsSwitch) {
      dispatch({ type: 'setSidebarView', view: 'explorer' });
      dispatch({ type: 'setSidebarVisible', visible: true });
    }
    const eventName = kind === 'file' ? 'spid3r:explorer-new-file' : 'spid3r:explorer-new-folder';
    if (needsSwitch) {
      setTimeout(() => window.dispatchEvent(new Event(eventName)), 60);
    } else {
      window.dispatchEvent(new Event(eventName));
    }
  }, []);

  const commands: Command[] = useMemo(
    () => [
      {
        id: 'ecosystem.wizard',
        title: 'File: New Ecosystem Project…',
        group: 'File',
        detail: 'Ctrl+Alt+N',
        run: openWizard,
      },
      {
        id: 'ecosystem.storageHub',
        title: 'Spid3r: Storage, AI Models & SDK Hub',
        group: 'Ecosystem',
        run: () => openStorageHub('storage'),
      },
      {
        id: 'ecosystem.toolchain',
        title: 'Spid3r: Install / Configure Spid3r Language Toolchain',
        group: 'Ecosystem',
        run: openToolchain,
      },
      {
        id: 'file.newFile',
        title: 'File: New File',
        group: 'File',
        run: () => triggerExplorerCreate('file'),
      },
      {
        id: 'file.newFolder',
        title: 'File: New Folder',
        group: 'File',
        run: () => triggerExplorerCreate('folder'),
      },
      {
        id: 'file.openFile',
        title: 'File: Open File…',
        group: 'File',
        detail: 'Ctrl+O',
        run: () => openPalette('files'),
      },
      {
        id: 'file.openFolder',
        title: 'File: Open Project Folder…',
        group: 'File',
        run: () => openFolderPrompt('workspace'),
      },
      {
        id: 'file.openFolderBrowse',
        title: 'File: Open Folder on Computer…',
        group: 'File',
        run: () => openFolderPrompt('browse'),
      },
      {
        id: 'file.openRecent',
        title: 'File: Open Recent…',
        group: 'File',
        run: () => openPalette('commands', 'Recent:'),
      },
      ...recentFiles.map((relPath, idx) => ({
        id: `recent.${idx}.${relPath}`,
        title: `Recent: ${relPath}`,
        group: 'Recent',
        run: () => {
          const name = relPath.split('/').pop() || relPath;
          void openFile(relPath, name);
        },
      })),
      { id: 'file.save', title: 'File: Save', group: 'File', detail: 'Ctrl+S', run: () => void saveActive() },
      { id: 'file.saveAs', title: 'File: Save As…', group: 'File', detail: 'Ctrl+Shift+S', run: openSaveAsModal },
      { id: 'file.saveAll', title: 'File: Save All', group: 'File', run: () => void saveAll() },
      {
        id: 'file.toggleAutoSave',
        title: 'File: Toggle Auto Save',
        group: 'File',
        run: () => {
          setSettings((prev) => {
            const nextAuto = prev.autoSave === 'afterDelay' ? 'off' : 'afterDelay';
            toast(`Auto Save: ${nextAuto === 'afterDelay' ? 'on' : 'off'}`, 'info');
            return { ...prev, autoSave: nextAuto };
          });
        },
      },
      {
        id: 'file.close',
        title: 'File: Close Editor',
        group: 'File',
        run: () => {
          const p = stateRef.current.activePath;
          if (p) closeTabSafe(p);
        },
      },
      {
        id: 'file.closeOthers',
        title: 'File: Close Others',
        group: 'File',
        run: () => {
          const p = stateRef.current.activePath;
          if (p) closeOthers(p);
        },
      },
      {
        id: 'file.closeLeft',
        title: 'File: Close to the Left',
        group: 'File',
        run: () => {
          const p = stateRef.current.activePath;
          if (p) closeLeft(p);
        },
      },
      {
        id: 'file.closeRight',
        title: 'File: Close to the Right',
        group: 'File',
        run: () => {
          const p = stateRef.current.activePath;
          if (p) closeRight(p);
        },
      },
      {
        id: 'file.closeSaved',
        title: 'File: Close Saved',
        group: 'File',
        run: closeSaved,
      },
      {
        id: 'file.closeAll',
        title: 'File: Close All',
        group: 'File',
        run: closeAllTabs,
      },
      {
        id: 'file.reopenClosed',
        title: 'File: Reopen Closed Editor',
        group: 'File',
        detail: 'Ctrl+Shift+T',
        run: () => void reopenClosedTab(),
      },
      { id: 'edit.undo', title: 'Edit: Undo', group: 'Edit', detail: 'Ctrl+Z', run: () => editorAction('undo') },
      { id: 'edit.redo', title: 'Edit: Redo', group: 'Edit', detail: 'Ctrl+Y', run: () => editorAction('redo') },
      {
        id: 'edit.cut',
        title: 'Edit: Cut',
        group: 'Edit',
        detail: 'Ctrl+X',
        run: () => editorAction('editor.action.clipboardCutAction'),
      },
      {
        id: 'edit.copy',
        title: 'Edit: Copy',
        group: 'Edit',
        detail: 'Ctrl+C',
        run: () => editorAction('editor.action.clipboardCopyAction'),
      },
      {
        id: 'edit.paste',
        title: 'Edit: Paste',
        group: 'Edit',
        detail: 'Ctrl+V',
        run: () => editorAction('editor.action.clipboardPasteAction'),
      },
      { id: 'edit.find', title: 'Edit: Find', group: 'Edit', detail: 'Ctrl+F', run: () => editorAction('actions.find') },
      {
        id: 'edit.replace',
        title: 'Edit: Replace',
        group: 'Edit',
        detail: 'Ctrl+H',
        run: () => editorAction('editor.action.startFindReplaceAction'),
      },
      {
        id: 'edit.comment',
        title: 'Edit: Toggle Line Comment',
        group: 'Edit',
        detail: 'Ctrl+/',
        run: () => editorAction('editor.action.commentLine'),
      },
      {
        id: 'format.document',
        title: 'Format Document',
        group: 'Editor',
        detail: 'Shift+Alt+F',
        run: () => void formatActive(),
      },
      {
        id: 'selection.all',
        title: 'Selection: Select All',
        group: 'Selection',
        detail: 'Ctrl+A',
        run: () => editorAction('editor.action.selectAll'),
      },
      {
        id: 'selection.expand',
        title: 'Selection: Expand Selection',
        group: 'Selection',
        detail: 'Shift+Alt+Right',
        run: () => editorAction('editor.action.smartSelect.expand'),
      },
      {
        id: 'selection.shrink',
        title: 'Selection: Shrink Selection',
        group: 'Selection',
        detail: 'Shift+Alt+Left',
        run: () => editorAction('editor.action.smartSelect.shrink'),
      },
      {
        id: 'selection.copyUp',
        title: 'Selection: Copy Line Up',
        group: 'Selection',
        detail: 'Shift+Alt+Up',
        run: () => editorAction('editor.action.copyLinesUpAction'),
      },
      {
        id: 'selection.copyDown',
        title: 'Selection: Copy Line Down',
        group: 'Selection',
        detail: 'Shift+Alt+Down',
        run: () => editorAction('editor.action.copyLinesDownAction'),
      },
      {
        id: 'selection.moveUp',
        title: 'Selection: Move Line Up',
        group: 'Selection',
        detail: 'Alt+Up',
        run: () => editorAction('editor.action.moveLinesUpAction'),
      },
      {
        id: 'selection.moveDown',
        title: 'Selection: Move Line Down',
        group: 'Selection',
        detail: 'Alt+Down',
        run: () => editorAction('editor.action.moveLinesDownAction'),
      },
      {
        id: 'selection.cursorAbove',
        title: 'Selection: Add Cursor Above',
        group: 'Selection',
        detail: 'Ctrl+Alt+Up',
        run: () => editorAction('editor.action.insertCursorAbove'),
      },
      {
        id: 'selection.cursorBelow',
        title: 'Selection: Add Cursor Below',
        group: 'Selection',
        detail: 'Ctrl+Alt+Down',
        run: () => editorAction('editor.action.insertCursorBelow'),
      },
      {
        id: 'go.file',
        title: 'Go: Go to File…',
        group: 'Go',
        detail: 'Ctrl+P',
        run: () => openPalette('files'),
      },
      {
        id: 'go.line',
        title: 'Go: Go to Line/Column…',
        group: 'Go',
        detail: 'Ctrl+G',
        run: () => editorAction('editor.action.gotoLine'),
      },
      {
        id: 'go.symbol',
        title: 'Go: Go to Symbol in Editor…',
        group: 'Go',
        detail: 'Ctrl+Shift+O',
        run: () => editorAction('editor.action.quickOutline'),
      },
      {
        id: 'go.definition',
        title: 'Go: Go to Definition',
        group: 'Go',
        detail: 'F12',
        run: () => editorAction('editor.action.revealDefinition'),
      },
      { id: 'run.file', title: 'Run: Run Current File', group: 'Run', detail: 'F5', run: () => void runActive() },
      { id: 'run.profile', title: 'Run: Profile Current File', group: 'Run', run: () => void runActive(true) },
      { id: 'run.coverage', title: 'Run: Measure Coverage', group: 'Run', run: () => void runCoverage() },
      {
        id: 'run.compare',
        title: 'Run: Compare All Engines (tree / vm / native)',
        group: 'Run',
        detail: 'timing table',
        run: () => void runComparison(),
      },
      { id: 'run.stop', title: 'Run: Stop', group: 'Run', detail: 'Shift+F5', run: stopRun },
      { id: 'run.debug', title: 'Spid3r: Start Debugging (DAP)', group: 'Spid3r', run: () => void debugActive() },
      {
        id: 'run.bytecode',
        title: 'Spid3r: Show Bytecode / Disassembly',
        group: 'Spid3r',
        run: () => {
          const p = stateRef.current.activePath;
          if (p) void loadBytecode(p);
        },
      },
      { id: 'build.native', title: 'Spid3r: Build Native Executable', group: 'Spid3r', detail: 'Ctrl+Shift+B', run: () => void buildNative() },
      { id: 'build.wasm', title: 'Spid3r: Bundle to WebAssembly', group: 'Spid3r', run: () => void bundleWasm() },
      {
        id: 'engine.tree',
        title: 'Engine: Use AST Interpreter (tree)',
        group: 'Engine',
        run: () => dispatch({ type: 'setEngine', engine: 'tree' }),
      },
      {
        id: 'engine.vm',
        title: 'Engine: Use Bytecode VM (vm)',
        group: 'Engine',
        run: () => dispatch({ type: 'setEngine', engine: 'vm' }),
      },
      {
        id: 'engine.native',
        title: 'Engine: Use Native AOT (native)',
        group: 'Engine',
        run: () => dispatch({ type: 'setEngine', engine: 'native' }),
      },
      {
        id: 'engine.jit',
        title: 'Engine: Cycle JIT Mode (off / auto / eager)',
        group: 'Engine',
        detail: 'vm only',
        run: () => {
          const order = ['off', 'auto', 'eager'] as const;
          const next = order[(order.indexOf(stateRef.current.jit) + 1) % order.length];
          dispatch({ type: 'setJit', jit: next });
        },
      },
      { id: 'ai.status', title: 'AI: Show Status and Models', group: 'AI', run: () => void aiShowStatus() },
      {
        id: 'ai.generate',
        title: 'AI: Generate Code for Selection',
        group: 'AI',
        detail: 'diff + approval',
        run: () => queueAi('generate', { instruction: '' }),
      },
      {
        id: 'ai.refactor',
        title: 'AI: Refactor Selection',
        group: 'AI',
        detail: 'diff + approval',
        run: () => queueAi('refactor', { instruction: '' }),
      },
      {
        id: 'ai.explain',
        title: 'AI: Explain Selection',
        group: 'AI',
        run: () => queueAi('explain', { question: '' }),
      },
      {
        id: 'ai.fix',
        title: 'AI: Explain Problems in Active File',
        group: 'AI',
        run: aiFixProblems,
      },
      {
        id: 'ai.project',
        title: 'AI: Show Project Index (what the model sees)',
        group: 'AI',
        run: () => void aiShowProject(),
      },
      {
        id: 'ai.perf',
        title: 'AI: Show Performance (threads, context, last request)',
        group: 'AI',
        run: () => void aiShowPerf(),
      },
      {
        id: 'ai.models',
        title: 'AI: Model Setup (download, verify, licences)',
        group: 'AI',
        run: () => openSetup(),
      },
      {
        id: 'ai.providers',
        title: 'AI: Custom API Providers (bring your own endpoint)',
        group: 'AI',
        detail: 'OpenAI-compatible',
        run: () => openProviders(),
      },
      {
        id: 'palette.commands',
        title: 'View: Show All Commands',
        group: 'View',
        detail: 'Ctrl+Shift+P',
        run: () => openPalette('commands'),
      },
      {
        id: 'view.explorer',
        title: 'View: Show Explorer',
        group: 'View',
        detail: 'Ctrl+Shift+E',
        run: () => dispatch({ type: 'setSidebarView', view: 'explorer' }),
      },
      {
        id: 'view.search',
        title: 'View: Show Search',
        group: 'View',
        detail: 'Ctrl+Shift+F',
        run: () => dispatch({ type: 'setSidebarView', view: 'search' }),
      },
      {
        id: 'view.git',
        title: 'View: Show Source Control (Git)',
        group: 'View',
        detail: 'Ctrl+Shift+G',
        run: () => {
          dispatch({ type: 'setSidebarView', view: 'git' });
          void refreshGitStatus();
        },
      },
      ...[2, 4, 8].map((sz) => ({
        id: `indent.spaces.${sz}`,
        title: `Indent: Indent Using Spaces (${sz})`,
        group: 'Editor',
        run: () => {
          setSettings((prev) => ({ ...prev, insertSpaces: true, tabSize: sz as 2 | 4 | 8 }));
          toast(`Indentation: Spaces ${sz}`, 'info');
        },
      })),
      ...[2, 4].map((sz) => ({
        id: `indent.tabs.${sz}`,
        title: `Indent: Indent Using Tabs (${sz})`,
        group: 'Editor',
        run: () => {
          setSettings((prev) => ({ ...prev, insertSpaces: false, tabSize: sz as 2 | 4 | 8 }));
          toast(`Indentation: Tab Size ${sz}`, 'info');
        },
      })),
      {
        id: 'encoding.utf8',
        title: 'Encoding: UTF-8 (Default Workspace Encoding)',
        group: 'Editor',
        run: () => toast('Workspace file encoding is UTF-8', 'info'),
      },
      ...[
        ['spid3r', 'Spid3r'],
        ['typescript', 'TypeScript'],
        ['javascript', 'JavaScript'],
        ['json', 'JSON'],
        ['html', 'HTML'],
        ['css', 'CSS'],
        ['markdown', 'Markdown'],
        ['plaintext', 'Plain Text'],
      ].map(([langId, langLabel]) => ({
        id: `language.${langId}`,
        title: `Language: Configure Mode -> ${langLabel}`,
        group: 'Editor',
        run: () => {
          const active = stateRef.current.activePath;
          if (!active || isPreviewTab(active)) return;
          setLanguageOverrides((prev) => ({ ...prev, [active]: langId }));
          toast(`Language mode set to ${langLabel}`, 'info');
        },
      })),
      {
        id: 'view.outline',
        title: 'View: Show Outline',
        group: 'View',
        run: () => dispatch({ type: 'setSidebarView', view: 'outline' }),
      },
      {
        id: 'view.run',
        title: 'View: Show Run and Debug',
        group: 'View',
        detail: 'Ctrl+Shift+D',
        run: () => dispatch({ type: 'setSidebarView', view: 'run' }),
      },
      {
        id: 'view.ecosystem',
        title: 'View: Show Spid3r Ecosystem',
        group: 'View',
        run: () => dispatch({ type: 'setSidebarView', view: 'ecosystem' }),
      },
      {
        id: 'view.problems',
        title: 'View: Show Problems',
        group: 'View',
        detail: 'Ctrl+Shift+M',
        run: () => dispatch({ type: 'setPanelTab', tab: 'problems' }),
      },
      {
        id: 'view.output',
        title: 'View: Show Output',
        group: 'View',
        run: () => dispatch({ type: 'setPanelTab', tab: 'output' }),
      },
      {
        id: 'view.terminal',
        title: 'View: Toggle Terminal',
        group: 'View',
        detail: 'Ctrl+`',
        run: toggleTerminal,
      },
      {
        id: 'terminal.new',
        title: 'Terminal: Create New Terminal',
        group: 'Terminal',
        run: createNewTerminal,
      },
      {
        id: 'view.preview',
        title: 'View: Open Live Preview Tab',
        group: 'View',
        run: () => openPreviewTab(),
      },
      {
        id: 'view.bytecode',
        title: 'View: Show Bytecode',
        group: 'View',
        run: () => dispatch({ type: 'setPanelTab', tab: 'bytecode' }),
      },
      {
        id: 'view.profile',
        title: 'View: Show Profile',
        group: 'View',
        run: () => dispatch({ type: 'setPanelTab', tab: 'profile' }),
      },
      {
        id: 'view.toggleSidebar',
        title: 'View: Toggle Primary Side Bar',
        group: 'View',
        detail: 'Ctrl+B',
        run: () => dispatch({ type: 'toggleSidebar' }),
      },
      {
        id: 'view.togglePanel',
        title: 'View: Toggle Panel',
        group: 'View',
        detail: 'Ctrl+J',
        run: () => dispatch({ type: 'togglePanel' }),
      },
      {
        id: 'view.toggleChat',
        title: 'View: Toggle Secondary Side Bar (Chat)',
        group: 'View',
        detail: 'Ctrl+Alt+I',
        run: () => dispatch({ type: 'setAiChatVisible', visible: !stateRef.current.aiChatVisible }),
      },
      {
        id: 'view.toggleFullscreen',
        title: 'View: Toggle Full Screen',
        group: 'View',
        detail: 'F11',
        run: () => {
          if (document.fullscreenElement) {
            void document.exitFullscreen?.().catch(() => {});
          } else {
            void document.documentElement.requestFullscreen?.().catch(() => {});
          }
        },
      },
      {
        id: 'lsp.restart',
        title: 'Language Server: Restart',
        group: 'Language',
        run: () => {
          const docs = stateRef.current.tabs
            .filter((t) => isSpid3rSource(t.path))
            .map((t) => ({ uri: pathToUri(t.path), text: t.content }));
          lspRef.current?.restart(wsUrl('/lsp'));
          setTimeout(() => lspRef.current?.reopenDocuments(docs), 700);
          toast('Restarting language server…', 'info');
        },
      },
      {
        id: 'theme.toggle',
        title: 'Preferences: Toggle Light / Dark Theme',
        group: 'Preferences',
        run: () => {
          const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
          setAndApplyTheme(next);
        },
      },
      {
        id: 'preferences.settings',
        title: 'Preferences: Open Settings',
        group: 'Preferences',
        detail: 'Ctrl+,',
        run: openSettings,
      },
      {
        id: 'view.toggleWordWrap',
        title: 'View: Toggle Word Wrap',
        group: 'View',
        detail: 'Alt+Z',
        run: () => {
          setSettings((prev) => {
            const nextWrap = prev.wordWrap === 'on' ? 'off' : 'on';
            toast(`Word Wrap: ${nextWrap}`, 'info');
            return { ...prev, wordWrap: nextWrap };
          });
        },
      },
      {
        id: 'diff.saved',
        title: 'Compare Active File with Saved',
        group: 'View',
        run: () => {
          const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
          if (!tab) {
            toast('No active file open to compare', 'warning');
            return;
          }
          closeAllModals();
          setDiffRequest({
            title: `Compare Saved vs Buffer: ${tab.name}`,
            subtitle: tab.path,
            path: tab.path,
            original: tab.savedContent,
            modified: tab.content,
          });
        },
      },
      {
        id: 'diff.split',
        title: 'Compare Active File with Split Tab',
        group: 'View',
        run: () => {
          const active = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
          const other =
            (stateRef.current.splitPath
              ? stateRef.current.tabs.find((t) => t.path === stateRef.current.splitPath)
              : null) ?? stateRef.current.tabs.find((t) => t.path !== stateRef.current.activePath);
          if (!active || !other) {
            toast('Open at least two files to compare', 'warning');
            return;
          }
          closeAllModals();
          setDiffRequest({
            title: `Compare: ${active.name} <-> ${other.name}`,
            subtitle: `${active.path} (left) vs ${other.path} (right)`,
            path: active.path,
            original: active.content,
            modified: other.content,
          });
        },
      },
      {
        id: 'help.shortcuts',
        title: 'Preferences: Keyboard Shortcuts',
        group: 'Preferences',
        run: openShortcuts,
      },
      {
        id: 'help.about',
        title: 'Help: About ANSNEW IDE',
        group: 'Help',
        run: openAbout,
      },
    ],
    [
      saveActive,
      saveAll,
      openSaveAsModal,
      openFolderPrompt,
      recentFiles,
      openFile,
      closeTabSafe,
      editorAction,
      openPalette,
      runActive,
      stopRun,
      runCoverage,
      runComparison,
      loadBytecode,
      buildNative,
      bundleWasm,
      debugActive,
      formatActive,
      aiShowStatus,
      aiShowProject,
      aiShowPerf,
      queueAi,
      aiFixProblems,
      openSetup,
      openProviders,
      openStorageHub,
      openToolchain,
      openWizard,
      openShortcuts,
      openSettings,
      openAbout,
      refreshGitStatus,
      triggerExplorerCreate,
      setAndApplyTheme,
      toast,
    ]
  );

  const cmdMap = useMemo(() => new Map(commands.map((c) => [c.id, c])), [commands]);

  const menus: TopMenu[] = useMemo(() => {
    const item = (id: string, labelOverride?: string, opts?: { checked?: boolean; disabled?: boolean }) => {
      const cmd = cmdMap.get(id);
      return {
        label: labelOverride || cmd?.title.replace(/^[^:]+:\s*/, '') || id,
        keybinding: cmd?.detail,
        checked: opts?.checked,
        disabled: opts?.disabled,
        run: () => cmd?.run(),
      };
    };
    const noEditor = !state.activePath;
    return [
      {
        label: 'File',
        items: [
          item('ecosystem.wizard', 'New Ecosystem Project…'),
          item('file.newFile', 'New File'),
          item('file.newFolder', 'New Folder'),
          'separator',
          item('file.openFile', 'Open File…'),
          item('file.openFolder', 'Open Project Folder…'),
          item('file.openFolderBrowse', 'Open Folder on Computer…'),
          item('file.openRecent', 'Open Recent…', { disabled: recentFiles.length === 0 }),
          'separator',
          item('file.save', 'Save', { disabled: noEditor }),
          item('file.saveAs', 'Save As…', { disabled: noEditor }),
          item('file.saveAll', 'Save All', { disabled: state.tabs.length === 0 }),
          item('file.toggleAutoSave', 'Auto Save', { checked: settings.autoSave === 'afterDelay' }),
          'separator',
          item('file.close', 'Close Editor', { disabled: noEditor }),
          item('file.closeOthers', 'Close Others', { disabled: state.tabs.length <= 1 }),
          item('file.closeLeft', 'Close to the Left', { disabled: noEditor }),
          item('file.closeRight', 'Close to the Right', { disabled: noEditor }),
          item('file.closeSaved', 'Close Saved', { disabled: state.tabs.length === 0 }),
          item('file.closeAll', 'Close All', { disabled: state.tabs.length === 0 }),
          item('file.reopenClosed', 'Reopen Closed Editor', { disabled: closedCount === 0 }),
          'separator',
          item('preferences.settings', 'Preferences: Settings…'),
          item('ai.models', 'AI Model Setup…'),
          item('ai.providers', 'Custom API Providers…'),
        ],
      },
      {
        label: 'Edit',
        items: [
          item('edit.undo', 'Undo', { disabled: noEditor }),
          item('edit.redo', 'Redo', { disabled: noEditor }),
          'separator',
          item('edit.cut', 'Cut', { disabled: noEditor }),
          item('edit.copy', 'Copy', { disabled: noEditor }),
          item('edit.paste', 'Paste', { disabled: noEditor }),
          'separator',
          item('edit.find', 'Find', { disabled: noEditor }),
          item('edit.replace', 'Replace', { disabled: noEditor }),
          'separator',
          item('edit.comment', 'Toggle Line Comment', { disabled: noEditor }),
          item('format.document', 'Format Document', { disabled: noEditor }),
        ],
      },
      {
        label: 'Selection',
        items: [
          item('selection.all', 'Select All', { disabled: noEditor }),
          item('selection.expand', 'Expand Selection', { disabled: noEditor }),
          item('selection.shrink', 'Shrink Selection', { disabled: noEditor }),
          'separator',
          item('selection.copyUp', 'Copy Line Up', { disabled: noEditor }),
          item('selection.copyDown', 'Copy Line Down', { disabled: noEditor }),
          item('selection.moveUp', 'Move Line Up', { disabled: noEditor }),
          item('selection.moveDown', 'Move Line Down', { disabled: noEditor }),
          'separator',
          item('selection.cursorAbove', 'Add Cursor Above', { disabled: noEditor }),
          item('selection.cursorBelow', 'Add Cursor Below', { disabled: noEditor }),
        ],
      },
      {
        label: 'View',
        items: [
          item('palette.commands', 'Command Palette…'),
          'separator',
          item('view.explorer', 'Explorer'),
          item('view.search', 'Search'),
          item('view.git', 'Source Control'),
          item('view.outline', 'Outline'),
          item('view.run', 'Run and Debug'),
          item('view.ecosystem', 'Spid3r Ecosystem'),
          'separator',
          item('view.problems', 'Problems'),
          item('view.output', 'Output'),
          item('view.terminal', 'Terminal'),
          item('view.preview', 'Live Preview'),
          item('view.bytecode', 'Bytecode'),
          item('view.profile', 'Profile'),
          'separator',
          item('view.toggleSidebar', 'Primary Side Bar', { checked: state.sidebarVisible }),
          item('view.togglePanel', 'Panel', { checked: state.panelVisible }),
          item('view.toggleChat', 'Secondary Side Bar (Chat)', { checked: state.aiChatVisible }),
          item('view.toggleWordWrap', 'Word Wrap', { checked: settings.wordWrap === 'on' }),
          item('view.toggleFullscreen', 'Toggle Full Screen'),
          'separator',
          item('theme.toggle', 'Toggle Light / Dark Theme'),
        ],
      },
      {
        label: 'Go',
        items: [
          item('go.file', 'Go to File…'),
          item('go.line', 'Go to Line/Column…', { disabled: noEditor }),
          item('go.symbol', 'Go to Symbol in Editor…', { disabled: noEditor }),
          item('go.definition', 'Go to Definition', { disabled: noEditor }),
        ],
      },
      {
        label: 'Run',
        items: [
          item('run.file', 'Run File', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
          item('run.debug', 'Debug (DAP)', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
          item('run.stop', 'Stop', { disabled: !state.running && debugState.status === 'idle' }),
          'separator',
          item('run.profile', 'Profile', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
          item('run.coverage', 'Measure Coverage', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
          item('run.compare', 'Compare All Engines', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
          'separator',
          {
            label: 'Engine: Tree',
            checked: state.engine === 'tree',
            run: () => dispatch({ type: 'setEngine', engine: 'tree' }),
          },
          {
            label: 'Engine: VM',
            checked: state.engine === 'vm',
            run: () => dispatch({ type: 'setEngine', engine: 'vm' }),
          },
          {
            label: 'Engine: Native',
            checked: state.engine === 'native',
            run: () => dispatch({ type: 'setEngine', engine: 'native' }),
          },
          {
            label: 'JIT: Off',
            checked: state.jit === 'off',
            disabled: state.engine !== 'vm',
            run: () => dispatch({ type: 'setJit', jit: 'off' }),
          },
          {
            label: 'JIT: Auto',
            checked: state.jit === 'auto',
            disabled: state.engine !== 'vm',
            run: () => dispatch({ type: 'setJit', jit: 'auto' }),
          },
          {
            label: 'JIT: Eager',
            checked: state.jit === 'eager',
            disabled: state.engine !== 'vm',
            run: () => dispatch({ type: 'setJit', jit: 'eager' }),
          },
          'separator',
          item('build.native', 'Build Native Executable', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
          item('build.wasm', 'Bundle to WebAssembly', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
          item('run.bytecode', 'Show Bytecode', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
        ],
      },
      {
        label: 'Terminal',
        items: [
          item('terminal.new', 'New Terminal'),
          item('view.terminal', 'Toggle Terminal'),
          item('run.file', 'Run Active File', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
          item('build.native', 'Run Build Task', { disabled: !state.activePath || !isSpid3rSource(state.activePath) }),
        ],
      },
      {
        label: 'Help',
        items: [
          item('palette.commands', 'Show All Commands'),
          item('help.shortcuts', 'Keyboard Shortcuts'),
          item('ai.status', 'AI: Show Status and Models'),
          item('lsp.restart', 'Restart Language Server'),
          'separator',
          item('help.about', 'About'),
        ],
      },
    ];
  }, [cmdMap, state.activePath, state.running, state.sidebarVisible, state.panelVisible, state.aiChatVisible, state.engine, state.jit]);

  const files = useMemo(() => {
    const map = new Map<string, { path: string; name: string }>();
    for (const f of workspaceFiles) map.set(f.path, f);
    for (const f of flattenTree(state.tree)) {
      if (!map.has(f.path)) map.set(f.path, { path: f.path, name: f.name });
    }
    return [...map.values()].sort((a, b) => a.path.localeCompare(b.path));
  }, [workspaceFiles, state.tree]);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return files.slice(0, 80);
    return files
      .filter((f) => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q))
      .slice(0, 80);
  }, [files, searchQuery]);

  const groupedContentMatches = useMemo(() => {
    const map = new Map<string, SearchMatch[]>();
    for (const m of contentMatches) {
      const list = map.get(m.path) || [];
      list.push(m);
      map.set(m.path, list);
    }
    return Array.from(map.entries());
  }, [contentMatches]);

  const errorCount = useMemo(
    () => Object.values(state.diagnostics).flat().filter((d) => d.severity === 'error').length,
    [state.diagnostics]
  );

  const folderName = (state.rootPath || 'workspace').split(/[/\\]/).filter(Boolean).pop() || 'workspace';
  const activeFileName = state.activePath ? state.activePath.split('/').pop() || state.activePath : null;
  const centerLabel = activeFileName ? `${activeFileName} — ${folderName}` : folderName;
  const effectiveChatWidth = isNarrow
    ? undefined
    : Math.min(state.aiChatWidth, Math.max(280, Math.min(760, Math.floor(viewportWidth * 0.48), viewportWidth - 320)));

  useEffect(() => {
    const projectLabel = state.ecosystem.projectName || folderName;
    document.title = activeFileName
      ? `${activeFileName} — ${projectLabel} — ANSNEW IDE`
      : `${projectLabel} — ANSNEW IDE`;
  }, [activeFileName, state.ecosystem.projectName, folderName]);

  // ------------------------------------------------------------ render

  const ctx = useMemo(() => ({ state, dispatch }), [state]);

  return (
    <IdeContext.Provider value={ctx}>
      <div className="shell">
        <div className="titlebar">
          <div className="titlebar__left">
            <img src="/company_logo.png" alt="ANSNEW IDE" className="titlebar__logo-img" />
            <MenuBar menus={menus} />
          </div>

          <button
            type="button"
            className="commandcenter"
            onClick={() => openPalette('files')}
            title="Search files (Ctrl+P)"
          >
            <Codicon name="search" size={14} />
            <span className="commandcenter__text">{centerLabel}</span>
          </button>

          <div className="titlebar__right">
            <button
              type="button"
              className="iconbtn"
              title="New / Switch Ecosystem Project (Ctrl+Alt+N)"
              onClick={openWizard}
            >
              <Codicon name="layers" size={15} />
            </button>
            <button
              type="button"
              className="iconbtn"
              title="Toggle Primary Side Bar (Ctrl+B)"
              onClick={() => dispatch({ type: 'toggleSidebar' })}
            >
              <Codicon name={state.sidebarVisible ? 'layout-sidebar-left' : 'layout-sidebar-left-off'} size={16} />
            </button>
            <button
              type="button"
              className="iconbtn"
              title="Toggle Panel (Ctrl+J)"
              onClick={() => dispatch({ type: 'togglePanel' })}
            >
              <Codicon name={state.panelVisible ? 'layout-panel' : 'layout-panel-off'} size={16} />
            </button>
            <button
              type="button"
              className="iconbtn"
              title="Toggle Secondary Side Bar (Ctrl+Alt+I)"
              onClick={() => dispatch({ type: 'setAiChatVisible', visible: !state.aiChatVisible })}
            >
              <Codicon name={state.aiChatVisible ? 'layout-sidebar-right' : 'layout-sidebar-right-off'} size={16} />
            </button>
          </div>
        </div>

        <div className="shell__body">
          <div className="activitybar">
            <ActivityButton
              view="explorer"
              current={state.sidebarView}
              sidebarVisible={state.sidebarVisible}
              onSelect={(v) => dispatch({ type: 'setSidebarView', view: v })}
              onToggle={() => dispatch({ type: 'toggleSidebar' })}
              title="Explorer (Ctrl+Shift+E)"
            >
              <Codicon name="files" size={24} />
            </ActivityButton>
            <ActivityButton
              view="search"
              current={state.sidebarView}
              sidebarVisible={state.sidebarVisible}
              onSelect={(v) => dispatch({ type: 'setSidebarView', view: v })}
              onToggle={() => dispatch({ type: 'toggleSidebar' })}
              title="Search (Ctrl+Shift+F)"
            >
              <Codicon name="search" size={24} />
            </ActivityButton>
            <ActivityButton
              view="git"
              current={state.sidebarView}
              sidebarVisible={state.sidebarVisible}
              onSelect={(v) => {
                dispatch({ type: 'setSidebarView', view: v });
                void refreshGitStatus();
              }}
              onToggle={() => dispatch({ type: 'toggleSidebar' })}
              title="Source Control (Ctrl+Shift+G)"
              badge={gitStatus?.totalChanges || undefined}
            >
              <Codicon name="source-control" size={24} />
            </ActivityButton>
            <ActivityButton
              view="outline"
              current={state.sidebarView}
              sidebarVisible={state.sidebarVisible}
              onSelect={(v) => dispatch({ type: 'setSidebarView', view: v })}
              onToggle={() => dispatch({ type: 'toggleSidebar' })}
              title="Outline"
            >
              <Codicon name="list-tree" size={24} />
            </ActivityButton>
            <ActivityButton
              view="run"
              current={state.sidebarView}
              sidebarVisible={state.sidebarVisible}
              onSelect={(v) => dispatch({ type: 'setSidebarView', view: v })}
              onToggle={() => dispatch({ type: 'toggleSidebar' })}
              title="Run and Debug (Ctrl+Shift+D)"
            >
              <Codicon name="debug-alt" size={24} />
            </ActivityButton>
            <ActivityButton
              view="ecosystem"
              current={state.sidebarView}
              sidebarVisible={state.sidebarVisible}
              onSelect={(v) => dispatch({ type: 'setSidebarView', view: v })}
              onToggle={() => dispatch({ type: 'toggleSidebar' })}
              title="Spid3r Ecosystem (AppStudio + Spid3rWeb)"
            >
              <Codicon name="layers" size={24} />
            </ActivityButton>

            <div className="activitybar__spacer" />

            <div className="activitybar__manage" ref={manageRef}>
              <button
                type="button"
                className="activitybar__item"
                title="Manage"
                onClick={() => setManageOpen((v) => !v)}
              >
                <Codicon name="settings-gear" size={24} />
              </button>
              {manageOpen && (
                <div className="menu menu--manage" role="menu">
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      openWizard();
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">New Ecosystem Project…</span>
                    <span className="menu__key">Ctrl+Alt+N</span>
                  </button>
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      openPalette('commands');
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">Command Palette…</span>
                    <span className="menu__key">Ctrl+Shift+P</span>
                  </button>
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      openSettings();
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">Settings…</span>
                    <span className="menu__key">Ctrl+,</span>
                  </button>
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      openShortcuts();
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">Keyboard Shortcuts</span>
                  </button>
                  <div className="menu__sep" />
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
                      setAndApplyTheme(next);
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">Color Theme (Light / Dark)</span>
                  </button>
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      openSetup();
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">AI: Model Setup</span>
                  </button>
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      openStorageHub('storage');
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">Storage, AI Models &amp; SDK Hub…</span>
                  </button>
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      openToolchain();
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">Spid3r Language Toolchain…</span>
                  </button>
                  <button
                    type="button"
                    className="menu__item"
                    onClick={() => {
                      setManageOpen(false);
                      openProviders();
                    }}
                  >
                    <span className="menu__check" />
                    <span className="menu__label">AI: Custom API Providers</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {state.sidebarVisible && isNarrow && (
            <div
              className="sidebar-backdrop"
              onClick={() => dispatch({ type: 'setSidebarVisible', visible: false })}
            />
          )}

          {state.sidebarVisible && (
            <div
              className={`sidebar${isNarrow ? ' sidebar--drawer' : ''}`}
              style={isNarrow ? undefined : { width: sidebarWidth }}
            >
              {state.sidebarView === 'explorer' && (
                <Explorer
                  onOpenFile={openFile}
                  onToast={toast}
                  onTabRenamed={handleTabRenamed}
                  gitStatusMap={gitStatusMap}
                  onTabsDeleted={(paths) => {
                    for (const p of paths) {
                      if (isSpid3rSource(p)) lspRef.current?.closeDocument(pathToUri(p));
                    }
                  }}
                  onRequestConfirm={(req) => {
                    setConfirmDialog({
                      title: req.title,
                      message: req.message,
                      actions: [
                        {
                          label: req.confirmLabel,
                          variant: req.danger ? 'danger' : 'primary',
                          onClick: async () => {
                            setConfirmDialog(null);
                            await req.onConfirm();
                          },
                        },
                        { label: 'Cancel', variant: 'secondary', onClick: () => setConfirmDialog(null) },
                      ],
                    });
                  }}
                />
              )}
              {state.sidebarView === 'search' && (
                <>
                  <div className="sidebar__header">
                    <span>Search</span>
                    <div className="sidebar__actions">
                      <button
                        type="button"
                        className={`iconbtn${replaceOpen ? ' is-active' : ''}`}
                        title="Toggle Replace"
                        onClick={() => setReplaceOpen((v) => !v)}
                      >
                        <Codicon name={replaceOpen ? 'chevron-down' : 'chevron-right'} size={14} />
                      </button>
                      <button
                        type="button"
                        className={`iconbtn${searchFiltersOpen ? ' is-active' : ''}`}
                        title="Toggle Search Details (Include / Exclude)"
                        onClick={() => setSearchFiltersOpen((v) => !v)}
                      >
                        <Codicon name="ellipsis" size={14} />
                      </button>
                    </div>
                  </div>
                  <div className="searchview__box">
                    <div className="searchview__input-row">
                      <input
                        ref={searchInputRef}
                        className="vsinput"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Search across files (code & names)"
                        aria-label="Search across files"
                      />
                      <div className="searchview__controls">
                        <button
                          type="button"
                          className={`searchview__toggle${searchCase ? ' is-active' : ''}`}
                          title="Match Case"
                          data-testid="search-case"
                          onClick={() => setSearchCase((v) => !v)}
                        >
                          Aa
                        </button>
                        <button
                          type="button"
                          className={`searchview__toggle${searchWord ? ' is-active' : ''}`}
                          title="Match Whole Word"
                          data-testid="search-word"
                          onClick={() => setSearchWord((v) => !v)}
                        >
                          ab
                        </button>
                        <button
                          type="button"
                          className={`searchview__toggle${searchRegex ? ' is-active' : ''}`}
                          title="Use Regular Expression"
                          data-testid="search-regex"
                          onClick={() => setSearchRegex((v) => !v)}
                        >
                          .*
                        </button>
                      </div>
                    </div>
                    {replaceOpen && (
                      <div className="searchview__replace-row">
                        <input
                          className="vsinput"
                          value={replaceQuery}
                          onChange={(e) => setReplaceQuery(e.target.value)}
                          placeholder="Replace"
                          aria-label="Replace text"
                        />
                        <button
                          type="button"
                          className="mini"
                          data-testid="search-replace-all"
                          disabled={replaceBusy || !searchQuery.trim() || contentMatches.length === 0}
                          onClick={requestReplaceAll}
                          title="Replace All in Files"
                        >
                          {replaceBusy ? '…' : 'All'}
                        </button>
                      </div>
                    )}
                    {searchFiltersOpen && (
                      <div className="searchview__filters">
                        <input
                          className="vsinput"
                          value={searchInclude}
                          onChange={(e) => setSearchInclude(e.target.value)}
                          placeholder="files to include (e.g. *.mt, src/**)"
                          aria-label="Files to include"
                        />
                        <input
                          className="vsinput"
                          value={searchExclude}
                          onChange={(e) => setSearchExclude(e.target.value)}
                          placeholder="files to exclude (e.g. *.min.js)"
                          aria-label="Files to exclude"
                        />
                      </div>
                    )}
                    {searchError && <div className="searchview__error">{searchError}</div>}
                  </div>
                  <div className="sidebar__scroll">
                    {!searchQuery.trim() ? (
                      searchMatches.length === 0 ? (
                        <div className="empty">No files in workspace.</div>
                      ) : (
                        <div className="tree" tabIndex={0}>
                          {searchMatches.map((f) => {
                            const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
                            return (
                              <div
                                key={f.path}
                                className={`tree__row${state.activePath === f.path ? ' tree__row--selected' : ''}`}
                                style={{ paddingLeft: 12 }}
                                onClick={() => openFile(f.path, f.name)}
                                title={f.path}
                              >
                                <span className="tree__icon" style={{ color: '#519ABA' }}>
                                  <IconFileCode size={14} />
                                </span>
                                <span className="tree__name">{f.name}</span>
                                {dir && <span className="searchview__dir">{dir}</span>}
                              </div>
                            );
                          })}
                        </div>
                      )
                    ) : searchBusy ? (
                      <div className="empty">Searching workspace…</div>
                    ) : groupedContentMatches.length === 0 && searchMatches.length === 0 ? (
                      <div className="empty">No results found.</div>
                    ) : (
                      <div className="searchview__results" data-testid="search-results">
                        {searchMatches.length > 0 && (
                          <div className="searchview__section">
                            <div className="searchview__summary" data-testid="search-filename-summary">
                              {searchMatches.length} filename {searchMatches.length === 1 ? 'match' : 'matches'}
                            </div>
                            <div className="tree" tabIndex={0}>
                              {searchMatches.map((f) => {
                                const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
                                return (
                                  <div
                                    key={f.path}
                                    className="tree__row"
                                    style={{ paddingLeft: 12 }}
                                    onClick={() => openFile(f.path, f.name)}
                                    title={f.path}
                                  >
                                    <span className="tree__icon" style={{ color: '#519ABA' }}>
                                      <IconFileCode size={14} />
                                    </span>
                                    <span className="tree__name">{f.name}</span>
                                    {dir && <span className="searchview__dir">{dir}</span>}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                        {groupedContentMatches.length > 0 && (
                          <div className="searchview__section">
                            <div className="searchview__summary" data-testid="search-content-summary">
                              <span>
                                {contentMatches.length} {contentMatches.length === 1 ? 'result' : 'results'} in{' '}
                                {groupedContentMatches.length}{' '}
                                {groupedContentMatches.length === 1 ? 'file' : 'files'}
                              </span>
                              {searchTruncated && (
                                <span className="searchview__badge-warn" title="Results hit match limit">
                                  Truncated (200+ cap)
                                </span>
                              )}
                            </div>
                            {groupedContentMatches.map(([filePath, list]) => {
                              const fileName = filePath.split('/').pop() || filePath;
                              return (
                                <div key={filePath} className="searchview__group">
                                  <div
                                    className="searchview__file"
                                    onClick={() => openFile(filePath, fileName)}
                                    title={filePath}
                                  >
                                    <IconFileCode size={13} />
                                    <span className="searchview__filename">{filePath}</span>
                                    <span className="panel__count">{list.length}</span>
                                  </div>
                                  {list.map((m, idx) => (
                                    <button
                                      key={`${m.line}:${m.col}:${idx}`}
                                      type="button"
                                      className="searchview__hit"
                                      onClick={async () => {
                                        await openFile(m.path, fileName);
                                        requestAnimationFrame(() =>
                                          window.dispatchEvent(
                                            new CustomEvent('spid3r:reveal', { detail: { path: m.path, line: m.line, column: m.col } })
                                          )
                                        );
                                      }}
                                      title={`${m.path}:${m.line}:${m.col}`}
                                    >
                                      <span className="searchview__line">{m.line}</span>
                                      <span className="searchview__snippet">{m.text.trim()}</span>
                                    </button>
                                  ))}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
              {state.sidebarView === 'git' && (
                <SourceControlView
                  status={gitStatus}
                  busy={gitBusy}
                  onRefresh={refreshGitStatus}
                  onStatusUpdate={(next) => {
                    setGitStatus(next);
                    void refreshFileIndex();
                  }}
                  onOpenFile={openFile}
                  onToast={toast}
                />
              )}
              {state.sidebarView === 'outline' && (
                <>
                  <div className="sidebar__header">
                    <span>Outline</span>
                  </div>
                  <div className="sidebar__scroll">
                    {outline.length === 0 ? (
                      <div className="empty">No symbols. Open a file with declarations.</div>
                    ) : (
                      <div className="tree" tabIndex={0}>
                        {outline.map((s, i) => (
                          <div
                            key={i}
                            className="tree__row"
                            style={{ paddingLeft: 12 + s.depth * 14 }}
                            onClick={() => {
                              const path = state.activePath;
                              if (path)
                                window.dispatchEvent(
                                  new CustomEvent('spid3r:reveal', { detail: { path, line: s.line, column: 1 } })
                                );
                            }}
                          >
                            <span className="tree__icon" style={{ color: '#B180D7' }}>
                              <Codicon name={outlineIconForKind(s.kind)} size={14} />
                            </span>
                            <span className="tree__name" style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                              {s.name}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
              {state.sidebarView === 'run' && (
                <RunView
                  onRun={() => void runActive()}
                  onStop={stopRun}
                  onDebug={() => void debugActive()}
                  onProfile={() => void runActive(true)}
                  onCoverage={() => void runCoverage()}
                  onCompare={() => void runComparison()}
                  onBuild={() => void buildNative()}
                  onBundle={() => void bundleWasm()}
                  onBytecode={() => {
                    const p = stateRef.current.activePath;
                    if (p) void loadBytecode(p);
                  }}
                  launchConfig={launchConfig}
                  onLaunchConfigChange={setLaunchConfig}
                  breakpoints={breakpoints}
                  onRemoveBreakpoint={removeBreakpoint}
                  onJumpBreakpoint={(p, line) => void jumpBreakpoint(p, line)}
                  debugState={debugState}
                  onDebugContinue={debugContinue}
                  onDebugPause={debugPause}
                  onDebugStepOver={debugStepOver}
                  onDebugStepInto={debugStepInto}
                  onDebugStepOut={debugStepOut}
                  onDebugStop={stopDebug}
                  onSelectFrame={(id) => void selectDebugFrame(id)}
                  onEvaluateExpr={(expr) => void evaluateDebugExpr(expr)}
                  testState={testState}
                  onRunTests={(filter) => void runTests(filter)}
                />
              )}
              {state.sidebarView === 'ecosystem' && (
                <EcosystemView
                  onOpenWizard={() => setWizardOpen(true)}
                  onRefreshTree={refreshWorkspaceTree}
                  onToast={toast}
                  onOpenStorageHub={openStorageHub}
                  onOpenPreviewTab={openPreviewTab}
                />
              )}
              {!isNarrow && (
                <div
                  className="sidebar__resizer"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    sidebarDragRef.current = true;
                    document.body.style.cursor = 'ew-resize';
                  }}
                />
              )}
            </div>
          )}

          <div className="shell__main">
            <Tabs
              onActivate={(path) => dispatch({ type: 'activateTab', path })}
              onClose={closeTabSafe}
              onCloseOthers={closeOthers}
              onCloseLeft={closeLeft}
              onCloseRight={closeRight}
              onCloseSaved={closeSaved}
              onCloseAll={closeAllTabs}
              onReopenClosed={() => void reopenClosedTab()}
              canReopenClosed={closedCount > 0}
              onTogglePin={(path) => dispatch({ type: 'togglePinTab', path })}
              onReorderTab={(fromPath, toPath) => dispatch({ type: 'reorderTab', fromPath, toPath })}
              onSplitTab={(path) => {
                dispatch({ type: 'setSplitPath', path });
              }}
              onRevealPath={(path) => {
                void api.revealPath(path).catch((err) => toast(`Reveal failed: ${(err as Error).message}`, 'error'));
              }}
              onCopyPath={(path) => {
                void navigator.clipboard
                  ?.writeText(path)
                  .then(() => toast(`Copied relative path: ${path}`, 'success'))
                  .catch(() => toast(`Copied: ${path}`, 'info'));
              }}
              onRun={() => void runActive()}
              onStop={stopRun}
              onDebug={debugActive}
              onProfile={() => void runActive(true)}
              onCoverage={() => void runCoverage()}
              onCompare={() => void runComparison()}
              onBuild={() => void buildNative()}
              onBundle={() => void bundleWasm()}
              onBytecode={() => {
                const p = stateRef.current.activePath;
                if (p) void loadBytecode(p);
              }}
              onFormat={() => void formatActive()}
              onCloseActive={() => {
                const p = stateRef.current.activePath;
                if (p) closeTabSafe(p);
              }}
              onOpenPreview={() => openPreviewTab()}
              onOpenWizard={() => setWizardOpen(true)}
              onSplitEditor={() => {
                if (state.splitPath) {
                  dispatch({ type: 'setSplitPath', path: null });
                } else {
                  const fallback = state.tabs.find((t) => t.path !== state.activePath)?.path ?? state.activePath;
                  if (fallback) dispatch({ type: 'setSplitPath', path: fallback });
                }
              }}
            />
            <Breadcrumbs
              path={state.activePath}
              folderName={folderName}
              outline={outline}
              onOpenFile={openFile}
              onRevealLine={(ln) => handleGoToLine(ln, 1)}
            />
            {booted && bridgeOffline && (
              <div className="toolchain-banner" role="alert" data-testid="bridge-offline-banner">
                <Codicon name="error" size={14} />
                <span className="toolchain-banner__text">
                  Local IDE bridge is offline ({bridgeOffline}). Start the IDE server (`npm run dev` or `start.bat`) and retry.
                </span>
                <button className="vsbutton" onClick={() => window.location.reload()}>
                  Retry Connection
                </button>
              </div>
            )}
            {booted && !bridgeOffline && !state.spid3rAvailable && !toolchainBannerDismissed && (
              <div className="toolchain-banner" role="alert">
                <Codicon name="warning" size={14} />
                <span className="toolchain-banner__text">
                  Spid3r language toolchain is not installed on this machine. Install it inside the IDE or link an existing binary.
                </span>
                <button className="vsbutton" onClick={openToolchain}>
                  Install / Link Spid3r…
                </button>
                <button
                  className="iconbtn"
                  title="Dismiss"
                  onClick={() => setToolchainBannerDismissed(true)}
                >
                  <Codicon name="close" size={14} />
                </button>
              </div>
            )}
            {magicFixReview && magicFixReview.path === state.activePath && (
              <div className="magicfix-bar" role="status" data-testid="editor-magicfix-bar">
                <Codicon name="wand" size={13} />
                <span className="magicfix-bar__text">
                  Magic Fix updated <strong>{magicFixReview.fnName}</strong> inline ({magicFixReview.summary})
                </span>
                <button
                  type="button"
                  className="mini mini--primary"
                  data-testid="editor-magicfix-keep"
                  onClick={() => setMagicFixReview(null)}
                >
                  Keep
                </button>
                <button
                  type="button"
                  className="mini"
                  data-testid="editor-magicfix-undo"
                  onClick={() => {
                    const model = monaco.editor.getModels().find((m) => m.uri.toString() === magicFixReview.uri);
                    const ed = model ? monaco.editor.getEditors().find((e) => e.getModel() === model) : null;
                    if (ed) {
                      ed.focus();
                      ed.trigger('magic-fix', 'undo', null);
                    } else {
                      editorAction('undo');
                    }
                    setMagicFixReview(null);
                  }}
                >
                  Undo
                </button>
              </div>
            )}
            <Editor
              onCursorChange={(line, column, selected) => setCursor({ line, column, selected })}
              onSave={(p) => void saveActive(p)}
              onFormat={(p) => void formatActive(p)}
              onOpenFile={openFile}
              onOpenPalette={() => openPalette('commands')}
              onQuickOpen={() => openPalette('files')}
              onOpenWizard={() => setWizardOpen(true)}
              onOpenFolder={() => openFolderPrompt('browse')}
              onContentChange={handleContentChange}
              breakpoints={breakpoints}
              onToggleBreakpoint={toggleBreakpoint}
              debugLocation={debugState.location}
              settings={settings}
              languageOverrides={languageOverrides}
              onSwitchPreviewTarget={switchPreviewTarget}
              onToast={toast}
            />
            <Panel
              onOpenFile={openFile}
              onClose={() => dispatch({ type: 'setPanelVisible', visible: false })}
              onDiagnose={diagnoseProblem}
              onDisassemble={() => {
                const p = stateRef.current.activePath;
                if (p) void loadBytecode(p);
              }}
              onStepProblem={(dir) => void stepProblem(dir)}
            />
          </div>

          {state.aiChatVisible && (
            <aside
              className={`aichat${isNarrow ? ' aichat--drawer' : ''}`}
              style={isNarrow ? undefined : { width: effectiveChatWidth }}
            >
              {!isNarrow && (
                <div
                  className="aichat__resizer"
                  title="Drag to resize"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    chatDragRef.current = true;
                    document.body.style.cursor = 'ew-resize';
                  }}
                />
              )}
              <AIPane
                ai={aiClient}
                onGetSelection={getSelection}
                onInsertCode={insertAtCursor}
                onGetTarget={getAiTarget}
                onApplyProposal={applyProposal}
                onUndoChange={undoAiChange}
                onRedoChange={redoAiChange}
                onRevertChange={revertAiChange}
                onListAiChanges={() => journalRef.current.touched()}
                onRecordAiChange={(path, before, after, label, cardId) =>
                  journalRef.current.record(path, before, after, label, cardId)
                }
                onListJournalStacks={() => journalRef.current.listStacks()}
                onCreateFile={createFileFromAi}
                onUpdateFile={updateFileFromAi}
                onRunCommand={runSpid3rCommand}
                onOpenSetup={openSetup}
                onOpenProviders={openProviders}
                magicFixEnabled={settings.magicFixEnabled}
                codeSuggestionEnabled={settings.codeSuggestionEnabled}
                onToggleCodeSuggestion={(next) => setSettings((prev) => ({ ...prev, codeSuggestionEnabled: next }))}
                onToast={toast}
              />
            </aside>
          )}
        </div>

        <StatusBar
          cursor={cursor}
          gitBranch={gitStatus?.isRepo ? gitStatus.branch : null}
          gitChanges={gitStatus?.totalChanges ?? 0}
          tabSize={settings.tabSize}
          insertSpaces={settings.insertSpaces}
          languageOverride={state.activePath ? languageOverrides[state.activePath] ?? null : null}
          onOpenGit={() => {
            dispatch({ type: 'setSidebarView', view: 'git' });
            void refreshGitStatus();
          }}
          onToggleEol={toggleActiveEol}
          onRestartLsp={() => {
            const docs = state.tabs
              .filter((t) => isSpid3rSource(t.path))
              .map((t) => ({ uri: pathToUri(t.path), text: t.content }));
            lspRef.current?.restart(wsUrl('/lsp'));
            setTimeout(() => lspRef.current?.reopenDocuments(docs), 700);
          }}
          onShowOutput={() => dispatch({ type: 'setPanelTab', tab: 'output' })}
          onOpenPalette={(q) => openPalette('commands', q || '')}
          onOpenWizard={openWizard}
          onOpenToolchain={openToolchain}
          notificationCount={notificationHistory.length}
          onToggleNotifications={() => setNotificationsOpen((v) => !v)}
        />
      </div>

      {notificationsOpen && (
        <div
          className="scrim"
          role="dialog"
          aria-modal="true"
          aria-label="Notifications"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setNotificationsOpen(false);
          }}
        >
          <div className="modal" onMouseDown={(e) => e.stopPropagation()} data-testid="notifications-modal">
            <div className="modal__head">
              <div>
                <div className="modal__title">Notifications</div>
                <div className="modal__sub">Recent workbench alerts and status updates ({notificationHistory.length}).</div>
              </div>
              <div className="modal__head-actions">
                {notificationHistory.length > 0 && (
                  <button className="mini" onClick={() => setNotificationHistory([])}>
                    Clear All
                  </button>
                )}
                <button className="mini" onClick={() => setNotificationsOpen(false)}>
                  Close
                </button>
              </div>
            </div>
            <div className="modal__body" style={{ maxHeight: 340, overflowY: 'auto' }}>
              {notificationHistory.length === 0 ? (
                <div className="empty">No notifications yet.</div>
              ) : (
                notificationHistory.map((n) => (
                  <div
                    key={n.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '8px 4px',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <Codicon
                      name={n.kind === 'error' ? 'error' : n.kind === 'warning' ? 'warning' : n.kind === 'success' ? 'pass' : 'info'}
                      size={14}
                    />
                    <span style={{ flex: 1, fontSize: 13 }}>{n.message}</span>
                    {n.at && (
                      <span style={{ fontSize: 11, color: 'var(--fg-tertiary)' }}>
                        {new Date(n.at).toLocaleTimeString()}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {aboutOpen && (
        <AboutModal
          version="0.2.0"
          spid3rAvailable={state.spid3rAvailable}
          spid3rVersion={state.spid3rVersion}
          projectName={state.ecosystem.projectName}
          mode={state.ecosystem.mode}
          themeMode={themeMode}
          onClose={() => setAboutOpen(false)}
        />
      )}

      {palette && (
        <Palette
          mode={palette}
          initialQuery={paletteQuery}
          commands={commands}
          files={files}
          outline={outline}
          hasActiveEditor={Boolean(state.activePath && !isPreviewTab(state.activePath))}
          onOpenFile={openFile}
          onGoToLine={handleGoToLine}
          onClose={() => setPalette(null)}
        />
      )}

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast--${t.kind}`}>
            <span className="toast__icon">
              <Codicon
                name={t.kind === 'error' ? 'error' : t.kind === 'warning' ? 'warning' : t.kind === 'success' ? 'pass' : 'info'}
                size={16}
              />
            </span>
            <span className="toast__msg">{t.message}</span>
          </div>
        ))}
      </div>

      {showSplash && (
        <SplashScreen
          booted={booted}
          offline={Boolean(bridgeOffline)}
          onDone={() => {
            setShowSplash(false);
            try {
              const seen = window.localStorage.getItem('spid3r.ide.wizardDone') === '1';
              if (!seen || forceWizard || forceSplash) setWizardOpen(true);
            } catch {
              setWizardOpen(true);
            }
          }}
        />
      )}

      {!showSplash && wizardOpen && (
        <EcosystemWizard
          projects={ecoProjects}
          activeSlug={state.ecosystem.slug}
          busy={ecoBusy}
          onCreate={handleCreateEcosystem}
          onSelect={handleSelectEcosystem}
          onDelete={handleDeleteEcosystem}
          onRename={handleRenameEcosystem}
          onOpenFolder={() => {
            try {
              window.localStorage.setItem('spid3r.ide.wizardDone', '1');
            } catch {
              /* ignore */
            }
            setWizardOpen(false);
            openFolderPrompt('browse');
          }}
          onSkip={() => {
            try {
              window.localStorage.setItem('spid3r.ide.wizardDone', '1');
            } catch {
              /* ignore */
            }
            setWizardOpen(false);
          }}
        />
      )}

      {!booted && !showSplash && (
        <div className="scrim" style={{ alignItems: 'center', paddingTop: 0 }}>
          <div style={{ color: 'var(--fg-secondary)', fontSize: 13 }}>Starting ANSNEW IDE…</div>
        </div>
      )}

      {setupOpen && (
        <ModelSetup
          ai={aiClient}
          autoStartId={setupTarget}
          activeModelId={state.ai.preferredChatModelId ?? state.ai.modelId}
          onClose={() => setSetupOpen(false)}
          onToast={toast}
          onOpenProviders={openProviders}
          onOpenStorageHub={openStorageHub}
        />
      )}

      {storageHubOpen && (
        <StorageHubModal
          ai={aiClient}
          initialTab={storageHubTab}
          onClose={() => setStorageHubOpen(false)}
          onToast={toast}
          onOpenModelDownloader={() => openSetup()}
          onOpenToolchain={openToolchain}
          onRefreshEcosystem={refreshWorkspaceTree}
        />
      )}

      {toolchainOpen && (
        <ToolchainSetupModal
          onClose={() => setToolchainOpen(false)}
          onToast={toast}
        />
      )}

      {shortcutsOpen && <KeyboardShortcutsModal onClose={() => setShortcutsOpen(false)} />}

      {settingsOpen && (
        <SettingsModal
          settings={settings}
          themeMode={themeMode}
          onChange={setSettings}
          onThemeChange={setAndApplyTheme}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {diffRequest && <MonacoDiffModal request={diffRequest} onClose={() => setDiffRequest(null)} />}

      {projectPickerOpen && (
        <OpenProjectModal
          projects={ecoProjects}
          recentFolders={ecoRecentFolders}
          activeSlug={state.ecosystem.slug}
          currentWorkspace={state.rootPath}
          initialTab={projectPickerTab}
          busy={ecoBusy}
          onOpen={handlePickerOpenProject}
          onOpenFolder={handlePickerOpenFolder}
          onDelete={handleDeleteEcosystem}
          onRename={handleRenameEcosystem}
          onRefresh={refreshEcoProjects}
          onClose={() => setProjectPickerOpen(false)}
        />
      )}

      {confirmDialog && (
        <ConfirmDialog
          title={confirmDialog.title}
          message={confirmDialog.message}
          items={confirmDialog.items}
          actions={confirmDialog.actions}
          onClose={() => setConfirmDialog(null)}
        />
      )}

      {inputModal && (
        <InputPromptModal
          title={inputModal.title}
          subtitle={inputModal.subtitle}
          placeholder={inputModal.placeholder}
          initialValue={inputModal.initialValue}
          confirmLabel={inputModal.confirmLabel}
          onConfirm={inputModal.onConfirm}
          onClose={() => setInputModal(null)}
        />
      )}

      {providersOpen && (
        <ProvidersSetup
          ai={aiClient}
          activeId={state.ai.preferredChatModelId}
          onClose={() => setProvidersOpen(false)}
          onToast={toast}
          onOpenModels={() => {
            setProvidersOpen(false);
            openSetup();
          }}
        />
      )}
    </IdeContext.Provider>
  );
}

function Breadcrumbs({
  path,
  folderName,
  outline,
  onOpenFile,
  onRevealLine,
}: {
  path: string | null;
  folderName: string;
  outline: Array<{ name: string; kind: number; line: number; depth: number }>;
  onOpenFile: (path: string, name: string) => void;
  onRevealLine: (line: number) => void;
}) {
  const [menu, setMenu] = useState<{
    kind: 'dir' | 'symbols';
    segIdx: number;
    dirPath: string;
    entries: FsEntry[];
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMenu(null);
  }, [path]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  if (!path) return null;
  const relSegments = path.split('/').filter(Boolean);
  const parts = [folderName, ...relSegments];

  const openDirMenu = async (segIdx: number, dirPath: string) => {
    try {
      const res = await api.listDir(dirPath || '.');
      setMenu({ kind: 'dir', segIdx, dirPath: dirPath || '.', entries: res.items });
    } catch {
      setMenu(null);
    }
  };

  return (
    <div className="breadcrumbs" ref={rootRef}>
      {parts.map((part, i) => {
        const isLeaf = i === parts.length - 1;
        const dirPath = i === 0 ? '.' : relSegments.slice(0, i).join('/');
        const isActive = menu?.segIdx === i;
        return (
          <span key={i} className="breadcrumbs__part">
            {i > 0 && (
              <span className="breadcrumbs__sep">
                <Codicon name="chevron-right" size={14} />
              </span>
            )}
            <button
              type="button"
              className={`breadcrumbs__btn${isLeaf ? ' breadcrumbs__leaf' : ''}${isActive ? ' is-active' : ''}`}
              onClick={() => {
                if (isActive) {
                  setMenu(null);
                  return;
                }
                if (isLeaf) {
                  setMenu({ kind: 'symbols', segIdx: i, dirPath: '.', entries: [] });
                } else {
                  void openDirMenu(i, dirPath);
                }
              }}
              title={isLeaf ? 'Document symbols' : `Browse ${part}`}
            >
              {isLeaf && (
                <span className="breadcrumbs__icon">
                  <Codicon name="file-code" size={13} />
                </span>
              )}
              <span>{part}</span>
            </button>
          </span>
        );
      })}
      {menu && (
        <div className="breadcrumbs__menu" role="menu" data-testid="breadcrumbs-menu">
          {menu.kind === 'dir' ? (
            menu.entries.length === 0 ? (
              <div className="breadcrumbs__menu-empty">Empty folder</div>
            ) : (
              menu.entries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  role="menuitem"
                  className="breadcrumbs__menu-item"
                  onClick={() => {
                    if (entry.isDir) {
                      void openDirMenu(menu.segIdx, entry.path);
                    } else {
                      setMenu(null);
                      onOpenFile(entry.path, entry.name);
                    }
                  }}
                >
                  <Codicon name={entry.isDir ? 'folder' : 'file-code'} size={13} />
                  <span>{entry.name}</span>
                </button>
              ))
            )
          ) : outline.length === 0 ? (
            <div className="breadcrumbs__menu-empty">No symbols in this file</div>
          ) : (
            outline.map((sym, idx) => (
              <button
                key={`${sym.name}:${sym.line}:${idx}`}
                type="button"
                role="menuitem"
                className="breadcrumbs__menu-item"
                onClick={() => {
                  setMenu(null);
                  onRevealLine(sym.line);
                }}
              >
                <Codicon name={outlineIconForKind(sym.kind)} size={13} />
                <span>{sym.name}</span>
                <span className="breadcrumbs__menu-line">Ln {sym.line}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function InputPromptModal({
  title,
  subtitle,
  placeholder,
  initialValue,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  subtitle: string;
  placeholder: string;
  initialValue: string;
  confirmLabel: string;
  onConfirm: (value: string) => void | Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useFocusTrap(dialogRef);

  useEffect(() => {
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="scrim scrim--center"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="modal"
        onMouseDown={(e) => e.stopPropagation()}
        data-testid="input-prompt-modal"
      >
        <div className="modal__head">
          <div>
            <div className="modal__title">{title}</div>
            <div className="modal__sub">{subtitle}</div>
          </div>
          <button type="button" className="mini" onClick={onClose}>
            Cancel
          </button>
        </div>
        <div className="modal__body">
          <input
            ref={inputRef}
            className="vsinput"
            data-testid="input-prompt-field"
            value={value}
            placeholder={placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && value.trim()) {
                e.preventDefault();
                void onConfirm(value);
              }
            }}
          />
        </div>
        <div className="modal__foot">
          <button
            type="button"
            className="vsbutton"
            data-testid="input-prompt-submit"
            disabled={!value.trim()}
            onClick={() => void onConfirm(value)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function ActivityButton({
  view,
  current,
  sidebarVisible,
  onSelect,
  onToggle,
  title,
  badge,
  children,
}: {
  view: SidebarView;
  current: SidebarView;
  sidebarVisible: boolean;
  onSelect: (v: SidebarView) => void;
  onToggle: () => void;
  title: string;
  badge?: number;
  children: React.ReactNode;
}) {
  const active = sidebarVisible && current === view;
  return (
    <button
      type="button"
      className={`activitybar__item${active ? ' activitybar__item--active' : ''}`}
      onClick={() => {
        if (active) onToggle();
        else onSelect(view);
      }}
      title={title}
    >
      {children}
      {badge !== undefined && badge > 0 && <span className="activitybar__badge">{badge > 99 ? '99+' : badge}</span>}
    </button>
  );
}

function flattenTree(nodes: Array<{ name: string; path: string; isDir: boolean; children?: any[] }>): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  const walk = (list: any[]) => {
    for (const n of list) {
      if (n.isDir) {
        if (n.children) walk(n.children);
      } else {
        out.push({ name: n.name, path: n.path });
      }
    }
  };
  walk(nodes);
  return out;
}
