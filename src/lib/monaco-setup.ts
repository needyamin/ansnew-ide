/**
 * Monaco bootstrapping: workers, language registration, theme, TextMate wiring.
 *
 * The theme is derived from the CSS custom properties in tokens.css rather than
 * hard-coded, so the editor and the surrounding chrome can never drift apart.
 */
import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';
import grammarJson from '../grammar/spid3r.tmLanguage.json';
import languageConfig from '../grammar/language-configuration.json';
import snippets from '../grammar/snippets.json';
import { isCodeSuggestionEnabled } from './settings';
import { registerTextMateLanguage, fallbackMonarch } from './textmate';

(self as any).MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    if (label === 'json') return new JsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker();
    if (label === 'typescript' || label === 'javascript') return new TsWorker();
    return new EditorWorker();
  },
};

const INDENT_ACTION_MAP: Record<string, monaco.languages.IndentAction> = {
  none: monaco.languages.IndentAction.None,
  indent: monaco.languages.IndentAction.Indent,
  indentOutdent: monaco.languages.IndentAction.IndentOutdent,
  outdent: monaco.languages.IndentAction.Outdent,
};

export const SPID3R_LANGUAGE = 'spid3r';

let registered = false;

/** Reads a CSS custom property, with a fallback for the pre-paint case. */
function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

function hex(color: string): string {
  // Monaco wants bare hex without '#'.
  return color.replace('#', '');
}

