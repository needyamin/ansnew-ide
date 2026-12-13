import { useCallback, useEffect, useRef } from 'react';
import * as monaco from 'monaco-editor';
import { SPID3R_LANGUAGE } from '../lib/monaco-setup';
import { recordSuggestionAccepted } from '../lib/completion';
import { pathToUri } from '../lib/uri';
import { useIde, type OpenTab } from '../state/ide';
import { Codicon, IconBigLogo } from './icons';

let quickFixRegistered = false;
function ensureQuickFixProvider() {
  if (quickFixRegistered) return;
  quickFixRegistered = true;

  monaco.editor.registerCommand('spid3r.aiQuickFix', (_accessor, payload) => {
    if (payload) {
      window.dispatchEvent(new CustomEvent('spid3r:ai-quickfix', { detail: payload }));
    }
  });

  monaco.languages.registerCodeActionProvider(SPID3R_LANGUAGE, {
    provideCodeActions(model, _range, context) {
      const actions: monaco.languages.CodeAction[] = [];
      const relPath = model.uri.path.replace(/^\/+/, '');
      for (const m of context.markers) {
        const unused = /unused variable ['‘]?([A-Za-z_][A-Za-z0-9_]*)['’]?/i.exec(m.message);
        if (unused && unused[1] && !unused[1].startsWith('_')) {
          const varName = unused[1];
          const textInRange = model.getValueInRange(m);
          const editRange =
            textInRange === varName
              ? m
              : (() => {
                  const line = model.getLineContent(m.startLineNumber);
                  const idx = line.indexOf(varName, Math.max(0, m.startColumn - 1));
                  if (idx === -1) return null;
                  return new monaco.Range(m.startLineNumber, idx + 1, m.startLineNumber, idx + 1 + varName.length);
                })();
          if (editRange) {
            actions.push({
              title: `Prefix '${varName}' with '_'`,
              kind: 'quickfix',
              diagnostics: [m],
              isPreferred: true,
              edit: {
                edits: [
                  {
                    resource: model.uri,
                    textEdit: { range: editRange, text: `_${varName}` },
                    versionId: model.getVersionId(),
                  },
                ],
              },
            });
          }
        }
        actions.push({
          title: 'Ask Spid3r AI to fix this',
          kind: 'quickfix',
          diagnostics: [m],
          command: {
            id: 'spid3r.aiQuickFix',
            title: 'Ask Spid3r AI to fix this',
            arguments: [
              {
                severity: m.severity === monaco.MarkerSeverity.Error ? 'error' : 'warning',
                code: String(m.code || ''),
                phase: 'semantic',
                lint: null,
                message: m.message,
                file: relPath,
                path: relPath,
                line: m.startLineNumber,
                col: m.startColumn,
                len: m.endColumn - m.startColumn,
                help: null,
                source: 'lsp',
              },
            ],
          },
        });
      }
      return { actions, dispose: () => {} };
    },
  });
}

export function isSpid3rSource(path: string | null | undefined): boolean {
  if (!path) return false;
  return /\.(mt|matrix)$/i.test(path) || /(^|\/)magic$/i.test(path);
}

export function languageForPath(path: string | null | undefined): string {
  if (!path) return 'plaintext';
  if (isSpid3rSource(path)) return SPID3R_LANGUAGE;
  const lower = path.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.toml') || lower.endsWith('.ini') || lower.endsWith('.env') || lower.endsWith('.env.example')) {
    return 'ini';
  }
  return 'plaintext';
}

interface Props {
  onCursorChange: (line: number, column: number, selected: number) => void;
  onSave: () => void;
  onFormat: () => void;
  onOpenPalette: () => void;
  onQuickOpen: () => void;
  onOpenWizard?: () => void;
  /** Pushes the edited text to the language server so diagnostics stay live. */
  onContentChange: (path: string, value: string) => void;
}

