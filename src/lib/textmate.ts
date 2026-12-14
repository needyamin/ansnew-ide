/**
 * Feeds the shipped TextMate grammar into Monaco's tokenizer.
 *
 * Monaco cannot read .tmLanguage.json natively, so we run vscode-textmate (the
 * same engine VSCode uses) per line and translate the resulting scopes into
 * Monaco token names. That means the colours in this IDE come from the exact
 * grammar the language author ships, not a hand-written approximation.
 */
import * as monaco from 'monaco-editor';
import * as vsct from 'vscode-textmate';
import * as onig from 'vscode-oniguruma';
import onigWasmUrl from 'vscode-oniguruma/release/onig.wasm?url';

let onigLibPromise: Promise<vsct.IOnigLib> | null = null;
let initialized = false;

async function getOnigLib(): Promise<vsct.IOnigLib> {
  if (onigLibPromise) return onigLibPromise;
  onigLibPromise = (async () => {
    const response = await fetch(onigWasmUrl);
    const bytes = await response.arrayBuffer();
    await onig.loadWASM(bytes);
    return {
      createOnigScanner: (sources) => new onig.OnigScanner(sources),
      createOnigString: (s) => new onig.OnigString(s),
    };
  })();
  return onigLibPromise;
}

/**
 * Maps TextMate scope names to the token names our Monaco theme styles.
 * Ordered by specificity: the first match wins, so longer/more specific
 * prefixes are listed first.
 */
const SCOPE_RULES: Array<[RegExp, string]> = [
  [/^comment\.line\.documentation/, 'comment.doc'],
  [/^comment/, 'comment'],
  [/^punctuation\.definition\.comment/, 'comment'],

  [/^string\.regexp/, 'regexp'],
  [/^string\.quoted\.double/, 'string'],
  [/^string\.quoted\.single/, 'string'],
  [/^string\.template/, 'string.template'],
  [/^string/, 'string'],
  [/^constant\.character\.escape/, 'string.escape'],

  [/^constant\.numeric/, 'number'],
  [/^constant\.language/, 'constant'],
  [/^constant/, 'constant'],

  [/^keyword\.operator/, 'operator'],
  [/^keyword\.control/, 'keyword.control'],
  [/^keyword\.declaration/, 'keyword'],
  [/^keyword/, 'keyword'],

  [/^storage\.type/, 'type'],
  [/^storage\.modifier/, 'keyword'],
  [/^storage/, 'keyword'],

  [/^entity\.name\.function/, 'function'],
  [/^entity\.name\.type/, 'type'],
  [/^entity\.name\.class/, 'class'],
  [/^entity\.name\.interface/, 'interface'],
  [/^entity\.name\.enum/, 'enum'],
  [/^entity\.name\.tag/, 'type'],
  [/^entity\.name/, 'identifier'],

  [/^support\.type/, 'type'],
  [/^support\.class/, 'class'],
  [/^support\.function/, 'function'],
  [/^support\.constant/, 'constant'],
  [/^support/, 'identifier'],

  [/^variable\.parameter/, 'parameter'],
  [/^variable\.language/, 'constant'],
  [/^variable\.other\.property/, 'property'],
  [/^variable/, 'variable'],

  [/^meta\.decorator/, 'decorator'],
  [/^meta\.object-literal\.key/, 'property'],
  [/^invalid/, 'invalid'],
];

function scopesToTokenName(scopes: string[]): string {
  // Walk from the most specific (innermost) scope outwards.
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i];
    for (const [pattern, tokenName] of SCOPE_RULES) {
      if (pattern.test(scope)) return tokenName;
    }
  }
  return '';
}

interface EncodedToken {
  startIndex: number;
  scopes: string[];
}