/** Builds a Monaco theme from the live CSS tokens. */
export function buildTheme(dark: boolean): monaco.editor.IStandaloneThemeData {
  const bg = cssVar('--bg-editor', '#0b0e14');
  const fg = cssVar('--fg-primary', '#e4e9f2');

  const rules: monaco.editor.ITokenThemeRule[] = [
    { token: '', foreground: hex(fg) },
    { token: 'comment', foreground: hex(cssVar('--syn-comment', '#69748a')), fontStyle: 'italic' },
    { token: 'comment.doc', foreground: hex(cssVar('--syn-comment-doc', '#8b96a8')), fontStyle: 'italic' },
    { token: 'keyword', foreground: hex(cssVar('--syn-keyword', '#ff7b9c')) },
    { token: 'keyword.control', foreground: hex(cssVar('--syn-keyword-control', '#ff7b9c')) },
    { token: 'type', foreground: hex(cssVar('--syn-type', '#ffb86c')) },
    { token: 'class', foreground: hex(cssVar('--syn-class', '#ffd479')) },
    { token: 'interface', foreground: hex(cssVar('--syn-interface', '#ffd479')) },
    { token: 'enum', foreground: hex(cssVar('--syn-enum', '#ffd479')) },
    { token: 'function', foreground: hex(cssVar('--syn-function', '#b392f0')) },
    { token: 'method', foreground: hex(cssVar('--syn-method', '#b392f0')) },
    { token: 'variable', foreground: hex(cssVar('--syn-variable', '#e4e9f2')) },
    { token: 'parameter', foreground: hex(cssVar('--syn-parameter', '#ffb86c')) },
    { token: 'property', foreground: hex(cssVar('--syn-property', '#79c0ff')) },
    { token: 'constant', foreground: hex(cssVar('--syn-constant', '#79c0ff')) },
    { token: 'number', foreground: hex(cssVar('--syn-number', '#79c0ff')) },
    { token: 'string', foreground: hex(cssVar('--syn-string', '#7ee787')) },
    { token: 'string.template', foreground: hex(cssVar('--syn-string-template', '#7ee787')) },
    { token: 'string.escape', foreground: hex(cssVar('--syn-escape', '#56d4dd')) },
    { token: 'operator', foreground: hex(cssVar('--syn-operator', '#56d4dd')) },
    { token: 'regexp', foreground: hex(cssVar('--syn-regexp', '#ffa657')) },
    { token: 'decorator', foreground: hex(cssVar('--syn-decorator', '#d2a8ff')) },
    { token: 'invalid', foreground: hex(cssVar('--syn-invalid', '#f05252')) },
    { token: 'identifier', foreground: hex(fg) },
  ];

  return {
    base: dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules,
    colors: {
      'editor.background': bg,
      'editor.foreground': fg,
      'editorLineNumber.foreground': cssVar('--editor-gutter-fg', '#6E7681'),
      'editorLineNumber.activeForeground': dark ? '#CCCCCC' : '#171184',
      'editor.lineHighlightBackground': '#00000000',
      'editor.lineHighlightBorder': cssVar('--editor-line-highlight', dark ? '#282828' : '#EEEEEE'),
      'editor.selectionBackground': cssVar('--editor-selection', dark ? '#264F78' : '#ADD6FF'),
      'editor.inactiveSelectionBackground': dark ? '#3A3D41' : '#E5EBF1',
      'editorCursor.foreground': dark ? '#AEAFAD' : '#000000',
      'editorIndentGuide.background1': cssVar('--editor-indent-guide', dark ? '#404040' : '#D3D3D3'),
      'editorIndentGuide.activeBackground1': dark ? '#707070' : '#939393',
      'editorWhitespace.foreground': cssVar('--border-strong', dark ? '#3C3C3C' : '#CECECE'),
      'editorBracketHighlight.foreground1': dark ? '#FFD700' : '#0431FA',
      'editorBracketHighlight.foreground2': dark ? '#DA70D6' : '#319331',
      'editorBracketHighlight.foreground3': dark ? '#179FFF' : '#7B3814',
      'editorBracketMatch.background': '#0064001A',
      'editorBracketMatch.border': '#888888',
      'editor.findMatchHighlightBackground': '#EA5C0055',
      'editor.wordHighlightBackground': dark ? '#575757B8' : '#57575740',
      'editorGutter.background': cssVar('--editor-gutter', dark ? '#1F1F1F' : '#FFFFFF'),
      'editorWidget.background': cssVar('--menu-bg', dark ? '#1F1F1F' : '#FFFFFF'),
      'editorWidget.border': cssVar('--menu-border', dark ? '#454545' : '#CECECE'),
      'editorSuggestWidget.background': cssVar('--menu-bg', dark ? '#1F1F1F' : '#FFFFFF'),
      'editorSuggestWidget.border': cssVar('--menu-border', dark ? '#454545' : '#CECECE'),
      'editorSuggestWidget.selectedBackground': cssVar('--list-focus-bg', dark ? '#04395E' : '#CCE5FF'),
      'editorHoverWidget.background': cssVar('--menu-bg', dark ? '#1F1F1F' : '#FFFFFF'),
      'editorHoverWidget.border': cssVar('--menu-border', dark ? '#454545' : '#CECECE'),
      'editorError.foreground': cssVar('--error', dark ? '#F14C4C' : '#E51400'),
      'editorWarning.foreground': cssVar('--warning', dark ? '#CCA700' : '#BF8803'),
      'editorInfo.foreground': cssVar('--info', dark ? '#3794FF' : '#1A85FF'),
      'editorOverviewRuler.border': cssVar('--border', dark ? '#2B2B2B' : '#E5E5E5'),
      'scrollbarSlider.background': dark ? '#79797966' : '#64646466',
      'scrollbarSlider.hoverBackground': '#646464B3',
      'scrollbarSlider.activeBackground': dark ? '#BFBFBF66' : '#00000099',
      'minimap.background': cssVar('--editor-minimap', dark ? '#1F1F1F' : '#FFFFFF'),
      'editorStickyScroll.background': cssVar('--bg-editor', dark ? '#1F1F1F' : '#FFFFFF'),
      'editorStickyScrollHover.background': cssVar('--bg-hover', dark ? '#2A2D2E' : '#F2F2F2'),
      'editorInlayHint.foreground': cssVar('--fg-tertiary', '#868686'),
      'editorInlayHint.background': cssVar('--bg-elevated', dark ? '#202020' : '#F3F3F3'),
      focusBorder: cssVar('--focus-ring', dark ? '#0078D4' : '#005FB8'),
    },
  };
}

export function applyTheme(mode: 'dark' | 'light'): void {
  document.documentElement.setAttribute('data-theme', mode);
  monaco.editor.defineTheme('spid3r-dark', buildTheme(true));
  monaco.editor.defineTheme('spid3r-light', buildTheme(false));
  monaco.editor.setTheme(mode === 'dark' ? 'spid3r-dark' : 'spid3r-light');
}