/**
 * One Monaco instance is reused across tabs; documents live as separate models
 * so undo history, scroll position and cursor survive tab switches.
 */
export function Editor({
  onCursorChange,
  onSave,
  onFormat,
  onOpenPalette,
  onQuickOpen,
  onOpenWizard,
  onContentChange,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const splitHostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const splitEditorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelsRef = useRef<Map<string, monaco.editor.ITextModel>>(new Map());
  const viewStatesRef = useRef<Map<string, monaco.editor.ICodeEditorViewState | null>>(new Map());
  const currentPathRef = useRef<string | null>(null);
  const { state, dispatch } = useIde();

  const getOrCreateModel = useCallback(
    (tab: OpenTab) => {
      let model = modelsRef.current.get(tab.path);
      if (!model || model.isDisposed()) {
        model = monaco.editor.createModel(tab.content, languageForPath(tab.path), monaco.Uri.parse(pathToUri(tab.path)));
        modelsRef.current.set(tab.path, model);
        const modelPath = tab.path;
        model.onDidChangeContent(() => {
          const value = model!.getValue();
          dispatch({ type: 'setTabContent', path: modelPath, content: value });
          cbRef.current.onContentChange(modelPath, value);
        });
      }
      return model;
    },
    [dispatch]
  );

  // Callbacks are read through refs so the editor is created exactly once and
  // never needs to be torn down when a handler identity changes.
  const cbRef = useRef({ onCursorChange, onSave, onFormat, onOpenPalette, onQuickOpen, onContentChange });
  cbRef.current = { onCursorChange, onSave, onFormat, onOpenPalette, onQuickOpen, onContentChange };

  useEffect(() => {
    if (!hostRef.current) return;
    ensureQuickFixProvider();

    const editor = monaco.editor.create(hostRef.current, {
      theme: 'spid3r-dark',
      automaticLayout: true,
      fontSize: 14,
      fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
      fontLigatures: false,
      lineHeight: 19,
      minimap: { enabled: true, renderCharacters: true, maxColumn: 90, scale: 1 },
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      cursorBlinking: 'blink',
      renderLineHighlight: 'line',
      renderWhitespace: 'selection',
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: false, indentation: true, highlightActiveIndentation: true },
      folding: true,
      foldingHighlight: true,
      showFoldingControls: 'mouseover',
      stickyScroll: { enabled: true },
      tabSize: 4,
      insertSpaces: true,
      detectIndentation: false,
      wordWrap: 'off',
      // Word-based suggestions pollute LSP completions with noise.
      suggest: { showWords: false, showSnippets: true, preview: true },
      // Ghost-text inline AI completion (Phase 5). Tab accepts, Esc dismisses.
      inlineSuggest: { enabled: true },
      fixedOverflowWidgets: true,
      padding: { top: 8, bottom: 8 },
      scrollbar: { verticalScrollbarSize: 14, horizontalScrollbarSize: 12, useShadows: true },
      overviewRulerBorder: false,
      occurrencesHighlight: 'singleFile',
      selectionHighlight: true,
      links: true,
      colorDecorators: true,
      inlayHints: { enabled: 'on' },
      formatOnPaste: false,
    });

    editorRef.current = editor;

    let minimapEnabled = true;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 800;
      const next = w >= 640;
      if (next !== minimapEnabled) {
        minimapEnabled = next;
        editor.updateOptions({ minimap: { enabled: next } });
      }
    });
    ro.observe(hostRef.current);

    const sub = editor.onDidChangeCursorSelection((e) => {
      const model = editor.getModel();
      if (!model) return;
      const selected = model.getValueInRange(e.selection).length;
      cbRef.current.onCursorChange(e.selection.positionLineNumber, e.selection.positionColumn, selected);
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => cbRef.current.onSave());
    editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => cbRef.current.onFormat());

    // Phase 9 telemetry: Tab accepts an inline AI suggestion — but only when
    // one is visible, so plain indentation keeps Monaco's default binding.
    editor.addAction({
      id: 'spid3r-ai.accept',
      label: 'AI: Accept Inline Suggestion',
      keybindings: [monaco.KeyCode.Tab],
      precondition: 'inlineSuggestionVisible',
      keybindingContext: undefined,
      contextMenuGroupId: 'ai',
      contextMenuOrder: 1,
      run: (ed) => {
        recordSuggestionAccepted();
        // Monaco 0.52: the accept command is `commit` (verified in
        // editor/contrib/inlineCompletions/browser/controller/commandIds.js),
        // not the VSCode id `accept`.
        ed.trigger('spid3r-ai', 'editor.action.inlineSuggest.commit', undefined);
      },
    });
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP, () =>
      cbRef.current.onOpenPalette()
    );
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, () => cbRef.current.onQuickOpen());

    return () => {
      ro.disconnect();
      sub.dispose();
      if (splitEditorRef.current) {
        splitEditorRef.current.setModel(null);
        splitEditorRef.current.dispose();
        splitEditorRef.current = null;
      }
      editor.setModel(null);
      editor.dispose();
      modelsRef.current.forEach((m) => m.dispose());
      modelsRef.current.clear();
    };
  }, []);

  // Swap the active model whenever the active tab changes.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;

    const tab = state.tabs.find((t) => t.path === state.activePath);
    if (!tab) {
      if (currentPathRef.current) {
        viewStatesRef.current.set(currentPathRef.current, editor.saveViewState());
      }
      editor.setModel(null);
      currentPathRef.current = null;
      return;
    }

    if (currentPathRef.current === tab.path) return;

    if (currentPathRef.current) {
      viewStatesRef.current.set(currentPathRef.current, editor.saveViewState());
    }

    const model = getOrCreateModel(tab);

    editor.setModel(model);
    const vs = viewStatesRef.current.get(tab.path);
    if (vs) editor.restoreViewState(vs);
    currentPathRef.current = tab.path;

    // Focus after the model swap so typing lands in the right buffer.
    requestAnimationFrame(() => editor.focus());
  }, [state.activePath, state.tabs, dispatch, getOrCreateModel]);

  // Split editor lifecycle (F18)
  useEffect(() => {
    const splitTab = state.splitPath ? state.tabs.find((t) => t.path === state.splitPath) : null;
    if (!splitTab || !splitHostRef.current) {
      if (splitEditorRef.current) {
        splitEditorRef.current.setModel(null);
        splitEditorRef.current.dispose();
        splitEditorRef.current = null;
      }
      return;
    }

    if (!splitEditorRef.current) {
      const currentTheme = document.documentElement.getAttribute('data-theme') === 'light' ? 'spid3r-light' : 'spid3r-dark';
      splitEditorRef.current = monaco.editor.create(splitHostRef.current, {
        theme: currentTheme,
        automaticLayout: true,
        fontSize: 13.5,
        fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
        lineHeight: 19,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        smoothScrolling: true,
        bracketPairColorization: { enabled: true },
        tabSize: 4,
        insertSpaces: true,
        detectIndentation: false,
        fixedOverflowWidgets: true,
        padding: { top: 8, bottom: 8 },
        overviewRulerBorder: false,
      });
    }

    const model = getOrCreateModel(splitTab);
    if (splitEditorRef.current.getModel() !== model) {
      splitEditorRef.current.setModel(model);
    }
  }, [state.splitPath, state.tabs, getOrCreateModel]);

  // Keep models in sync when a tab is closed or renamed elsewhere.
  useEffect(() => {
    const openPaths = new Set(state.tabs.map((t) => t.path));
    for (const [path, model] of modelsRef.current) {
      if (!openPaths.has(path)) {
        model.dispose();
        modelsRef.current.delete(path);
        viewStatesRef.current.delete(path);
      }
    }
  }, [state.tabs]);

  // Reveal a location requested from the Problems panel.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { path: string; line: number; column: number };
      const model = modelsRef.current.get(detail.path);
      const editor = editorRef.current;
      if (!model || !editor) return;
      if (editor.getModel() !== model) return;
      const position = new monaco.Position(detail.line, detail.column);
      editor.setPosition(position);
      editor.revealPositionInCenter(position);
      editor.focus();
    };
    window.addEventListener('spid3r:reveal', handler as EventListener);
    return () => window.removeEventListener('spid3r:reveal', handler as EventListener);
  }, []);

  // Trigger Monaco actions from the VS Code menu bar / command palette.
  useEffect(() => {
    const onAction = (e: Event) => {
      const id = (e as CustomEvent).detail?.id as string | undefined;
      const editor = editorRef.current;
      if (!id || !editor) return;
      editor.focus();
      try {
        editor.trigger('menu', id, null);
      } catch {
        /* browser clipboard paste may be refused */
      }
    };
    window.addEventListener('spid3r:editor-action', onAction as EventListener);
    return () => window.removeEventListener('spid3r:editor-action', onAction as EventListener);
  }, []);

  const activeTab = state.tabs.find((t) => t.path === state.activePath);
  const splitTab = state.splitPath ? state.tabs.find((t) => t.path === state.splitPath) : null;

  return (
    <div className="editorwrap">
      {activeTab && splitTab ? (
        <div className="editor-split" data-testid="editor-split">
          <div className="editor-split__primary">
            <div ref={hostRef} className="editor-host" />
          </div>
          <div className="editor-split__secondary">
            <div className="editor-split__head">
              <select
                className="vsselect editor-split__select"
                value={splitTab.path}
                onChange={(e) => dispatch({ type: 'setSplitPath', path: e.target.value })}
                aria-label="Split editor file"
              >
                {state.tabs.map((t) => (
                  <option key={t.path} value={t.path}>
                    {t.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="iconbtn"
                title="Close Split Editor"
                onClick={() => dispatch({ type: 'setSplitPath', path: null })}
              >
                <Codicon name="close" size={14} />
              </button>
            </div>
            <div ref={splitHostRef} className="editor-host editor-host--split" />
          </div>
        </div>
      ) : (
        <div ref={hostRef} className="editor-host" style={{ display: activeTab ? 'block' : 'none' }} />
      )}
      {!activeTab && <Welcome onOpenWizard={onOpenWizard} />}
    </div>
  );
}

function Welcome({ onOpenWizard }: { onOpenWizard?: () => void }) {
  return (
    <div className="welcome">
      <div className="welcome__logo">
        <IconBigLogo size={120} />
      </div>
      <dl className="welcome__keys">
        <dt>Show All Commands</dt>
        <dd>
          <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>P</kbd>
        </dd>
        <dt>Go to File</dt>
        <dd>
          <kbd>Ctrl</kbd> <kbd>P</kbd>
        </dd>
        <dt>Find in Files</dt>
        <dd>
          <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>F</kbd>
        </dd>
        <dt>Start Running</dt>
        <dd>
          <kbd>F5</kbd>
        </dd>
        <dt>Toggle Terminal</dt>
        <dd>
          <kbd>Ctrl</kbd> <kbd>`</kbd>
        </dd>
        <dt>Toggle Chat</dt>
        <dd>
          <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>I</kbd>
        </dd>
      </dl>
      {onOpenWizard && (
        <button className="welcome__wizard-btn" onClick={onOpenWizard}>
          <Codicon name="layers" size={14} />
          <span>New Ecosystem Project (Mobile · Native · Web · All-in-One)…</span>
        </button>
      )}
    </div>
  );
}

/**
 * Re-exported for callers that import it from here. The single implementation
 * lives in `lib/uri.ts` — a second copy would let the Monaco model URI drift
 * from the URI the language server uses, which breaks marker placement.
 */
export { pathToUri as uriFor } from '../lib/uri';