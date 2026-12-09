import { useEffect, useRef } from 'react';
import * as monaco from 'monaco-editor';
import { SPID3R_LANGUAGE } from '../lib/monaco-setup';
import { recordSuggestionAccepted } from '../lib/completion';
import { pathToUri } from '../lib/uri';
import { useIde } from '../state/ide';

interface Props {
  onCursorChange: (line: number, column: number, selected: number) => void;
  onSave: () => void;
  onFormat: () => void;
  onOpenPalette: () => void;
  onQuickOpen: () => void;
  /** Pushes the edited text to the language server so diagnostics stay live. */
  onContentChange: (path: string, value: string) => void;
}

/**
 * One Monaco instance is reused across tabs; documents live as separate models
 * so undo history, scroll position and cursor survive tab switches.
 */
export function Editor({ onCursorChange, onSave, onFormat, onOpenPalette, onQuickOpen, onContentChange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelsRef = useRef<Map<string, monaco.editor.ITextModel>>(new Map());
  const viewStatesRef = useRef<Map<string, monaco.editor.ICodeEditorViewState | null>>(new Map());
  const currentPathRef = useRef<string | null>(null);
  const { state, dispatch } = useIde();

  // Callbacks are read through refs so the editor is created exactly once and
  // never needs to be torn down when a handler identity changes.
  const cbRef = useRef({ onCursorChange, onSave, onFormat, onOpenPalette, onQuickOpen, onContentChange });
  cbRef.current = { onCursorChange, onSave, onFormat, onOpenPalette, onQuickOpen, onContentChange };

  useEffect(() => {
    if (!hostRef.current) return;

    const editor = monaco.editor.create(hostRef.current, {
      theme: 'spid3r-dark',
      automaticLayout: true,
      fontSize: 13,
      fontFamily: "'Cascadia Code', 'Cascadia Mono', 'JetBrains Mono', Consolas, monospace",
      fontLigatures: true,
      lineHeight: 20,
      minimap: { enabled: true, renderCharacters: false, maxColumn: 90, scale: 1 },
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      cursorBlinking: 'smooth',
      cursorSmoothCaretAnimation: 'on',
      renderLineHighlight: 'all',
      renderWhitespace: 'selection',
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: true, indentation: true, highlightActiveIndentation: true },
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
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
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

    let model = modelsRef.current.get(tab.path);
    if (!model || model.isDisposed()) {
      model = monaco.editor.createModel(tab.content, SPID3R_LANGUAGE, monaco.Uri.parse(pathToUri(tab.path)));
      modelsRef.current.set(tab.path, model);

      // Capture the path by value: the model outlives this closure, and a rename
      // would otherwise leave the listener writing to the old path.
      const modelPath = tab.path;
      model.onDidChangeContent(() => {
        const value = model!.getValue();
        dispatch({ type: 'setTabContent', path: modelPath, content: value });
        // Without this the server only ever sees the file as it was on open,
        // so diagnostics, hover and formatting all describe stale text.
        cbRef.current.onContentChange(modelPath, value);
      });
    }

    editor.setModel(model);
    const vs = viewStatesRef.current.get(tab.path);
    if (vs) editor.restoreViewState(vs);
    currentPathRef.current = tab.path;

    // Focus after the model swap so typing lands in the right buffer.
    requestAnimationFrame(() => editor.focus());
  }, [state.activePath, state.tabs, dispatch]);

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

  const activeTab = state.tabs.find((t) => t.path === state.activePath);

  return (
    <div className="editorwrap">
      <div ref={hostRef} className="editor-host" style={{ display: activeTab ? 'block' : 'none' }} />
      {!activeTab && <Welcome />}
    </div>
  );
}

function Welcome() {
  return (
    <div className="welcome">
      <BigMark />
      <div className="welcome__title">SPID3R STUDIO</div>
      <div className="welcome__hint">Open a .matrix or .mt file from the explorer to begin</div>
      <dl className="welcome__keys">
        <dt>Command palette</dt>
        <dd>
          <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>P</kbd>
        </dd>
        <dt>Quick open</dt>
        <dd>
          <kbd>Ctrl</kbd> <kbd>P</kbd>
        </dd>
        <dt>Run current file</dt>
        <dd>
          <kbd>F5</kbd>
        </dd>
        <dt>Format document</dt>
        <dd>
          <kbd>Shift</kbd> <kbd>Alt</kbd> <kbd>F</kbd>
        </dd>
        <dt>Toggle terminal</dt>
        <dd>
          <kbd>Ctrl</kbd> <kbd>`</kbd>
        </dd>
        <dt>Go to definition</dt>
        <dd>
          <kbd>F12</kbd>
        </dd>
      </dl>
    </div>
  );
}

function BigMark() {
  return (
    <svg width="72" height="72" viewBox="0 0 24 24" fill="none" className="welcome__logo">
      <path d="M12 2.4 20.4 7v10L12 21.6 3.6 17V7z" stroke="var(--fg-tertiary)" strokeWidth="0.6" strokeLinejoin="round" />
      <path d="M12 7.2 16.4 9.6v4.8L12 16.8 7.6 14.4V9.6z" fill="var(--fg-tertiary)" opacity="0.13" />
      <path
        d="M12 2.4v4.8M20.4 7l-4 2.6M3.6 7l4 2.6M12 16.8v4.8M7.6 14.4 3.6 17M16.4 14.4l4 2.6"
        stroke="var(--fg-tertiary)"
        strokeWidth="0.5"
      />
    </svg>
  );
}

/**
 * Re-exported for callers that import it from here. The single implementation
 * lives in `lib/uri.ts` — a second copy would let the Monaco model URI drift
 * from the URI the language server uses, which breaks marker placement.
 */
export { pathToUri as uriFor } from '../lib/uri';