export async function registerTextMateLanguage(
  languageId: string,
  grammarJson: unknown,
  scopeName: string
): Promise<() => void> {
  const onigLib = await getOnigLib();

  const registry = new vsct.Registry({
    onigLib: Promise.resolve(onigLib),
    loadGrammar: async (requestedScope) => {
      if (requestedScope !== scopeName) return null;
      return vsct.parseRawGrammar(JSON.stringify(grammarJson), `${languageId}.tmLanguage.json`);
    },
  });

  const grammar = await registry.loadGrammar(scopeName);
  if (!grammar) throw new Error(`failed to load grammar for ${scopeName}`);

  // vscode-textmate's tokenizeLine is synchronous once the grammar is loaded,
  // so Monaco's synchronous TokensProvider contract is satisfiable directly.
  // Only grammar loading is async, which happens before registration.
  const provider: monaco.languages.TokensProvider = {
    getInitialState: () => new TokenState(vsct.INITIAL, grammar),
    tokenize: (line, state) => {
      const s = state as TokenState;
      const result = s.grammar.tokenizeLine(line, s.ruleStack);

      const tokens: monaco.languages.IToken[] = [];
      for (const t of result.tokens) {
        tokens.push({
          startIndex: t.startIndex,
          scopes: scopesToTokenName(t.scopes),
        });
      }

      // The rule stack is immutable per line, so a fresh state per line is both
      // correct and safe against Monaco caching states across models.
      return { endState: new TokenState(result.ruleStack, s.grammar), tokens };
    },
  };

  const disposable = monaco.languages.setTokensProvider(languageId, provider);
  initialized = true;
  return () => disposable.dispose();
}

/** Monaco requires tokenizer states to be cloneable and comparable. */
class TokenState {
  constructor(
    public ruleStack: vsct.StateStack,
    public grammar: vsct.IGrammar
  ) {}
  clone(): TokenState {
    return new TokenState(this.ruleStack, this.grammar);
  }
  equals(other: monaco.languages.IState): boolean {
    return other instanceof TokenState && other.ruleStack === this.ruleStack;
  }
}

export function isTextMateReady(): boolean {
  return initialized;
}

/**
 * Fallback Monarch grammar. Used only if the TextMate grammar fails to load, so
 * the editor is never left with plain unstyled text.
 */
export const fallbackMonarch: monaco.languages.IMonarchLanguage = {
  defaultToken: '',
  keywords: [
    'fn', 'let', 'const', 'class', 'interface', 'enum', 'implements', 'extends',
    'if', 'elif', 'else', 'while', 'for', 'in', 'return', 'break', 'continue', 'match',
    'try', 'catch', 'finally', 'throw', 'spawn', 'yield', 'import', 'from', 'as', 'new',
    'public', 'private', 'abstract', 'static', 'async', 'await', 'and', 'or', 'not',
    'true', 'false', 'null', 'self', 'super', 'void',
  ],
  types: ['int', 'float', 'string', 'bool', 'bytes', 'any', 'list', 'array', 'map', 'set', 'tuple', 'vector', 'matrix', 'channel', 'atomic_int'],
  operators: ['=>', '->', '?.', '??', '**', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '%=', '**=', '//=', '..'],
  tokenizer: {
    root: [
      [/\/\/\/.*$/, 'comment.doc'],
      [/\/\/.*$/, 'comment'],
      [/"([^"\\]|\\.)*$/, 'string.invalid'],
      [/"/, { token: 'string.quote', bracket: '@open', next: '@string' }],
      [/\d+\.\d+/, 'number.float'],
      [/\d+/, 'number'],
      [/[a-zA-Z_]\w*(?=\s*\()/, 'function'],
      [/[A-Z][a-zA-Z0-9_]*/, 'type'],
      [/[a-zA-Z_]\w*/, { cases: { '@keywords': 'keyword', '@types': 'type', '@default': 'identifier' } }],
      [/[{}()[\]]/, '@brackets'],
      [/[<>](?!@symbols)/, '@brackets'],
      [/@symbols/, { cases: { '@operators': 'operator', '@default': '' } }],
    ],
    string: [
      [/[^\\"]+/, 'string'],
      [/\\(?:u\{[0-9a-fA-F_]+\}|[nrt0"\\{}])/, 'string.escape'],
      [/\\./, 'string.escape.invalid'],
      [/"/, { token: 'string.quote', bracket: '@close', next: '@pop' }],
    ],
  },
  symbols: /[=><!~?:&|+\-*/^%]+/,
};
