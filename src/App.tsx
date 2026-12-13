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
import { RunView } from './components/RunView';
import { EcosystemView } from './components/EcosystemView';
import { SplashScreen } from './components/SplashScreen';
import { EcosystemWizard } from './components/EcosystemWizard';
import { Codicon, IconFileCode } from './components/icons';
import { IdeContext, initialState, loadIdeSession, reducer, saveIdeSession, type SidebarView } from './state/ide';
import { setupMonaco, applyTheme } from './lib/monaco-setup';
import { LspClient, pathToUri } from './lib/lsp';
import { uriToPath } from './lib/uri';
import { AiClient, statusToAction, type Proposal } from './lib/ai';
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
import { registerSpid3rInlineCompletion, setInlineCompletionEnabled, getAiAcceptanceTelemetry } from './lib/completion';
import {
  api,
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
  type SearchMatch,
} from './lib/api';

interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error' | 'success' | 'warning';
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [cursor, setCursor] = useState({ line: 1, column: 1, selected: 0 });
  const [palette, setPalette] = useState<'commands' | 'files' | null>(null);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [outline, setOutline] = useState<Array<{ name: string; kind: number; line: number }>>([]);
  const [booted, setBooted] = useState(false);

  const searchParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const wizardParam = searchParams?.get('wizard');
  const forceWizard = wizardParam === '1' || (Boolean(searchParams?.has('wizard')) && wizardParam !== '0');
  const forceSplash = Boolean(searchParams?.has('splash'));
  const isAutomated =
    typeof navigator !== 'undefined' && Boolean(navigator.webdriver) && !forceSplash && !forceWizard;
  const [showSplash, setShowSplash] = useState(() => !isAutomated && !forceWizard);
  const [wizardOpen, setWizardOpen] = useState(() => !isAutomated && forceWizard);
  const [ecoProjects, setEcoProjects] = useState<EcosystemProjectMeta[]>([]);
  const [ecoBusy, setEcoBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [contentMatches, setContentMatches] = useState<SearchMatch[]>([]);
  const [searchBusy, setSearchBusy] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const manageRef = useRef<HTMLDivElement>(null);

  const openPalette = useCallback((mode: 'commands' | 'files', initialQuery = '') => {
    setPaletteQuery(initialQuery);
    setPalette(mode);
  }, []);

  /** First-run model manager (Phase 8). */
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupTarget, setSetupTarget] = useState<string | null>(null);
  const openSetup = useCallback((modelId?: string) => {
    setSetupTarget(modelId ?? null);
    setSetupOpen(true);
  }, []);
  const [providersOpen, setProvidersOpen] = useState(false);
  const openProviders = useCallback(() => setProvidersOpen(true), []);
  const [storageHubOpen, setStorageHubOpen] = useState(false);
  const [storageHubTab, setStorageHubTab] = useState<StorageHubTab>('storage');
  const [toolchainOpen, setToolchainOpen] = useState(false);
  const [toolchainBannerDismissed, setToolchainBannerDismissed] = useState(false);
  const openStorageHub = useCallback((initialTab: StorageHubTab = 'storage') => {
    setSetupOpen(false);
    setProvidersOpen(false);
    setToolchainOpen(false);
    setStorageHubTab(initialTab);
    setStorageHubOpen(true);
  }, []);
  const openToolchain = useCallback(() => {
    setSetupOpen(false);
    setProvidersOpen(false);
    setStorageHubOpen(false);
    setToolchainOpen(true);
  }, []);
  const [sidebarWidth, setSidebarWidth] = useState(256);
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
    setToasts((t) => [...t, { id, message, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4600);
  }, []);

  const pushOutput = useCallback(
    (lines: Array<{ kind: any; text: string }>) => dispatch({ type: 'appendOutput', lines }),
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
        const max = Math.max(280, Math.min(760, window.innerWidth - 320));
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

      // Ghost-text provider (Phase 5). Registered once, after the language is
      // set up; the getter resolves the live AI client per request.
      registerSpid3rInlineCompletion(monaco, 'spid3r', () => aiRef.current);

      try {
        const info = await api.info();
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
        if (eco && !cancelled) {
          setEcoProjects(eco.projects);
          let activeEco = eco.active;
          const savedSession = loadIdeSession();
          if (
            savedSession?.slug &&
            savedSession.slug !== activeEco.slug &&
            !forceWizard &&
            eco.projects.some((p) => p.slug === savedSession.slug)
          ) {
            try {
              const switched = await api.ecosystemSelect({ slug: savedSession.slug });
              activeEco = switched.project;
            } catch {
              /* fall back to bridge default */
            }
          }
          dispatch({
            type: 'setEcosystem',
            patch: {
              mode: activeEco.mode,
              projectName: activeEco.name,
              slug: activeEco.slug,
              webServerUrl: eco.servers.web.url || null,
              mobilePreviewUrl: eco.servers.mobilePreview.url || null,
              previewUrl: eco.servers.web.url
                ? '/eco-preview/web/'
                : eco.servers.mobilePreview.url
                  ? '/eco-preview/mobile-preview/'
                  : null,
            },
          });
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
            if (Array.isArray(savedSession.tabs) && savedSession.tabs.length > 0) {
              for (const rel of savedSession.tabs) {
                try {
                  const fileRes = await api.readFile(rel);
                  const name = rel.split('/').pop() || rel;
                  dispatch({
                    type: 'openTab',
                    tab: {
                      path: rel,
                      name,
                      content: fileRes.content,
                      savedContent: fileRes.content,
                      language: languageForPath(rel),
                    },
                  });
                } catch {
                  /* skip deleted file from prior session */
                }
              }
              if (savedSession.activePath) {
                dispatch({ type: 'activateTab', path: savedSession.activePath });
              }
              if (savedSession.splitPath) {
                dispatch({ type: 'setSplitPath', path: savedSession.splitPath });
              }
            }
          }
        }
      } catch (err) {
        toast(`Bridge unreachable: ${(err as Error).message}`, 'error');
      }

      if (cancelled) return;
      const lsp = new LspClient({
        onStatusChange: (status) => {
          dispatch({ type: 'setLspStatus', status });
          // A restarted or reconnected server has no documents, so every provider
          // would return nothing until the buffers are announced again.
          if (status === 'ready') {
            setTimeout(() => {
              const docs = stateRef.current.tabs.map((t) => ({ uri: pathToUri(t.path), text: t.content }));
              if (docs.length) lspRef.current?.reopenDocuments(docs);
            }, 150);
          }
        },
        onLog: (msg) => msg && pushOutput([{ kind: 'info', text: `[lsp] ${msg}` }]),
        // Never let a navigation miss look like a missing feature.
        onNotice: (message) => toast(message, 'info'),
        onDiagnostics: (uri, markers) => {
          const path = uriToPath(uri);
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

          const model = monaco.editor.getModels().find((mm) => mm.uri.toString() === uri);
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
                ? 'the bridge is not running — start Spid3r Studio (start.bat); this panel reconnects by itself'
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
    setInlineCompletionEnabled(state.ai.enabled);
    if (!state.ai.enabled) aiRef.current?.stop();
  }, [state.ai.enabled]);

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
    if (!booted) return;
    saveIdeSession({
      slug: state.ecosystem.slug,
      tabs: state.tabs.map((t) => t.path),
      activePath: state.activePath,
      splitPath: state.splitPath,
      sidebarView: state.sidebarView,
      sidebarVisible: state.sidebarVisible,
      panelTab: state.panelTab,
      panelVisible: state.panelVisible,
      aiChatVisible: state.aiChatVisible,
      aiChatWidth: state.aiChatWidth,
    });
  }, [
    booted,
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
  ]);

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
    async (path: string, name: string) => {
      const existing = stateRef.current.tabs.find((t) => t.path === path);
      if (existing) {
        dispatch({ type: 'activateTab', path });
        if (window.matchMedia('(max-width: 860px)').matches) {
          dispatch({ type: 'setSidebarVisible', visible: false });
        }
        return;
      }
      try {
        const res = await api.readFile(path);
        dispatch({
          type: 'openTab',
          tab: { path, name, content: res.content, savedContent: res.content, language: languageForPath(path) },
        });
        if (isSpid3rSource(path)) {
          lspRef.current?.openDocument(pathToUri(path), res.content);
        }
        if (window.matchMedia('(max-width: 860px)').matches) {
          dispatch({ type: 'setSidebarVisible', visible: false });
        }
      } catch (err) {
        toast(`Could not open ${name}: ${(err as Error).message}`, 'error');
      }
    },
    [toast]
  );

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

  const closeTabSafe = useCallback((path: string) => {
    const tab = stateRef.current.tabs.find((t) => t.path === path);
    if (tab && tab.content !== tab.savedContent) {
      if (!window.confirm(`"${tab.name}" has unsaved changes. Close without saving?`)) return;
    }
    if (isSpid3rSource(path)) lspRef.current?.closeDocument(pathToUri(path));
    dispatch({ type: 'closeTab', path });
  }, []);

  const handleTabRenamed = useCallback((from: string, to: string, content: string) => {
    if (isSpid3rSource(from)) lspRef.current?.closeDocument(pathToUri(from));
    if (isSpid3rSource(to)) lspRef.current?.openDocument(pathToUri(to), content);
  }, []);

  const saveActive = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return;
    try {
      await api.writeFile(tab.path, tab.content);
      dispatch({ type: 'markSaved', path: tab.path, content: tab.content });
      dispatch({ type: 'setStatus', status: `Saved ${tab.name}` });
      if (isSpid3rSource(tab.path)) void checkFile(tab.path);
    } catch (err) {
      toast(`Save failed: ${(err as Error).message}`, 'error');
    }
  }, [toast]);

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
      try {
        if (req.file) {
          const tab = stateRef.current.tabs.find((t) => t.path === req.file);
          if (tab && tab.content !== tab.savedContent) {
            await api.writeFile(tab.path, tab.content);
            dispatch({ type: 'markSaved', path: tab.path, content: tab.content });
          }
        }
        pushOutput([{ kind: 'command', text: req.displayCommand }]);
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
        if (res.stdout.trim()) lines.push({ kind: 'stdout', text: res.stdout.trimEnd() });
        if (res.stderr.trim()) lines.push({ kind: 'stderr', text: res.stderr.trimEnd() });
        lines.push({
          kind: res.code === 0 ? 'success' : 'error',
          text: `Process exited with code ${res.code}${res.durationMs ? ` in ${res.durationMs}ms` : ''}`,
        });
        pushOutput(lines);
        return { ok: res.code === 0, code: res.code, stdout: res.stdout, stderr: res.stderr, durationMs: res.durationMs };
      } catch (err) {
        const message = (err as Error).message;
        pushOutput([{ kind: 'error', text: `Command failed: ${message}` }]);
        return { ok: false, code: -1, stdout: '', stderr: message, error: message };
      }
    },
    [pushOutput]
  );

  // ------------------------------------------------------------ run

  const stopRun = useCallback(() => {
    // Bump the id first so the process we are about to kill is treated as stale.
    runIdRef.current++;
    execRef.current?.kill();
    execRef.current = null;
    dispatch({ type: 'setRunning', running: false });
    pushOutput([{ kind: 'info', text: '— stopped —' }]);
    writeToTerminal('\r\n\x1b[33m— stopped —\x1b[0m\r\n');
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

      // Persist first so the compiler sees exactly what is on screen.
      if (tab.content !== tab.savedContent) {
        await api.writeFile(tab.path, tab.content).catch(() => {});
        dispatch({ type: 'markSaved', path: tab.path, content: tab.content });
      }

      const engine = withProfile ? 'vm' : stateRef.current.engine;
      const jit = stateRef.current.jit;
      const cmdText = `spid3r run --engine=${engine}${engine === 'vm' && !withProfile ? ` --jit=${jit}` : ''}${withProfile ? ' --prof' : ''} ${tab.path}`;

      dispatch({ type: 'setRunning', running: true });
      dispatch({ type: 'setPanelVisible', visible: true });
      dispatch({ type: 'setPanelTab', tab: withProfile ? 'output' : 'terminal' });
      pushOutput([{ kind: 'command', text: cmdText }]);
      writeToTerminal(`\r\n\x1b[36m$ ${cmdText}\x1b[0m\r\n`);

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
        if (parts.length) pushOutput(parts.map((text) => ({ kind, text })));
      };

      const runId = ++runIdRef.current;

      const handle = streamExec(
        { action: withProfile ? 'run-prof' : 'run', file: tab.path, engine, jit },
        {
          onStdout: (chunk) => {
            captured += chunk;
            emitLines(chunk, 'stdout');
            writeToTerminal(chunk);
          },
          onStderr: (chunk) => {
            captured += chunk;
            emitLines(chunk, 'stderr');
            writeToTerminal(`\x1b[31m${chunk}\x1b[0m`);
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
              },
            ]);
            writeToTerminal(
              code === 0
                ? `\x1b[32m✓ Process exited with code ${code}${durationMs ? ` in ${durationMs}ms` : ''}\x1b[0m\r\n`
                : `\x1b[31m✕ Process exited with code ${code}${durationMs ? ` in ${durationMs}ms` : ''}\x1b[0m\r\n`
            );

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
    [pushOutput, toast]
  );

  /** Compiles and disassembles so the Bytecode pane has content. */
  const loadBytecode = useCallback(
    async (path: string) => {
      try {
        const compile = await api.exec({ action: 'compile', file: path });
        if (compile.code !== 0) {
          pushOutput([{ kind: 'error', text: compile.stderr || 'compile failed' }]);
          return;
        }
        const outFile = path.replace(/\.(matrix|mt)$/, '.matrixc');
        const disasm = await api.exec({ action: 'disasm', file: outFile });
        const sections = parseDisasm(disasm.stdout);
        dispatch({ type: 'setDisasm', disasm: sections });
        dispatch({ type: 'setPanelTab', tab: 'bytecode' });
      } catch (err) {
        toast(`Disassembly failed: ${(err as Error).message}`, 'error');
      }
    },
    [pushOutput, toast]
  );

  const runCoverage = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return;
    const res = await api.exec({ action: 'run-coverage', file: tab.path, engine: stateRef.current.engine });
    const rows = parseCoverage(res.stdout);
    dispatch({ type: 'setCoverage', coverage: rows });
    pushOutput([{ kind: 'info', text: res.stdout.trim() }]);
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
  }, [pushOutput]);

  const buildNative = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return;
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    pushOutput([{ kind: 'command', text: `spid3r build ${tab.path} --release` }]);
    const res = await api.exec({ action: 'build', file: tab.path });
    pushOutput([
      { kind: res.code === 0 ? 'success' : 'error', text: (res.stdout + res.stderr).trim() || `exit ${res.code}` },
    ]);
    toast(res.code === 0 ? 'Native build complete' : 'Build failed', res.code === 0 ? 'success' : 'error');
  }, [pushOutput, toast]);

  const bundleWasm = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return;
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    pushOutput([{ kind: 'command', text: `spid3r bundle ${tab.path} --target wasm` }]);
    const res = await api.exec({ action: 'bundle-wasm', file: tab.path });
    pushOutput([
      { kind: res.code === 0 ? 'success' : 'error', text: (res.stdout + res.stderr).trim() || `exit ${res.code}` },
    ]);
    toast(res.code === 0 ? 'WASM bundle complete' : 'Bundle failed', res.code === 0 ? 'success' : 'error');
  }, [pushOutput, toast]);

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
    if (stateRef.current.running) {
      toast('Stop the current run before comparing engines.', 'warning');
      return;
    }
    if (tab.content !== tab.savedContent) {
      await api.writeFile(tab.path, tab.content).catch(() => {});
      dispatch({ type: 'markSaved', path: tab.path, content: tab.content });
    }

    const comparisonId = ++runIdRef.current;
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    dispatch({ type: 'setRunning', running: true });
    pushOutput([{ kind: 'command', text: `comparing engines on ${tab.path}` }]);

    const engines = ['tree', 'vm', 'native'] as const;
    const results: Array<{ engine: string; ms: number; code: number; firstLine: string; output: string }> = [];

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

    // Only clear the flag if nothing else has started in the meantime.
    if (comparisonId === runIdRef.current) dispatch({ type: 'setRunning', running: false });

    const fastest = Math.min(...results.map((r) => r.ms));
    pushOutput([{ kind: 'info', text: '' }, { kind: 'info', text: 'ENGINE      TIME      EXIT   FIRST LINE' }]);
    for (const r of results) {
      const bar = r.ms === fastest ? ' ← fastest' : '';
      pushOutput([
        {
          kind: r.code === 0 ? 'stdout' : 'error',
          text: `${r.engine.padEnd(10)} ${String(r.ms + 'ms').padStart(7)}   ${String(r.code).padStart(3)}   ${r.firstLine}${bar}`,
        },
      ]);
    }

    // A divergence in stdout between engines is a compiler bug worth shouting about.
    const outputs = new Set(results.map((r) => r.output));
    pushOutput([
      outputs.size === 1
        ? { kind: 'success', text: 'All engines produced identical output.' }
        : { kind: 'error', text: 'Divergence: engines produced different output — investigate.' },
    ]);
  }, [pushOutput, toast]);

  const formatActive = useCallback(async () => {
    const tab = stateRef.current.tabs.find((t) => t.path === stateRef.current.activePath);
    if (!tab) return;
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
        pushOutput([{ kind: 'info', text: 'No .matrix files under the workspace root.' }]);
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

  /** Takes back the last AI change to a file cleanly without clobbering unrelated edits. */
  const undoAiChange = useCallback(
    async (path: string): Promise<boolean> => {
      const target = normalizeWorkspacePath(path);
      const record = journalRef.current.peekUndo(target);
      if (!record) {
        toast(`Nothing to undo in ${target} — the assistant has no change recorded for it.`, 'info');
        return false;
      }
      const current = currentTextOf(target);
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
    [currentTextOf, setBufferContent, toast]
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
      const current = currentTextOf(target);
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
    [currentTextOf, setBufferContent, toast]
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
      const current = currentTextOf(target);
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
    [currentTextOf, setBufferContent, toast]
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

  const debugActive = useCallback(() => {
    dispatch({ type: 'setPanelVisible', visible: true });
    dispatch({ type: 'setPanelTab', tab: 'output' });
    pushOutput([
      { kind: 'info', text: 'Debug adapter is available (spid3r debug --dap).' },
      {
        kind: 'info',
        text: 'The DAP bridge is wired and verified; the step/variable UI is the next milestone.',
      },
    ]);
    toast('Debug adapter detected — UI coming next', 'info');
  }, [pushOutput, toast]);

  // ------------------------------------------------------------ outline

  useEffect(() => {
    const tab = state.tabs.find((t) => t.path === state.activePath);
    if (!tab || state.lspStatus !== 'ready') {
      setOutline([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      const syms = await lspRef.current?.documentSymbols(pathToUri(tab.path));
      if (cancelled || !syms) return;
      const flat: Array<{ name: string; kind: number; line: number }> = [];
      const walk = (items: any[], depth: number) => {
        for (const s of items) {
          flat.push({ name: '  '.repeat(depth) + s.name, kind: s.kind, line: (s.selectionRange || s.range).start.line + 1 });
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
      const res = await api.listDir('.');
      const toNode = (e: { name: string; path: string; isDir: boolean }) => ({
        name: e.name,
        path: e.path,
        isDir: e.isDir,
        children: e.isDir ? [] : undefined,
        expanded: false,
      });
      dispatch({ type: 'setTree', tree: res.items.map(toNode), rootPath: res.path });
      const eco = await api.ecosystemStatus().catch(() => null);
      if (eco) setEcoProjects(eco.projects);
    } catch (err) {
      toast(`Could not refresh workspace: ${(err as Error).message}`, 'error');
    }
  }, [toast]);

  const applyEcosystemSwitch = useCallback(
    async (res: EcosystemSwitchResponse) => {
      for (const tab of stateRef.current.tabs) {
        if (isSpid3rSource(tab.path)) lspRef.current?.closeDocument(pathToUri(tab.path));
      }
      dispatch({
        type: 'resetWorkspace',
        rootPath: res.workspace,
        mode: res.project.mode,
        projectName: res.project.name,
        slug: res.project.slug,
      });
      lspRef.current?.restart(wsUrl('/lsp'));
      aiRef.current?.reconnect();

      const treeRes = await api.listDir('.');
      const toNode = (e: { name: string; path: string; isDir: boolean }) => ({
        name: e.name,
        path: e.path,
        isDir: e.isDir,
        children: e.isDir ? [] : undefined,
        expanded: false,
      });
      dispatch({ type: 'setTree', tree: treeRes.items.map(toNode), rootPath: res.workspace });

      for (const rel of res.openFiles) {
        try {
          const f = await api.readFile(rel);
          const name = rel.split('/').pop() || rel;
          dispatch({
            type: 'openTab',
            tab: { path: rel, name, content: f.content, savedContent: f.content, language: languageForPath(rel) },
          });
          if (isSpid3rSource(rel)) {
            setTimeout(() => lspRef.current?.openDocument(pathToUri(rel), f.content), 350);
          }
        } catch {
          /* skip missing optional file */
        }
      }
      if (res.activeFile) dispatch({ type: 'activateTab', path: res.activeFile });

      const eco = await api.ecosystemStatus().catch(() => null);
      if (eco) setEcoProjects(eco.projects);

      if (res.project.mode === 'mobile' || res.project.mode === 'native' || res.project.mode === 'web' || res.project.mode === 'combined') {
        dispatch({ type: 'setSidebarView', view: 'ecosystem' });
      } else {
        dispatch({ type: 'setSidebarView', view: 'explorer' });
      }
      try {
        sessionStorage.setItem('spid3r.ide.wizardDone', '1');
      } catch {
        /* ignore */
      }
      setWizardOpen(false);
      toast(`Opened ${res.project.name} (${res.project.mode})`, 'success');
    },
    [toast]
  );

  const handleCreateEcosystem = useCallback(
    async (mode: EcosystemMode, name: string) => {
      setEcoBusy(true);
      try {
        const res = await api.ecosystemCreate({ mode, name });
        await applyEcosystemSwitch(res);
      } catch (err) {
        toast(`Could not create project: ${(err as Error).message}`, 'error');
      } finally {
        setEcoBusy(false);
      }
    },
    [applyEcosystemSwitch, toast]
  );

  const handleSelectEcosystem = useCallback(
    async (slug: string) => {
      setEcoBusy(true);
      try {
        const res = await api.ecosystemSelect({ slug });
        await applyEcosystemSwitch(res);
      } catch (err) {
        toast(`Could not switch project: ${(err as Error).message}`, 'error');
      } finally {
        setEcoBusy(false);
      }
    },
    [applyEcosystemSwitch, toast]
  );

  useEffect(() => {
    if (state.sidebarVisible && state.sidebarView === 'search') {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [state.sidebarVisible, state.sidebarView]);

  useEffect(() => {
    if (!state.sidebarVisible || state.sidebarView !== 'search') return;
    const q = searchQuery.trim();
    if (!q) {
      setContentMatches([]);
      setSearchBusy(false);
      return;
    }
    let cancelled = false;
    setSearchBusy(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.search(q);
        if (!cancelled) setContentMatches(res.matches);
      } catch {
        if (!cancelled) setContentMatches([]);
      } finally {
        if (!cancelled) setSearchBusy(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery, state.sidebarVisible, state.sidebarView]);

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

  // ------------------------------------------------------------ keyboard

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && e.shiftKey && key === 'p') {
        e.preventDefault();
        openPalette('commands');
      } else if (mod && e.shiftKey && key === 'e') {
        e.preventDefault();
        dispatch({ type: 'setSidebarView', view: 'explorer' });
      } else if (mod && e.shiftKey && key === 'f') {
        e.preventDefault();
        dispatch({ type: 'setSidebarView', view: 'search' });
      } else if (mod && e.shiftKey && key === 'd') {
        e.preventDefault();
        dispatch({ type: 'setSidebarView', view: 'run' });
      } else if (mod && e.shiftKey && key === 'm') {
        e.preventDefault();
        dispatch({ type: 'setPanelTab', tab: 'problems' });
      } else if (mod && e.shiftKey && key === 'b') {
        e.preventDefault();
        void buildNative();
      } else if (mod && e.altKey && key === 'i') {
        e.preventDefault();
        dispatch({ type: 'setAiChatVisible', visible: !stateRef.current.aiChatVisible });
      } else if (mod && e.altKey && key === 'n') {
        e.preventDefault();
        setWizardOpen(true);
      } else if (mod && !e.shiftKey && key === 'p') {
        e.preventDefault();
        openPalette('files');
      } else if (mod && !e.shiftKey && key === 's') {
        e.preventDefault();
        void saveActive();
      } else if (mod && !e.shiftKey && key === 'j') {
        e.preventDefault();
        dispatch({ type: 'togglePanel' });
      } else if (mod && !e.shiftKey && key === 'b') {
        e.preventDefault();
        dispatch({ type: 'toggleSidebar' });
      } else if (mod && e.key === '`') {
        e.preventDefault();
        dispatch({ type: 'setPanelTab', tab: 'terminal' });
      } else if (e.key === 'F5' && !e.shiftKey) {
        e.preventDefault();
        void runActive();
      } else if (e.key === 'F5' && e.shiftKey) {
        e.preventDefault();
        stopRun();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saveActive, runActive, stopRun, buildNative, openPalette]);

  // ------------------------------------------------------------ commands

  const editorAction = useCallback((id: string) => {
    window.dispatchEvent(new CustomEvent('spid3r:editor-action', { detail: { id } }));
  }, []);

  const commands: Command[] = useMemo(
    () => [
      {
        id: 'ecosystem.wizard',
        title: 'File: New Ecosystem Project…',
        group: 'File',
        detail: 'Ctrl+Alt+N',
        run: () => setWizardOpen(true),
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
        run: () => openToolchain(),
      },
      {
        id: 'file.newFile',
        title: 'File: New File',
        group: 'File',
        run: () => window.dispatchEvent(new Event('spid3r:explorer-new-file')),
      },
      {
        id: 'file.newFolder',
        title: 'File: New Folder',
        group: 'File',
        run: () => window.dispatchEvent(new Event('spid3r:explorer-new-folder')),
      },
      { id: 'file.save', title: 'File: Save', group: 'File', detail: 'Ctrl+S', run: () => void saveActive() },
      {
        id: 'file.close',
        title: 'File: Close Editor',
        group: 'File',
        run: () => {
          const p = stateRef.current.activePath;
          if (p) closeTabSafe(p);
        },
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
      { id: 'run.debug', title: 'Spid3r: Start Debug Session', group: 'Spid3r', run: debugActive },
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
      { id: 'ai.complete', title: 'AI: Complete Current File (streaming test)', group: 'AI', run: () => void aiTestCompletion() },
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
        run: () => dispatch({ type: 'setPanelTab', tab: 'terminal' }),
      },
      {
        id: 'view.preview',
        title: 'View: Show Live Web / Mobile Preview',
        group: 'View',
        run: () => dispatch({ type: 'setPanelTab', tab: 'preview' }),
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
          applyTheme(next);
        },
      },
      {
        id: 'help.shortcuts',
        title: 'Preferences: Keyboard Shortcuts',
        group: 'Preferences',
        run: () => setShortcutsOpen(true),
      },
      {
        id: 'help.about',
        title: 'Help: About Spid3r Studio',
        group: 'Help',
        run: () =>
          toast(
            `Spid3r Studio 0.1.0 · ${stateRef.current.spid3rVersion ? `spid3r v${stateRef.current.spid3rVersion}` : 'spid3r'}`,
            'info'
          ),
      },
    ],
    [
      saveActive,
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
      aiTestCompletion,
      aiShowStatus,
      aiShowProject,
      aiShowPerf,
      queueAi,
      aiFixProblems,
      openSetup,
      openProviders,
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
    return [
      {
        label: 'File',
        items: [
          item('ecosystem.wizard', 'New Ecosystem Project…'),
          item('file.newFile', 'New File'),
          item('file.newFolder', 'New Folder'),
          'separator',
          item('file.save', 'Save', { disabled: !state.activePath }),
          item('file.close', 'Close Editor', { disabled: !state.activePath }),
          'separator',
          item('theme.toggle', 'Toggle Light / Dark Theme'),
          item('ai.models', 'AI Model Setup…'),
          item('ai.providers', 'Custom API Providers…'),
        ],
      },
      {
        label: 'Edit',
        items: [
          item('edit.undo', 'Undo'),
          item('edit.redo', 'Redo'),
          'separator',
          item('edit.cut', 'Cut'),
          item('edit.copy', 'Copy'),
          item('edit.paste', 'Paste'),
          'separator',
          item('edit.find', 'Find'),
          item('edit.replace', 'Replace'),
          'separator',
          item('edit.comment', 'Toggle Line Comment'),
          item('format.document', 'Format Document'),
        ],
      },
      {
        label: 'Selection',
        items: [
          item('selection.all', 'Select All'),
          item('selection.expand', 'Expand Selection'),
          item('selection.shrink', 'Shrink Selection'),
          'separator',
          item('selection.copyUp', 'Copy Line Up'),
          item('selection.copyDown', 'Copy Line Down'),
          item('selection.moveUp', 'Move Line Up'),
          item('selection.moveDown', 'Move Line Down'),
          'separator',
          item('selection.cursorAbove', 'Add Cursor Above'),
          item('selection.cursorBelow', 'Add Cursor Below'),
        ],
      },
      {
        label: 'View',
        items: [
          item('palette.commands', 'Command Palette…'),
          'separator',
          item('view.explorer', 'Explorer'),
          item('view.search', 'Search'),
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
          'separator',
          item('theme.toggle', 'Toggle Light / Dark Theme'),
        ],
      },
      {
        label: 'Go',
        items: [
          item('go.file', 'Go to File…'),
          item('go.line', 'Go to Line/Column…'),
          item('go.symbol', 'Go to Symbol in Editor…'),
          item('go.definition', 'Go to Definition'),
        ],
      },
      {
        label: 'Run',
        items: [
          item('run.file', 'Run File', { disabled: !state.activePath }),
          item('run.debug', 'Debug (DAP)', { disabled: !state.activePath }),
          item('run.stop', 'Stop', { disabled: !state.running }),
          'separator',
          item('run.profile', 'Profile', { disabled: !state.activePath }),
          item('run.coverage', 'Measure Coverage', { disabled: !state.activePath }),
          item('run.compare', 'Compare All Engines', { disabled: !state.activePath }),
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
          item('build.native', 'Build Native Executable', { disabled: !state.activePath }),
          item('build.wasm', 'Bundle to WebAssembly', { disabled: !state.activePath }),
          item('run.bytecode', 'Show Bytecode', { disabled: !state.activePath }),
        ],
      },
      {
        label: 'Terminal',
        items: [
          item('view.terminal', 'New Terminal'),
          item('run.file', 'Run Active File', { disabled: !state.activePath }),
          item('build.native', 'Run Build Task', { disabled: !state.activePath }),
        ],
      },
      {
        label: 'Help',
        items: [
          item('palette.commands', 'Show All Commands'),
          item('ai.status', 'AI: Show Status and Models'),
          item('lsp.restart', 'Restart Language Server'),
          'separator',
          item('help.about', 'About'),
        ],
      },
    ];
  }, [cmdMap, state.activePath, state.running, state.sidebarVisible, state.panelVisible, state.aiChatVisible, state.engine, state.jit]);

  const files = useMemo(
    () => flattenTree(state.tree).map((f) => ({ path: f.path, name: f.name })),
    [state.tree]
  );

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
    : Math.min(state.aiChatWidth, Math.max(280, Math.floor(viewportWidth * 0.32)));

  // ------------------------------------------------------------ render

  const ctx = useMemo(() => ({ state, dispatch }), [state]);

  return (
    <IdeContext.Provider value={ctx}>
      <div className="shell">
        <div className="titlebar">
          <div className="titlebar__left">
            <img src="/company_logo.png" alt="Spid3r" className="titlebar__logo-img" />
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
              onClick={() => setWizardOpen(true)}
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
              badge={errorCount > 0 ? errorCount : undefined}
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
                      setWizardOpen(true);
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
                      setShortcutsOpen(true);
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
                      applyTheme(next);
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
                <Explorer onOpenFile={openFile} onToast={toast} onTabRenamed={handleTabRenamed} />
              )}
              {state.sidebarView === 'search' && (
                <>
                  <div className="sidebar__header">
                    <span>Search</span>
                  </div>
                  <div className="searchview__box">
                    <input
                      ref={searchInputRef}
                      className="vsinput"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search across files (code & names)"
                      aria-label="Search across files"
                    />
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
                        <div className="searchview__summary">
                          {contentMatches.length} {contentMatches.length === 1 ? 'result' : 'results'} in {groupedContentMatches.length} {groupedContentMatches.length === 1 ? 'file' : 'files'}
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
                        {searchMatches.length > 0 && groupedContentMatches.length === 0 && (
                          <div className="tree" tabIndex={0}>
                            {searchMatches.map((f) => (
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
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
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
                            style={{ paddingLeft: 12 }}
                            onClick={() => {
                              const path = state.activePath;
                              if (path)
                                window.dispatchEvent(
                                  new CustomEvent('spid3r:reveal', { detail: { path, line: s.line, column: 1 } })
                                );
                            }}
                          >
                            <span className="tree__icon" style={{ color: '#B180D7' }}>
                              <Codicon name="symbol-method" size={14} />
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
                />
              )}
              {state.sidebarView === 'ecosystem' && (
                <EcosystemView
                  onOpenWizard={() => setWizardOpen(true)}
                  onRefreshTree={refreshWorkspaceTree}
                  onToast={toast}
                  onOpenStorageHub={openStorageHub}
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
              onOpenPreview={() => {
                dispatch({ type: 'setPanelVisible', visible: true });
                dispatch({ type: 'setPanelTab', tab: 'preview' });
              }}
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
            <Breadcrumbs path={state.activePath} folderName={folderName} />
            {booted && !state.spid3rAvailable && !toolchainBannerDismissed && (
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
            <Editor
              onCursorChange={(line, column, selected) => setCursor({ line, column, selected })}
              onSave={() => void saveActive()}
              onFormat={() => void formatActive()}
              onOpenPalette={() => openPalette('commands')}
              onQuickOpen={() => openPalette('files')}
              onOpenWizard={() => setWizardOpen(true)}
              onContentChange={handleContentChange}
            />
            <Panel
              onOpenFile={openFile}
              onClose={() => dispatch({ type: 'setPanelVisible', visible: false })}
              onDiagnose={diagnoseProblem}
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
                  onMouseDown={(e) => {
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
                onCreateFile={createFileFromAi}
                onUpdateFile={updateFileFromAi}
                onRunCommand={runSpid3rCommand}
                onOpenSetup={openSetup}
                onOpenProviders={openProviders}
                onToast={toast}
              />
            </aside>
          )}
        </div>

        <StatusBar
          cursor={cursor}
          onRestartLsp={() => {
            const docs = state.tabs
              .filter((t) => isSpid3rSource(t.path))
              .map((t) => ({ uri: pathToUri(t.path), text: t.content }));
            lspRef.current?.restart(wsUrl('/lsp'));
            setTimeout(() => lspRef.current?.reopenDocuments(docs), 700);
          }}
          onShowOutput={() => dispatch({ type: 'setPanelTab', tab: 'output' })}
          onOpenPalette={(q) => openPalette('commands', q || '')}
          onOpenWizard={() => setWizardOpen(true)}
          onOpenToolchain={openToolchain}
          onNotify={(msg) => toast(msg, 'info')}
        />
      </div>

      {palette && (
        <Palette
          mode={palette}
          initialQuery={paletteQuery}
          commands={commands}
          files={files}
          onOpenFile={openFile}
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
          onDone={() => {
            setShowSplash(false);
            try {
              const seen = sessionStorage.getItem('spid3r.ide.wizardDone') === '1';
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
          onSkip={() => {
            try {
              sessionStorage.setItem('spid3r.ide.wizardDone', '1');
            } catch {
              /* ignore */
            }
            setWizardOpen(false);
          }}
        />
      )}

      {!booted && !showSplash && (
        <div className="scrim" style={{ alignItems: 'center', paddingTop: 0 }}>
          <div style={{ color: 'var(--fg-secondary)', fontSize: 13 }}>Starting Spid3r Studio…</div>
        </div>
      )}

      {setupOpen && (
        <ModelSetup
          ai={aiClient}
          autoStartId={setupTarget}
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

function Breadcrumbs({ path, folderName }: { path: string | null; folderName: string }) {
  if (!path) return null;
  const parts = [folderName, ...path.split('/').filter(Boolean)];
  return (
    <div className="breadcrumbs">
      {parts.map((part, i) => {
        const isLeaf = i === parts.length - 1;
        return (
          <span key={i} className="breadcrumbs__part">
            {i > 0 && (
              <span className="breadcrumbs__sep">
                <Codicon name="chevron-right" size={14} />
              </span>
            )}
            {isLeaf && (
              <span className="breadcrumbs__icon">
                <Codicon name="file-code" size={13} />
              </span>
            )}
            <span className={isLeaf ? 'breadcrumbs__leaf' : ''}>{part}</span>
          </span>
        );
      })}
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