/** Registers the language, its configuration, snippets and TextMate grammar. */
export async function setupMonaco(): Promise<void> {
  if (registered) return;
  registered = true;

  // Suppress benign Monaco CancellationError rejections when disposing/switching models.
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    if (r && (r.name === 'Canceled' || r.message === 'Canceled')) {
      e.preventDefault();
    }
  });

  monaco.languages.register({
    id: SPID3R_LANGUAGE,
    extensions: ['.mt', '.matrix'],
    aliases: ['Spid3r', 'spid3r', 'mt', 'matrix'],
  });

  monaco.languages.setLanguageConfiguration(SPID3R_LANGUAGE, {
    comments: { lineComment: languageConfig.comments.lineComment },
    brackets: languageConfig.brackets as [string, string][],
    autoClosingPairs: (languageConfig.autoClosingPairs as any[]).map((p: any) => ({
      open: p.open,
      close: p.close,
      notIn: p.notIn,
    })),
    surroundingPairs: (languageConfig.surroundingPairs as [string, string][]).map(([open, close]) => ({
      open,
      close,
    })),
    wordPattern: new RegExp(languageConfig.wordPattern),
    // Monaco requires RegExp objects here, not the strings that live in the
    // language-configuration.json file. Passing strings makes it try to assign
    // `lastIndex` on a primitive and throws on the first Enter inside a block.
    indentationRules: {
      increaseIndentPattern: new RegExp(languageConfig.indentationRules.increaseIndentPattern),
      decreaseIndentPattern: new RegExp(languageConfig.indentationRules.decreaseIndentPattern),
    },
    onEnterRules: (languageConfig.onEnterRules as any[]).map((rule: any) => ({
      beforeText: new RegExp(rule.beforeText),
      afterText: rule.afterText ? new RegExp(rule.afterText) : undefined,
      action: {
        indentAction: INDENT_ACTION_MAP[rule.action?.indent] ?? monaco.languages.IndentAction.None,
        appendText: rule.action?.appendText,
        removeText: rule.action?.removeText,
      },
    })),
    folding: (languageConfig as any).folding?.markers
      ? {
          markers: {
            start: new RegExp((languageConfig as any).folding.markers.start),
            end: new RegExp((languageConfig as any).folding.markers.end),
          },
        }
      : undefined,
  });

  // Snippets are offered alongside LSP completions. Monaco merges providers, so
  // these appear even when the language server is down.
  const rawSnippets = (snippets as any).snippets || snippets || {};
  const snippetItems = Object.entries(rawSnippets as Record<string, any>).flatMap(([name, s]) => {
    const prefixes = Array.isArray(s.prefix) ? s.prefix : [s.prefix || name];
    const insertText = Array.isArray(s.body) ? s.body.join('\n') : String(s.body ?? '');
    if (!insertText) return [];
    return prefixes.map((prefix: string) => ({
      label: prefix,
      kind: monaco.languages.CompletionItemKind.Snippet,
      insertText,
      insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
      documentation: s.description ? `${s.description}\n\n${insertText}` : insertText,
      detail: s.description || name,
      range: undefined as any,
    }));
  });

  monaco.languages.registerCompletionItemProvider(SPID3R_LANGUAGE, {
    provideCompletionItems: (model, position) => {
      if (!isCodeSuggestionEnabled()) return { suggestions: [] };
      const word = model.getWordUntilPosition(position);
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
      return { suggestions: snippetItems.map((s) => ({ ...s, range })) };
    },
  });

  applyTheme((document.documentElement.getAttribute('data-theme') as 'dark' | 'light') || 'dark');

  // TextMate is the primary tokenizer. If it fails (e.g. wasm blocked), fall
  // back to a Monarch grammar so the editor is never left uncoloured.
  try {
    await registerTextMateLanguage(SPID3R_LANGUAGE, grammarJson, 'source.spid3r');
  } catch (err) {
    console.warn('TextMate grammar unavailable, falling back to Monarch:', err);
    monaco.languages.setMonarchTokensProvider(SPID3R_LANGUAGE, fallbackMonarch);
  }
}
