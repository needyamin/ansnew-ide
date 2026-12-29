import { useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import * as monaco from 'monaco-editor';
import { SPID3R_LANGUAGE } from '../lib/monaco-setup';
import { recordSuggestionAccepted } from '../lib/completion';
import { normalizeCodeText, recordEditorCopy } from '../lib/editor-clipboard';
import { pathToUri } from '../lib/uri';
import { detectCodeIssues, findFunctionsInSource } from '../lib/magic-fix';
import { isMagicFixEnabled, type IdeSettings } from '../lib/settings';
import { isPreviewTab, isViewerTab, useIde, type OpenTab } from '../state/ide';
import { PreviewTabView } from './PreviewTabView';
import { MediaTabView } from './MediaTabView';
import { BinaryTabView } from './BinaryTabView';
import { MarkdownTabView } from './MarkdownTabView';
import { isMarkdownPath } from '../lib/file-viewers';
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

  monaco.editor.registerCommand('spid3r.magicFixFunction', (_accessor, payload) => {
    if (payload) {
      window.dispatchEvent(new CustomEvent('spid3r:magic-fix-function', { detail: payload }));
    }
  });

  // VS Code-style inline CodeLens ("✨ Magic Fix") above every function in Spid3r/JS/TS files.
  for (const langId of [SPID3R_LANGUAGE, 'typescript', 'javascript']) {
    monaco.languages.registerCodeLensProvider(langId, {
      provideCodeLenses(model) {
        if (!isMagicFixEnabled()) return { lenses: [], dispose: () => {} };
        const relPath = model.uri.path.replace(/^\/+/, '');
        const text = model.getValue();
        const functions = findFunctionsInSource(text, langId);
        const markers = monaco.editor.getModelMarkers({ resource: model.uri });
        const lenses: monaco.languages.CodeLens[] = [];

        for (const fn of functions) {
          const fnText = model.getValueInRange(
            new monaco.Range(fn.startLine, 1, fn.endLine, model.getLineMaxColumn(fn.endLine))
          );
          const localIssues = detectCodeIssues(fnText, langId);
          const markerIssues = markers.filter(
            (m) => m.startLineNumber >= fn.startLine && m.startLineNumber <= fn.endLine
          );
          const totalIssues = markerIssues.length + localIssues.length;
          if (totalIssues === 0) continue;
          const title = `✨ Magic Fix (${totalIssues})`;
          lenses.push({
            range: new monaco.Range(fn.startLine, 1, fn.startLine, 1),
            id: `magic-fix-${fn.name}-${fn.startLine}`,
            command: {
              id: 'spid3r.magicFixFunction',
              title,
              tooltip:
                totalIssues > 0
                  ? `Auto-fix ${totalIssues} detected issue${totalIssues === 1 ? '' : 's'} inline in ${fn.name}()`
                  : `Inspect & auto-fix ${fn.name}() inline`,
              arguments: [
                {
                  path: relPath,
                  uri: model.uri.toString(),
                  scope: 'function',
                  fnName: fn.name,
                  startLine: fn.startLine,
                  endLine: fn.endLine,
                  language: langId,
                  diagnostic: markerIssues[0]
                    ? {
                        code: String(markerIssues[0].code || ''),
                        message: markerIssues[0].message,
                        line: markerIssues[0].startLineNumber,
                      }
                    : null,
                },
              ],
            },
          });
        }
        return { lenses, dispose: () => {} };
      },
    });
  }

  // Lightbulb Quick Fix action for JS/TS/JSON in addition to Spid3r.
  for (const extraLang of ['typescript', 'javascript', 'json']) {
    monaco.languages.registerCodeActionProvider(extraLang, {
      provideCodeActions(model, range, context) {
        if (!isMagicFixEnabled()) return { actions: [], dispose: () => {} };
        const relPath = model.uri.path.replace(/^\/+/, '');
        const text = model.getValue();
        const functions = findFunctionsInSource(text, extraLang);
        const enclosing = functions.find(
          (fn) => range.startLineNumber >= fn.startLine && range.startLineNumber <= fn.endLine
        );
        const startLine = enclosing ? enclosing.startLine : 1;
        const endLine = enclosing ? enclosing.endLine : model.getLineCount();
        const blockText = model.getValueInRange(
          new monaco.Range(startLine, 1, endLine, model.getLineMaxColumn(endLine))
        );
        const hasIssues = context.markers.length > 0 || detectCodeIssues(blockText, extraLang).length > 0;
        if (!hasIssues) return { actions: [], dispose: () => {} };
        return {
          actions: [
            {
              title: enclosing ? `✨ Magic Fix '${enclosing.name}()' inline` : '✨ Magic Fix issues inline',
              kind: 'quickfix',
              diagnostics: context.markers,
              isPreferred: true,
              command: {
                id: 'spid3r.magicFixFunction',
                title: 'Magic Fix inline',
                arguments: [
                  {
                    path: relPath,
                    uri: model.uri.toString(),
                    scope: enclosing ? 'function' : 'file',
                    fnName: enclosing?.name || relPath,
                    startLine,
                    endLine,
                    language: extraLang,
                  },
                ],
              },
            },
          ],
          dispose: () => {},
        };
      },
    });
  }

  monaco.languages.registerCodeActionProvider(SPID3R_LANGUAGE, {
    provideCodeActions(model, range, context) {
      const actions: monaco.languages.CodeAction[] = [];
      const relPath = model.uri.path.replace(/^\/+/, '');
      const functions = findFunctionsInSource(model.getValue(), SPID3R_LANGUAGE);
      const enclosing = functions.find(
        (fn) => range.startLineNumber >= fn.startLine && range.startLineNumber <= fn.endLine
      );
      if (enclosing || context.markers.length > 0) {
        const startLine = enclosing ? enclosing.startLine : Math.max(1, range.startLineNumber);
        const endLine = enclosing ? enclosing.endLine : Math.min(model.getLineCount(), range.endLineNumber + 2);
        const firstMarker = context.markers[0];
        actions.push({
          title: enclosing ? `✨ Magic Fix '${enclosing.name}()' inline` : '✨ Magic Fix inline',
          kind: 'quickfix',
          diagnostics: context.markers,
          isPreferred: true,
          command: {
            id: 'spid3r.magicFixFunction',
            title: 'Magic Fix inline',
            arguments: [
              {
                path: relPath,
                uri: model.uri.toString(),
                scope: enclosing ? 'function' : 'selection',
                fnName: enclosing?.name || 'selection',
                startLine,
                endLine,
                language: SPID3R_LANGUAGE,
                diagnostic: firstMarker
                  ? {
                      code: String(firstMarker.code || ''),
                      message: firstMarker.message,
                      line: firstMarker.startLineNumber,
                    }
                  : null,
              },
            ],
          },
        });
      }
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
  const base = lower.split('/').pop() || lower;
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return 'json';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'markdown';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs') || lower.endsWith('.jsx')) return 'javascript';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.mts') || lower.endsWith('.cts')) return 'typescript';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.scss')) return 'scss';
  if (lower.endsWith('.less')) return 'less';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.xml') || lower.endsWith('.svg')) return 'xml';
  if (lower.endsWith('.sql')) return 'sql';
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'shell';
  if (lower.endsWith('.ps1')) return 'powershell';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.c') || lower.endsWith('.h')) return 'c';
  if (lower.endsWith('.cpp') || lower.endsWith('.cc') || lower.endsWith('.cxx') || lower.endsWith('.hpp')) return 'cpp';
  if (lower.endsWith('.toml') || lower.endsWith('.ini') || base === '.env' || base.startsWith('.env.')) {
    return 'ini';
  }
  return 'plaintext';
}

interface Props {
  onCursorChange: (line: number, column: number, selected: number) => void;
  onSave: (targetPath?: string) => void;
  onFormat: (targetPath?: string) => void;
  onOpenFile?: (path: string, name: string) => void;
  onOpenPalette: () => void;
  onQuickOpen: () => void;
  onOpenWizard?: () => void;
  onOpenFolder?: () => void;
  /** Pushes the edited text to the language server so diagnostics stay live. */
  onContentChange: (path: string, value: string) => void;
  breakpoints?: Record<string, number[]>;
  onToggleBreakpoint?: (path: string, line: number) => void;
  debugLocation?: { path: string; line: number } | null;
  settings: IdeSettings;
  languageOverrides?: Record<string, string>;
  onSwitchPreviewTarget?: (from: 'web' | 'mobile-preview', to: 'web' | 'mobile-preview') => void;
  onToast?: (message: string, kind?: 'info' | 'error' | 'success' | 'warning') => void;
}

/** Capture active Monaco selection (or full current line) into exact-line clipboard tracker. */
function captureEditorSelectionCopy(ed: monaco.editor.IStandaloneCodeEditor, activePath: string | null | undefined) {
  const model = ed.getModel();
  if (!model || !activePath) return;
  const sel = ed.getSelection();
  if (!sel) return;
  let startLine = sel.startLineNumber;
  let endLine = sel.endLineNumber;
  let text = sel.isEmpty() ? '' : model.getValueInRange(sel);
  if (!text) {
    startLine = sel.positionLineNumber;
    endLine = sel.positionLineNumber;
    text = model.getLineContent(startLine);
  } else if (sel.endColumn === 1 && endLine > startLine) {
    endLine -= 1;
  }
  recordEditorCopy({
    path: activePath,
    startLine,
    endLine,
    language: model.getLanguageId(),
    text: normalizeCodeText(text),
  });
}

/**
 * One Monaco instance is reused across tabs; documents live as separate models
 * so undo history, scroll position and cursor survive tab switches.
 */
export function Editor({
  onCursorChange,
  onSave,
  onFormat,
  onOpenFile,
  onOpenPalette,
  onQuickOpen,
  onOpenWizard,
  onOpenFolder,
  onContentChange,
  breakpoints,
  onToggleBreakpoint,
  debugLocation,
  settings,
  languageOverrides,
  onSwitchPreviewTarget,
  onToast,
}: Props) {
  const [dropTargetPane, setDropTargetPane] = useState<'primary' | 'split' | null>(null);
  // Markdown files open rendered; Source shows the Monaco model underneath.
  const [mdPrimaryMode, setMdPrimaryMode] = useState<'preview' | 'source'>('preview');
  const [mdSplitMode, setMdSplitMode] = useState<'preview' | 'source'>('preview');
  const hostRef = useRef<HTMLDivElement>(null);
  const splitHostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const splitEditorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const splitBindingsRef = useRef<monaco.IDisposable[]>([]);
  const focusedPaneRef = useRef<'primary' | 'split'>('primary');
  const modelsRef = useRef<Map<string, monaco.editor.ITextModel>>(new Map());
  const viewStatesRef = useRef<Map<string, monaco.editor.ICodeEditorViewState | null>>(new Map());
  const currentPathRef = useRef<string | null>(null);
  const pendingRevealRef = useRef<{ path: string; line: number; column: number } | null>(null);
  const { state, dispatch } = useIde();
  const stateRef = useRef(state);
  stateRef.current = state;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const magicFixCtxKeysRef = useRef<Set<monaco.editor.IContextKey<boolean>>>(new Set());
  const languageOverridesRef = useRef(languageOverrides);
  languageOverridesRef.current = languageOverrides;
  const paneWidthRef = useRef(800);

  const getOrCreateModel = useCallback(
    (tab: OpenTab) => {
      let model = modelsRef.current.get(tab.path);
      if (!model || model.isDisposed()) {
        const lang = languageOverridesRef.current?.[tab.path] || languageForPath(tab.path);
        model = monaco.editor.createModel(tab.content, lang, monaco.Uri.parse(pathToUri(tab.path)));
        model.updateOptions({
          tabSize: settingsRef.current.tabSize,
          insertSpaces: settingsRef.current.insertSpaces,
        });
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
  const cbRef = useRef({
    onCursorChange,
    onSave,
    onFormat,
    onOpenFile,
    onOpenPalette,
    onQuickOpen,
    onContentChange,
    onToggleBreakpoint,
    onToast,
  });
  cbRef.current = {
    onCursorChange,
    onSave,
    onFormat,
    onOpenFile,
    onOpenPalette,
    onQuickOpen,
    onContentChange,
    onToggleBreakpoint,
    onToast,
  };

  /** Attaches cursor tracking, global IDE shortcuts, and inline AI accept to either editor pane. */
  const attachEditorBindings = useCallback(
    (ed: monaco.editor.IStandaloneCodeEditor, pane: 'primary' | 'split'): monaco.IDisposable[] => {
      const disposables: monaco.IDisposable[] = [];
      disposables.push(
        ed.onDidFocusEditorWidget(() => {
          focusedPaneRef.current = pane;
        })
      );
      disposables.push(
        ed.onDidChangeCursorSelection((e) => {
          const model = ed.getModel();
          if (!model) return;
          const selected = model.getValueInRange(e.selection).length;
          cbRef.current.onCursorChange(e.selection.positionLineNumber, e.selection.positionColumn, selected);
        })
      );
      const panePath = () => (pane === 'split' ? stateRef.current.splitPath : stateRef.current.activePath) ?? undefined;
      ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => cbRef.current.onSave(panePath()));
      ed.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => cbRef.current.onFormat(panePath()));
      // Phase 9 telemetry: Tab accepts an inline AI suggestion — but only when
      // one is visible, so plain indentation keeps Monaco's default binding.
      disposables.push(
        ed.addAction({
          id: 'spid3r-ai.accept',
          label: 'AI: Accept Inline Suggestion',
          keybindings: [monaco.KeyCode.Tab],
          precondition: 'inlineSuggestionVisible',
          keybindingContext: undefined,
          contextMenuGroupId: 'ai',
          contextMenuOrder: 1,
          run: (activeEd) => {
            recordSuggestionAccepted();
            // Monaco 0.52: the accept command is `commit` (verified in
            // editor/contrib/inlineCompletions/browser/controller/commandIds.js),
            // not the VSCode id `accept`.
            activeEd.trigger('spid3r-ai', 'editor.action.inlineSuggest.commit', undefined);
          },
        })
      );
      ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP, () =>
        cbRef.current.onOpenPalette()
      );
      ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, () => cbRef.current.onQuickOpen());

      const magicFixCtxKey = ed.createContextKey('spid3rMagicFixEnabled', settingsRef.current.magicFixEnabled);
      magicFixCtxKeysRef.current.add(magicFixCtxKey);
      disposables.push({
        dispose: () => {
          magicFixCtxKeysRef.current.delete(magicFixCtxKey);
        },
      });

      disposables.push(
        ed.addAction({
          id: 'spid3r.magicFixLine',
          label: '✨ Magic Fix: Current Line',
          precondition: 'spid3rMagicFixEnabled',
          keybindings: [monaco.KeyMod.Alt | monaco.KeyMod.Shift | monaco.KeyCode.Period],
          contextMenuGroupId: '1_modification',
          contextMenuOrder: 1.1,
          run: (activeEd) => {
            if (!settingsRef.current.magicFixEnabled) return;
            const model = activeEd.getModel();
            const pos = activeEd.getPosition();
            const relPath = panePath() || model?.uri.path.replace(/^\/+/, '');
            if (!model || !pos || !relPath) return;
            window.dispatchEvent(
              new CustomEvent('spid3r:magic-fix-function', {
                detail: {
                  path: relPath,
                  uri: model.uri.toString(),
                  scope: 'line',
                  fnName: `line ${pos.lineNumber}`,
                  startLine: pos.lineNumber,
                  endLine: pos.lineNumber,
                  language: model.getLanguageId(),
                },
              })
            );
          },
        }),
        ed.addAction({
          id: 'spid3r.magicFixSelection',
          label: '✨ Magic Fix: Selected Lines',
          precondition: 'spid3rMagicFixEnabled && editorHasSelection',
          contextMenuGroupId: '1_modification',
          contextMenuOrder: 1.2,
          run: (activeEd) => {
            if (!settingsRef.current.magicFixEnabled) return;
            const model = activeEd.getModel();
            const sel = activeEd.getSelection();
            const relPath = panePath() || model?.uri.path.replace(/^\/+/, '');
            if (!model || !sel || sel.isEmpty() || !relPath) return;
            const startLine = sel.startLineNumber;
            const endLine = sel.endColumn === 1 && sel.endLineNumber > startLine ? sel.endLineNumber - 1 : sel.endLineNumber;
            window.dispatchEvent(
              new CustomEvent('spid3r:magic-fix-function', {
                detail: {
                  path: relPath,
                  uri: model.uri.toString(),
                  scope: 'selection',
                  fnName: startLine === endLine ? `line ${startLine}` : `L${startLine}-L${endLine}`,
                  startLine,
                  endLine,
                  language: model.getLanguageId(),
                },
              })
            );
          },
        }),
        ed.addAction({
          id: 'spid3r.magicFixCurrentFunction',
          label: '✨ Magic Fix: Entire Function',
          precondition: 'spid3rMagicFixEnabled',
          keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Period],
          contextMenuGroupId: '1_modification',
          contextMenuOrder: 1.3,
          run: (activeEd) => {
            if (!settingsRef.current.magicFixEnabled) return;
            const model = activeEd.getModel();
            const pos = activeEd.getPosition();
            const relPath = panePath() || model?.uri.path.replace(/^\/+/, '');
            if (!model || !pos || !relPath) return;
            const langId = model.getLanguageId();
            const functions = findFunctionsInSource(model.getValue(), langId);
            const enclosing = functions.find(
              (fn) => pos.lineNumber >= fn.startLine && pos.lineNumber <= fn.endLine
            );
            const markers = monaco.editor.getModelMarkers({ resource: model.uri });
            const relevantMarker = enclosing
              ? markers.find((m) => m.startLineNumber >= enclosing.startLine && m.startLineNumber <= enclosing.endLine)
              : markers.find((m) => m.startLineNumber === pos.lineNumber) ?? markers[0];
            window.dispatchEvent(
              new CustomEvent('spid3r:magic-fix-function', {
                detail: {
                  path: relPath,
                  uri: model.uri.toString(),
                  scope: enclosing ? 'function' : 'file',
                  fnName: enclosing?.name || relPath,
                  startLine: enclosing ? enclosing.startLine : 1,
                  endLine: enclosing ? enclosing.endLine : model.getLineCount(),
                  language: langId,
                  diagnostic: relevantMarker
                    ? {
                        code: String(relevantMarker.code || ''),
                        message: relevantMarker.message,
                        line: relevantMarker.startLineNumber,
                      }
                    : null,
                },
              })
            );
          },
        })
      );

      disposables.push(
        ed.addAction({
          id: 'spid3r.addSelectionToChat',
          label: 'AI: Add Selection / Exact Lines to Chat',
          keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyL],
          contextMenuGroupId: 'ai',
          contextMenuOrder: 2,
          run: (activeEd) => {
            const model = activeEd.getModel();
            const relPath = panePath();
            if (!model || !relPath) return;
            const sel = activeEd.getSelection();
            if (!sel) return;
            let startLine = sel.startLineNumber;
            let endLine = sel.endLineNumber;
            let code = sel.isEmpty() ? '' : model.getValueInRange(sel);
            if (!code) {
              startLine = sel.positionLineNumber;
              endLine = sel.positionLineNumber;
              code = model.getLineContent(startLine);
            } else if (sel.endColumn === 1 && endLine > startLine) {
              endLine -= 1;
            }
            window.dispatchEvent(
              new CustomEvent('spid3r:chat-attach-snippet', {
                detail: {
                  path: relPath,
                  startLine,
                  endLine,
                  language: model.getLanguageId(),
                  code: normalizeCodeText(code),
                },
              })
            );
          },
        })
      );

      const domNode = ed.getDomNode();
      if (domNode) {
        const onCopyCapture = () => captureEditorSelectionCopy(ed, panePath());
        domNode.addEventListener('copy', onCopyCapture, true);
        domNode.addEventListener('cut', onCopyCapture, true);
        disposables.push({
          dispose: () => {
            domNode.removeEventListener('copy', onCopyCapture, true);
            domNode.removeEventListener('cut', onCopyCapture, true);
          },
        });
      }
      // Monaco may write directly via navigator.clipboard without firing a DOM copy event.
      disposables.push(
        ed.onKeyDown((ev) => {
          if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && (ev.keyCode === monaco.KeyCode.KeyC || ev.keyCode === monaco.KeyCode.KeyX)) {
            captureEditorSelectionCopy(ed, panePath());
          }
        })
      );
      return disposables;
    },
    []
  );

  useEffect(() => {
    if (!hostRef.current) return;
    ensureQuickFixProvider();

    const initSettings = settingsRef.current;
    const editor = monaco.editor.create(hostRef.current, {
      theme: 'spid3r-dark',
      automaticLayout: true,
      fontSize: initSettings.fontSize,
      fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
      fontLigatures: false,
      lineHeight: Math.round(initSettings.fontSize * 1.36),
      lineNumbers: initSettings.lineNumbers,
      minimap: { enabled: initSettings.minimap, renderCharacters: true, maxColumn: 90, scale: 1 },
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
      glyphMargin: true,
      stickyScroll: { enabled: initSettings.stickyScroll },
      tabSize: initSettings.tabSize,
      insertSpaces: initSettings.insertSpaces,
      detectIndentation: false,
      wordWrap: initSettings.wordWrap,
      // Word-based suggestions pollute LSP completions for Spid3r; toggled per active file.
      suggest: { showWords: false, showSnippets: initSettings.codeSuggestionEnabled, preview: true },
      quickSuggestions: initSettings.codeSuggestionEnabled
        ? { other: 'on', comments: 'off', strings: 'off' }
        : false,
      suggestOnTriggerCharacters: initSettings.codeSuggestionEnabled,
      parameterHints: { enabled: initSettings.codeSuggestionEnabled },
      // Ghost-text inline AI completion (Phase 5). Tab accepts, Esc dismisses.
      inlineSuggest: { enabled: initSettings.codeSuggestionEnabled },
      fixedOverflowWidgets: true,
      padding: { top: 8, bottom: 8 },
      scrollbar: { verticalScrollbarSize: 14, horizontalScrollbarSize: 12, useShadows: true },
      overviewRulerBorder: false,
      occurrencesHighlight: 'singleFile',
      selectionHighlight: true,
      links: true,
      colorDecorators: true,
      codeLens: initSettings.magicFixEnabled,
      lightbulb: {
        enabled: initSettings.magicFixEnabled
          ? monaco.editor.ShowLightbulbIconMode.On
          : monaco.editor.ShowLightbulbIconMode.Off,
      },
      inlayHints: { enabled: 'on' },
      formatOnPaste: false,
    });

    editorRef.current = editor;
    decorationsRef.current = editor.createDecorationsCollection();

    const gutterMouse = editor.onMouseDown((e) => {
      const targetType = e.target.type;
      const lineNumber = e.target.position?.lineNumber;
      const activePath = stateRef.current.activePath;
      if (
        lineNumber &&
        activePath &&
        (targetType === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN ||
          targetType === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS)
      ) {
        cbRef.current.onToggleBreakpoint?.(activePath, lineNumber);
      }
    });

    let minimapEnabled = initSettings.minimap;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 800;
      paneWidthRef.current = w;
      const next = Boolean(settingsRef.current.minimap) && w >= 640;
      if (next !== minimapEnabled) {
        minimapEnabled = next;
        editor.updateOptions({ minimap: { enabled: next } });
      }
    });
    ro.observe(hostRef.current);

    const primaryBindings = attachEditorBindings(editor, 'primary');

    return () => {
      ro.disconnect();
      gutterMouse.dispose();
      primaryBindings.forEach((d) => d.dispose());
      decorationsRef.current = null;
      splitBindingsRef.current.forEach((d) => d.dispose());
      splitBindingsRef.current = [];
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
  }, [attachEditorBindings]);

  // Swap the active model whenever the active tab changes.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;

    const tab = state.tabs.find((t) => t.path === state.activePath);
    if (!tab || isPreviewTab(tab) || isViewerTab(tab)) {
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
    editor.updateOptions({ suggest: { showWords: !isSpid3rSource(tab.path) } });
    editor.setModel(model);
    const vs = viewStatesRef.current.get(tab.path);
    if (vs) editor.restoreViewState(vs);
    currentPathRef.current = tab.path;

    if (pendingRevealRef.current && pendingRevealRef.current.path === tab.path) {
      const targetPos = new monaco.Position(pendingRevealRef.current.line, pendingRevealRef.current.column);
      pendingRevealRef.current = null;
      requestAnimationFrame(() => {
        editor.setPosition(targetPos);
        editor.revealPositionInCenter(targetPos);
        editor.focus();
      });
      return;
    }

    // Focus after the model swap so typing lands in the right buffer.
    requestAnimationFrame(() => editor.focus());
  }, [state.activePath, state.tabs, dispatch, getOrCreateModel]);

  // Render breakpoint gutter glyphs & active debugger execution line.
  useEffect(() => {
    const col = decorationsRef.current;
    const editor = editorRef.current;
    const activeTabObj = state.tabs.find((t) => t.path === state.activePath);
    if (!col || !editor || !state.activePath || isPreviewTab(activeTabObj) || isViewerTab(activeTabObj) || !editor.getModel()) {
      col?.clear();
      return;
    }
    const decos: monaco.editor.IModelDeltaDecoration[] = [];
    const lines = breakpoints?.[state.activePath] || [];
    for (const ln of lines) {
      decos.push({
        range: new monaco.Range(ln, 1, ln, 1),
        options: {
          isWholeLine: false,
          glyphMarginClassName: 'spid3r-breakpoint-glyph',
          glyphMarginHoverMessage: { value: `Breakpoint at line ${ln}` },
        },
      });
    }
    if (debugLocation && debugLocation.path === state.activePath && debugLocation.line > 0) {
      decos.push({
        range: new monaco.Range(debugLocation.line, 1, debugLocation.line, 1),
        options: {
          isWholeLine: true,
          className: 'spid3r-debug-line',
          glyphMarginClassName: 'spid3r-debug-glyph',
        },
      });
    }
    col.set(decos);
  }, [state.activePath, state.tabs, breakpoints, debugLocation]);

  // Split editor lifecycle (F18)
  useEffect(() => {
    const splitTab = state.splitPath ? state.tabs.find((t) => t.path === state.splitPath) : null;
    if (!splitTab || isPreviewTab(splitTab) || isViewerTab(splitTab) || !splitHostRef.current) {
      if (focusedPaneRef.current === 'split') focusedPaneRef.current = 'primary';
      splitBindingsRef.current.forEach((d) => d.dispose());
      splitBindingsRef.current = [];
      if (splitEditorRef.current) {
        splitEditorRef.current.setModel(null);
        splitEditorRef.current.dispose();
        splitEditorRef.current = null;
      }
      return;
    }

    if (!splitEditorRef.current) {
      const currentTheme = document.documentElement.getAttribute('data-theme') === 'light' ? 'spid3r-light' : 'spid3r-dark';
      const curSettings = settingsRef.current;
      const splitEd = monaco.editor.create(splitHostRef.current, {
        theme: currentTheme,
        automaticLayout: true,
        fontSize: Math.max(10, curSettings.fontSize - 0.5),
        fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
        lineHeight: Math.round(curSettings.fontSize * 1.36),
        lineNumbers: curSettings.lineNumbers,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        smoothScrolling: true,
        bracketPairColorization: { enabled: true },
        stickyScroll: { enabled: curSettings.stickyScroll },
        tabSize: curSettings.tabSize,
        insertSpaces: curSettings.insertSpaces,
        detectIndentation: false,
        wordWrap: curSettings.wordWrap,
        suggest: {
          showWords: !isSpid3rSource(splitTab.path),
          showSnippets: curSettings.codeSuggestionEnabled,
          preview: true,
        },
        quickSuggestions: curSettings.codeSuggestionEnabled
          ? { other: 'on', comments: 'off', strings: 'off' }
          : false,
        suggestOnTriggerCharacters: curSettings.codeSuggestionEnabled,
        parameterHints: { enabled: curSettings.codeSuggestionEnabled },
        inlineSuggest: { enabled: curSettings.codeSuggestionEnabled },
        codeLens: curSettings.magicFixEnabled,
        lightbulb: {
          enabled: curSettings.magicFixEnabled
            ? monaco.editor.ShowLightbulbIconMode.On
            : monaco.editor.ShowLightbulbIconMode.Off,
        },
        fixedOverflowWidgets: true,
        padding: { top: 8, bottom: 8 },
        overviewRulerBorder: false,
      });
      splitEditorRef.current = splitEd;
      splitBindingsRef.current = attachEditorBindings(splitEd, 'split');
    } else {
      splitEditorRef.current.updateOptions({ suggest: { showWords: !isSpid3rSource(splitTab.path) } });
    }

    const model = getOrCreateModel(splitTab);
    if (splitEditorRef.current.getModel() !== model) {
      splitEditorRef.current.setModel(model);
    }
  }, [state.splitPath, state.tabs, getOrCreateModel, attachEditorBindings]);

  // Trigger layout recalculation whenever split visibility or active tab changes.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      editorRef.current?.layout();
      splitEditorRef.current?.layout();
    });
    return () => cancelAnimationFrame(raf);
  }, [state.activePath, state.splitPath]);

  // Apply live Settings changes (Ctrl+, / Alt+Z / StatusBar indent) to Monaco instances & models.
  useEffect(() => {
    const lineHeight = Math.round(settings.fontSize * 1.36);
    const lightbulbMode = settings.magicFixEnabled
      ? monaco.editor.ShowLightbulbIconMode.On
      : monaco.editor.ShowLightbulbIconMode.Off;
    const quickSug = settings.codeSuggestionEnabled
      ? ({ other: 'on', comments: 'off', strings: 'off' } as const)
      : false;
    magicFixCtxKeysRef.current.forEach((k) => k.set(settings.magicFixEnabled));
    if (editorRef.current) {
      const m = editorRef.current.getModel();
      const spid3rDoc = m ? isSpid3rSource(m.uri.path) : true;
      editorRef.current.updateOptions({
        fontSize: settings.fontSize,
        lineHeight,
        lineNumbers: settings.lineNumbers,
        wordWrap: settings.wordWrap,
        stickyScroll: { enabled: settings.stickyScroll },
        minimap: { enabled: settings.minimap && paneWidthRef.current >= 640 },
        tabSize: settings.tabSize,
        insertSpaces: settings.insertSpaces,
        inlineSuggest: { enabled: settings.codeSuggestionEnabled },
        quickSuggestions: quickSug,
        suggestOnTriggerCharacters: settings.codeSuggestionEnabled,
        parameterHints: { enabled: settings.codeSuggestionEnabled },
        suggest: { showWords: !spid3rDoc, showSnippets: settings.codeSuggestionEnabled, preview: true },
        codeLens: settings.magicFixEnabled,
        lightbulb: { enabled: lightbulbMode },
      });
    }
    if (splitEditorRef.current) {
      const m = splitEditorRef.current.getModel();
      const spid3rDoc = m ? isSpid3rSource(m.uri.path) : true;
      splitEditorRef.current.updateOptions({
        fontSize: Math.max(10, settings.fontSize - 0.5),
        lineHeight,
        lineNumbers: settings.lineNumbers,
        wordWrap: settings.wordWrap,
        stickyScroll: { enabled: settings.stickyScroll },
        tabSize: settings.tabSize,
        insertSpaces: settings.insertSpaces,
        inlineSuggest: { enabled: settings.codeSuggestionEnabled },
        quickSuggestions: quickSug,
        suggestOnTriggerCharacters: settings.codeSuggestionEnabled,
        parameterHints: { enabled: settings.codeSuggestionEnabled },
        suggest: { showWords: !spid3rDoc, showSnippets: settings.codeSuggestionEnabled, preview: true },
        codeLens: settings.magicFixEnabled,
        lightbulb: { enabled: lightbulbMode },
      });
    }
    modelsRef.current.forEach((model) => {
      model.updateOptions({
        tabSize: settings.tabSize,
        insertSpaces: settings.insertSpaces,
      });
    });
  }, [settings]);

  // Sync manual Language Mode overrides from StatusBar/Palette into Monaco models.
  useEffect(() => {
    if (!languageOverrides) return;
    for (const [path, model] of modelsRef.current) {
      if (model.isDisposed()) continue;
      const desired = languageOverrides[path] || languageForPath(path);
      if (model.getLanguageId() !== desired) {
        monaco.editor.setModelLanguage(model, desired);
      }
    }
  }, [languageOverrides, state.tabs]);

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

  // Preserve cursor and scroll state when a file or parent folder is renamed.
  useEffect(() => {
    const onRenamed = (e: Event) => {
      const detail = (e as CustomEvent).detail as { from: string; to: string } | undefined;
      if (!detail?.from || !detail?.to) return;
      if (currentPathRef.current === detail.from && editorRef.current) {
        viewStatesRef.current.set(detail.to, editorRef.current.saveViewState());
        currentPathRef.current = null;
      } else if (viewStatesRef.current.has(detail.from)) {
        viewStatesRef.current.set(detail.to, viewStatesRef.current.get(detail.from) ?? null);
      }
    };
    window.addEventListener('spid3r:tab-renamed', onRenamed as EventListener);
    return () => window.removeEventListener('spid3r:tab-renamed', onRenamed as EventListener);
  }, []);

  // Reveal a location requested from the Problems panel, Search, or Go to Definition.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { path: string; line: number; column: number };
      const model = modelsRef.current.get(detail.path);
      if (!model) {
        pendingRevealRef.current = detail;
        return;
      }
      const target =
        stateRef.current.splitPath === detail.path &&
        stateRef.current.activePath !== detail.path &&
        splitEditorRef.current &&
        splitEditorRef.current.getModel() === model
          ? splitEditorRef.current
          : editorRef.current;
      if (!target || target.getModel() !== model) {
        pendingRevealRef.current = detail;
        return;
      }
      pendingRevealRef.current = null;
      const position = new monaco.Position(detail.line, detail.column);
      target.setPosition(position);
      target.revealPositionInCenter(position);
      target.focus();
    };
    window.addEventListener('spid3r:reveal', handler as EventListener);
    return () => window.removeEventListener('spid3r:reveal', handler as EventListener);
  }, []);

  // Trigger Monaco actions from the VS Code menu bar / command palette.
  useEffect(() => {
    const onAction = async (e: Event) => {
      const id = (e as CustomEvent).detail?.id as string | undefined;
      const editor =
        focusedPaneRef.current === 'split' && splitEditorRef.current
          ? splitEditorRef.current
          : editorRef.current;
      if (!id || !editor) return;
      editor.focus();
      if (id === 'editor.action.clipboardCopyAction') {
        const p = focusedPaneRef.current === 'split' ? stateRef.current.splitPath : stateRef.current.activePath;
        captureEditorSelectionCopy(editor, p);
      }
      if (id === 'editor.action.clipboardPasteAction') {
        try {
          const text = normalizeCodeText(await navigator.clipboard.readText());
          const sel = editor.getSelection();
          if (sel) {
            editor.executeEdits('menu-paste', [{ range: sel, text, forceMoveMarkers: true }]);
            return;
          }
        } catch {
          window.dispatchEvent(
            new CustomEvent('spid3r:toast', {
              detail: { message: 'Browser blocked menu Paste — press Ctrl+V directly in the editor.', kind: 'warning' },
            })
          );
          return;
        }
      }
      try {
        editor.trigger('menu', id, null);
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('spid3r:editor-action', onAction as EventListener);
    return () => window.removeEventListener('spid3r:editor-action', onAction as EventListener);
  }, []);

  const handleEditorDragOver = (e: ReactDragEvent<HTMLDivElement>, pane: 'primary' | 'split') => {
    const types = e.dataTransfer?.types ?? [];
    if (
      types.includes('application/x-spid3r-codeblock') ||
      types.includes('application/x-spid3r-file') ||
      types.includes('text/plain')
    ) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (dropTargetPane !== pane) setDropTargetPane(pane);
    }
  };

  const handleEditorDrop = (e: ReactDragEvent<HTMLDivElement>, pane: 'primary' | 'split') => {
    setDropTargetPane(null);
    const fileDrop = e.dataTransfer?.getData('application/x-spid3r-file');
    if (fileDrop) {
      e.preventDefault();
      cbRef.current.onOpenFile?.(fileDrop, fileDrop.split('/').pop() || fileDrop);
      return;
    }

    const rawBlock = e.dataTransfer?.getData('application/x-spid3r-codeblock');
    let textToInsert = '';
    if (rawBlock) {
      try {
        const parsed = JSON.parse(rawBlock) as { code?: string };
        textToInsert = normalizeCodeText(parsed.code || '');
      } catch {
        textToInsert = '';
      }
    }
    if (!textToInsert) {
      textToInsert = normalizeCodeText(e.dataTransfer?.getData('text/plain') || '');
    }
    if (!textToInsert) return;

    const ed = pane === 'split' ? splitEditorRef.current : editorRef.current;
    const model = ed?.getModel();
    if (!ed || !model) return;
    e.preventDefault();

    const target = ed.getTargetAtClientPoint(e.clientX, e.clientY);
    const pos = target?.position ?? ed.getPosition() ?? new monaco.Position(model.getLineCount(), model.getLineMaxColumn(model.getLineCount()));
    const range = new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column);
    ed.executeEdits('spid3r-chat-drop', [{ range, text: textToInsert, forceMoveMarkers: true }]);
    ed.focus();
    ed.revealPositionInCenterIfOutsideViewport(pos);
    cbRef.current.onToast?.('Dropped code into editor.', 'success');
  };

  const activeTab = state.tabs.find((t) => t.path === state.activePath);
  const splitTab = state.splitPath ? state.tabs.find((t) => t.path === state.splitPath) : null;
  const activeIsPreview = Boolean(activeTab && isPreviewTab(activeTab));
  const splitIsPreview = Boolean(splitTab && isPreviewTab(splitTab));
  const activeIsMedia = Boolean(activeTab && activeTab.kind === 'media');
  const splitIsMedia = Boolean(splitTab && splitTab.kind === 'media');
  const activeIsBinary = Boolean(activeTab && activeTab.kind === 'binary');
  const splitIsBinary = Boolean(splitTab && splitTab.kind === 'binary');
  const activeIsMarkdown = Boolean(
    activeTab && !activeIsPreview && !isViewerTab(activeTab) && isMarkdownPath(activeTab.path)
  );
  const splitIsMarkdown = Boolean(
    splitTab && !splitIsPreview && !isViewerTab(splitTab) && isMarkdownPath(splitTab.path)
  );

  useEffect(() => {
    setMdPrimaryMode('preview');
  }, [state.activePath]);
  useEffect(() => {
    setMdSplitMode('preview');
  }, [state.splitPath]);

  return (
    <div className="editorwrap">
      <div
        className={`editor-split${activeTab && splitTab ? ' editor-split--active' : ''}`}
        data-testid={activeTab && splitTab ? 'editor-split' : undefined}
        style={{ display: activeTab ? 'flex' : 'none' }}
      >
        <div className="editor-split__primary">
          {activeTab && activeIsMarkdown && (
            <MarkdownTabView
              tab={activeTab}
              mode={mdPrimaryMode}
              onModeChange={setMdPrimaryMode}
              onOpenFile={onOpenFile}
            />
          )}
          <div
            ref={hostRef}
            className={`editor-host${dropTargetPane === 'primary' ? ' is-code-drop-target' : ''}`}
            style={{
              display:
                activeIsPreview || isViewerTab(activeTab) || (activeIsMarkdown && mdPrimaryMode === 'preview')
                  ? 'none'
                  : undefined,
            }}
            onDragOver={(e) => handleEditorDragOver(e, 'primary')}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTargetPane(null);
            }}
            onDrop={(e) => handleEditorDrop(e, 'primary')}
          />
          {activeTab && activeIsPreview && (
            <PreviewTabView
              target={activeTab.previewTarget || (activeTab.path.endsWith('mobile-preview') ? 'mobile-preview' : 'web')}
              onSwitchTarget={
                onSwitchPreviewTarget
                  ? (next) =>
                      onSwitchPreviewTarget(
                        activeTab.previewTarget || (activeTab.path.endsWith('mobile-preview') ? 'mobile-preview' : 'web'),
                        next
                      )
                  : undefined
              }
              onToast={onToast}
            />
          )}
          {activeTab && activeIsMedia && <MediaTabView tab={activeTab} />}
          {activeTab && activeIsBinary && <BinaryTabView tab={activeTab} />}
        </div>
        {activeTab && splitTab && (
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
            {splitIsPreview ? (
              <PreviewTabView
                target={splitTab.previewTarget || (splitTab.path.endsWith('mobile-preview') ? 'mobile-preview' : 'web')}
                onSwitchTarget={
                  onSwitchPreviewTarget
                    ? (next) =>
                        onSwitchPreviewTarget(
                          splitTab.previewTarget || (splitTab.path.endsWith('mobile-preview') ? 'mobile-preview' : 'web'),
                          next
                        )
                    : undefined
                }
                onToast={onToast}
              />
            ) : splitIsMedia ? (
              <MediaTabView tab={splitTab} />
            ) : splitIsBinary ? (
              <BinaryTabView tab={splitTab} />
            ) : (
              <>
                {splitIsMarkdown && (
                  <MarkdownTabView
                    tab={splitTab}
                    mode={mdSplitMode}
                    onModeChange={setMdSplitMode}
                    onOpenFile={onOpenFile}
                  />
                )}
                <div
                  ref={splitHostRef}
                  className={`editor-host editor-host--split${dropTargetPane === 'split' ? ' is-code-drop-target' : ''}`}
                  style={{ display: splitIsMarkdown && mdSplitMode === 'preview' ? 'none' : undefined }}
                  onDragOver={(e) => handleEditorDragOver(e, 'split')}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTargetPane(null);
                  }}
                  onDrop={(e) => handleEditorDrop(e, 'split')}
                />
              </>
            )}
          </div>
        )}
      </div>
      {!activeTab && <Welcome onOpenWizard={onOpenWizard} onOpenFolder={onOpenFolder} />}
    </div>
  );
}

function Welcome({ onOpenWizard, onOpenFolder }: { onOpenWizard?: () => void; onOpenFolder?: () => void }) {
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
      {(onOpenFolder || onOpenWizard) && (
        <div className="welcome__actions">
          {onOpenFolder && (
            <button className="welcome__wizard-btn" data-testid="welcome-open-folder" onClick={onOpenFolder}>
              <Codicon name="folder-opened" size={14} />
              <span>Open Folder on Computer…</span>
            </button>
          )}
          {onOpenWizard && (
            <button className="welcome__wizard-btn" onClick={onOpenWizard}>
              <Codicon name="layers" size={14} />
              <span>New Ecosystem Project (Mobile · Native · Web · All-in-One)…</span>
            </button>
          )}
        </div>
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