/**
 * Monaco <-> spid3r language server client.
 *
 * The server speaks LSP over stdio; the bridge proxies it over a WebSocket as
 * plain JSON values. This module owns the request/response correlation, the
 * document sync, and the registration of every Monaco provider.
 */
import * as monaco from 'monaco-editor';
import { isCodeSuggestionEnabled, isMagicFixEnabled } from './settings';
import { pathToUri } from './uri';

type Json = any;

/** LSP positions are 0-based; Monaco's are 1-based. */
function toLspPosition(p: monaco.IPosition): Json {
  return { line: p.lineNumber - 1, character: p.column - 1 };
}

function fromLspPosition(p: Json): monaco.Position {
  return new monaco.Position(p.line + 1, p.character + 1);
}

function fromLspRange(r: Json): monaco.Range {
  return new monaco.Range(r.start.line + 1, r.start.character + 1, r.end.line + 1, r.end.character + 1);
}

function toLspRange(r: monaco.IRange): Json {
  return {
    start: { line: r.startLineNumber - 1, character: r.startColumn - 1 },
    end: { line: r.endLineNumber - 1, character: r.endColumn - 1 },
  };
}

const SEVERITY: Record<number, monaco.MarkerSeverity> = {
  1: monaco.MarkerSeverity.Error,
  2: monaco.MarkerSeverity.Warning,
  3: monaco.MarkerSeverity.Info,
  4: monaco.MarkerSeverity.Hint,
};

const SYMBOL_KIND: Record<number, monaco.languages.SymbolKind> = {
  1: monaco.languages.SymbolKind.File,
  2: monaco.languages.SymbolKind.Module,
  3: monaco.languages.SymbolKind.Namespace,
  4: monaco.languages.SymbolKind.Package,
  5: monaco.languages.SymbolKind.Class,
  6: monaco.languages.SymbolKind.Method,
  7: monaco.languages.SymbolKind.Property,
  8: monaco.languages.SymbolKind.Field,
  9: monaco.languages.SymbolKind.Constructor,
  10: monaco.languages.SymbolKind.Enum,
  11: monaco.languages.SymbolKind.Interface,
  12: monaco.languages.SymbolKind.Function,
  13: monaco.languages.SymbolKind.Variable,
  14: monaco.languages.SymbolKind.Constant,
  15: monaco.languages.SymbolKind.String,
  16: monaco.languages.SymbolKind.Number,
  17: monaco.languages.SymbolKind.Boolean,
  18: monaco.languages.SymbolKind.Array,
  19: monaco.languages.SymbolKind.Object,
  20: monaco.languages.SymbolKind.Key,
  21: monaco.languages.SymbolKind.Null,
  22: monaco.languages.SymbolKind.EnumMember,
  23: monaco.languages.SymbolKind.Struct,
  24: monaco.languages.SymbolKind.Event,
  25: monaco.languages.SymbolKind.Operator,
  26: monaco.languages.SymbolKind.TypeParameter,
};

export interface LspClientOptions {
  onDiagnostics: (uri: string, markers: monaco.editor.IMarkerData[]) => void;
  onLog: (message: string) => void;
  onStatusChange: (status: 'connecting' | 'ready' | 'error' | 'stopped') => void;
  getRootPath?: () => string;
  /**
   * Surfaces a user-visible message when a navigation request cannot be
   * answered. The reviewer's rule was explicit: never a silent no-op. Without
   * this, Ctrl+click on an unresolvable symbol looks identical to the feature
   * being unimplemented.
   */
  onNotice?: (message: string) => void;
}

/**
 * See registerSemanticTokens. Kept as a constant rather than a settings entry so
 * the decision is documented in one place.
 */
const ENABLE_SEMANTIC_TOKENS = false;

/**
 * Windows paths need file:///C:/... — a bare file:///C:/ is rejected by the
 * server. Implementation lives in `lib/uri.ts` so the editor's model URI and
 * the LSP's document URI can never drift apart.
 */
function collectWorkspaceEdits(workspaceEdit: Json): monaco.languages.IWorkspaceTextEdit[] {
  const edits: monaco.languages.IWorkspaceTextEdit[] = [];
  if (!workspaceEdit) return edits;
  for (const [uri, textEdits] of Object.entries(workspaceEdit.changes || {})) {
    for (const e of textEdits as Json[]) {
      edits.push({
        resource: monaco.Uri.parse(uri),
        textEdit: { range: fromLspRange(e.range), text: e.newText },
        versionId: undefined,
      });
    }
  }
  for (const dc of (workspaceEdit.documentChanges || []) as Json[]) {
    if (dc?.textDocument?.uri && Array.isArray(dc.edits)) {
      for (const e of dc.edits) {
        edits.push({
          resource: monaco.Uri.parse(dc.textDocument.uri),
          textEdit: { range: fromLspRange(e.range), text: e.newText },
          versionId: undefined,
        });
      }
    }
  }
  return edits;
}

function mapMarkerSeverityToLsp(severity: monaco.MarkerSeverity): number {
  switch (severity) {
    case monaco.MarkerSeverity.Warning:
      return 2;
    case monaco.MarkerSeverity.Info:
      return 3;
    case monaco.MarkerSeverity.Hint:
      return 4;
    default:
      return 1;
  }
}

export { pathToUri };

export class LspClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private disposables: monaco.IDisposable[] = [];
  private openDocs = new Map<string, number>(); // uri -> version
  private opts: LspClientOptions;
  private initialized = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  /** Incremented per connection so a stale socket's onclose cannot resurrect it. */
  private generation = 0;
  /** Debounced full-document sync: one send per quiet period, not per keystroke. */
  private pendingChanges = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();
  /** Throttles navigation notices so repeated Ctrl+click does not spam toasts. */
  private lastNoticeAt = 0;

  constructor(opts: LspClientOptions) {
    this.opts = opts;
  }

  /**
   * Report a navigation failure to the user, at most once every four seconds.
   * A silent `return null` is indistinguishable from "this feature does not
   * exist", which is exactly the failure mode the product review called out.
   */
  private notifyUser(message: string): void {
    const now = Date.now();
    if (now - this.lastNoticeAt < 4000) return;
    this.lastNoticeAt = now;
    this.opts.onNotice?.(message);
  }

  connect(url: string): void {
    if (this.disposed) return;
    this.opts.onStatusChange('connecting');

    const gen = ++this.generation;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (gen === this.generation) void this.initialize();
    };
    ws.onmessage = (ev) => {
      if (gen === this.generation) this.handleMessage(JSON.parse(ev.data));
    };
    ws.onerror = () => {
      if (gen === this.generation) this.opts.onStatusChange('error');
    };
    ws.onclose = () => {
      // A superseded socket (from restart) must not trigger a reconnect, or we
      // end up with two language servers racing on the same documents.
      if (gen !== this.generation) return;
      this.initialized = false;
      this.opts.onStatusChange('stopped');
      this.pending.forEach((p) => p.reject(new Error('language server disconnected')));
      this.pending.clear();
      // The server that held these documents is gone; the next instance must be
      // told about them afresh via didOpen.
      this.openDocs.clear();
      this.pendingChanges.forEach((p) => clearTimeout(p.timer));
      this.pendingChanges.clear();
      if (!this.disposed) this.scheduleReconnect(url);
    };
  }

  /** The server can die (bad grammar, OOM). Keep the editor usable by retrying. */
  private scheduleReconnect(url: string): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.disposed) this.connect(url);
    }, 2000);
  }

  private send(msg: Json): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.ws?.readyState !== WebSocket.OPEN) return reject(new Error('not connected'));
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`request timed out: ${method}`));
        }
      }, 15000);
    });
  }

  private notify(method: string, params: Json): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  private handleMessage(msg: Json): void {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'LSP error'));
        else p.resolve(msg.result);
      }
      return;
    }

    switch (msg.method) {
      case 'textDocument/publishDiagnostics':
        this.onPublishDiagnostics(msg.params);
        break;
      case 'window/logMessage':
        this.opts.onLog(msg.params?.message || '');
        break;
      case '$serverExit':
        this.opts.onStatusChange('stopped');
        break;
      default:
        break;
    }
  }

  private onPublishDiagnostics(params: Json): void {
    const markers: monaco.editor.IMarkerData[] = (params.diagnostics || []).map((d: Json) => ({
      severity: SEVERITY[d.severity] ?? monaco.MarkerSeverity.Error,
      message: d.code ? `${d.message} [${d.code}]` : d.message,
      source: d.source || 'spid3r',
      code: d.code ? String(d.code) : undefined,
      startLineNumber: d.range.start.line + 1,
      startColumn: d.range.start.character + 1,
      endLineNumber: d.range.end.line + 1,
      endColumn: d.range.end.character + 1,
    }));
    this.opts.onDiagnostics(params.uri, markers);
  }

  private async initialize(): Promise<void> {
    try {
      const rootPath = this.opts.getRootPath?.() || '';
      const rootUri = rootPath ? pathToUri(rootPath) : null;
      await this.request('initialize', {
        processId: null,
        rootUri,
        capabilities: {
          textDocument: {
            synchronization: { dynamicRegistration: false },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            completion: { completionItem: { snippetSupport: true } },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            publishDiagnostics: { relatedInformation: false },
            semanticTokens: {
              requests: { full: true, range: false },
              tokenTypes: [],
              tokenModifiers: [],
              formats: ['relative'],
            },
          },
          workspace: { workspaceFolders: false },
        },
        clientInfo: { name: 'spid3r-studio', version: '0.1.0' },
      });
      this.notify('initialized', {});
      this.initialized = true;
      this.opts.onStatusChange('ready');
      // A reconnect re-runs initialize(); without disposing first we would stack
      // a second set of providers and get duplicated completions and hovers.
      this.disposables.forEach((d) => d.dispose());
      this.disposables = [];
      this.registerProviders();
    } catch (err) {
      this.opts.onLog(`initialize failed: ${(err as Error).message}`);
      this.opts.onStatusChange('error');
    }
  }

  // ------------------------------------------------------------ documents

  openDocument(uri: string, text: string, languageId = 'spid3r'): void {
    if (!this.initialized) return;
    if (this.openDocs.has(uri)) {
      this.changeDocument(uri, text);
      return;
    }
    this.openDocs.set(uri, 1);
    this.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: 1, text },
    });
  }

  changeDocument(uri: string, text: string): void {
    if (!this.initialized) return;
    // A URI we have never announced happens after a rename: the tab moved to a
    // new path, so the server still knows the old URI and nothing about this
    // one. Dropping the update would silently kill every language feature in
    // the renamed buffer for the rest of the session, so adopt it instead.
    if (!this.openDocs.has(uri)) {
      this.openDocument(uri, text);
      return;
    }

    // Full-document sync per keystroke would re-lex, re-parse and re-check the
    // whole file on every character. Coalesce to one send per quiet period.
    const existing = this.pendingChanges.get(uri);
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(() => {
      this.pendingChanges.delete(uri);
      const version = (this.openDocs.get(uri) || 1) + 1;
      this.openDocs.set(uri, version);
      this.notify('textDocument/didChange', {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
    }, 200);

    this.pendingChanges.set(uri, { text, timer });
  }

  /** Sends any debounced change immediately (used on save and on close). */
  private flushChange(uri: string): void {
    const pending = this.pendingChanges.get(uri);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingChanges.delete(uri);
    const version = (this.openDocs.get(uri) || 1) + 1;
    this.openDocs.set(uri, version);
    this.notify('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ text: pending.text }],
    });
  }

  closeDocument(uri: string): void {
    if (!this.openDocs.has(uri)) return;
    this.flushChange(uri);
    this.openDocs.delete(uri);
    this.notify('textDocument/didClose', { textDocument: { uri } });
  }

  // ------------------------------------------------------------ providers

  private registerProviders(): void {
    const lang = 'spid3r';

    this.disposables.push(
      monaco.languages.registerHoverProvider(lang, {
        provideHover: async (model, position) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/hover', {
              textDocument: { uri },
              position: toLspPosition(position),
            });
            if (!res?.contents) return null;
            const contents = Array.isArray(res.contents)
              ? res.contents.map((c: Json) => (typeof c === 'string' ? { value: c } : { value: c.value }))
              : [typeof res.contents === 'string' ? { value: res.contents } : { value: res.contents.value }];
            return { range: res.range ? fromLspRange(res.range) : undefined, contents };
          } catch {
            return null;
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerDefinitionProvider(lang, {
        provideDefinition: async (model, position) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/definition', {
              textDocument: { uri },
              position: toLspPosition(position),
            });
            const locs = !res ? [] : Array.isArray(res) ? res : [res];
            if (locs.length === 0) {
              this.notifyUser(
                'No definition found. Make sure the symbol is declared in the open file or imported module.'
              );
              return null;
            }
            return locs.map((l: Json) => ({
              uri: monaco.Uri.parse(l.uri),
              range: fromLspRange(l.range),
            }));
          } catch {
            this.notifyUser('Go to definition failed — the language server did not respond.');
            return null;
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerReferenceProvider(lang, {
        provideReferences: async (model, position, context) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/references', {
              textDocument: { uri },
              position: toLspPosition(position),
              context: { includeDeclaration: context.includeDeclaration },
            });
            if (!res) return null;
            return res.map((l: Json) => ({ uri: monaco.Uri.parse(l.uri), range: fromLspRange(l.range) }));
          } catch {
            return null;
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerRenameProvider(lang, {
        resolveRenameLocation: async (model, position) => {
          // The server exposes rename but not prepareRename results in every
          // build; fall back to renaming the word under the cursor.
          const word = model.getWordAtPosition(position);
          return {
            range: word
              ? new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn)
              : new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column),
            text: word?.word ?? '',
          };
        },
        provideRenameEdits: async (model, position, newName) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/rename', {
              textDocument: { uri },
              position: toLspPosition(position),
              newName,
            });
            if (!res) return null;
            const edits = collectWorkspaceEdits(res);
            return edits.length > 0 ? { edits } : null;
          } catch {
            this.notifyUser('Rename failed — the language server could not rename this symbol.');
            return null;
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerDocumentSymbolProvider(lang, {
        provideDocumentSymbols: async (model) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/documentSymbol', {
              textDocument: { uri },
            });
            if (!res) return [];
            const convert = (items: Json[]): monaco.languages.DocumentSymbol[] =>
              items.map((s: Json) => ({
                name: s.name,
                detail: '',
                kind: SYMBOL_KIND[s.kind] ?? monaco.languages.SymbolKind.Variable,
                tags: [],
                range: fromLspRange(s.range),
                selectionRange: fromLspRange(s.selectionRange || s.range),
                children: s.children ? convert(s.children) : [],
              }));
            return convert(res);
          } catch {
            return [];
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerCompletionItemProvider(lang, {
        triggerCharacters: ['.'],
        provideCompletionItems: async (model, position) => {
          if (!isCodeSuggestionEnabled()) return { suggestions: [] };
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/completion', {
              textDocument: { uri },
              position: toLspPosition(position),
            });
            const items: Json[] = Array.isArray(res) ? res : res?.items || [];
            const word = model.getWordUntilPosition(position);
            const range = new monaco.Range(
              position.lineNumber,
              word.startColumn,
              position.lineNumber,
              word.endColumn
            );
            return {
              suggestions: items.map((i: Json) => ({
                label: i.label,
                kind: this.mapCompletionKind(i.kind),
                detail: i.detail,
                documentation: i.documentation
                  ? typeof i.documentation === 'string'
                    ? i.documentation
                    : i.documentation.value
                  : undefined,
                insertText: i.insertText || i.label,
                insertTextRules:
                  i.insertTextFormat === 2
                    ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet
                    : undefined,
                range,
              })),
            };
          } catch {
            return { suggestions: [] };
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerDocumentFormattingEditProvider(lang, {
        provideDocumentFormattingEdits: async (model) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/formatting', {
              textDocument: { uri },
              options: { tabSize: 4, insertSpaces: true },
            });
            if (!res) return [];
            return res.map((e: Json) => ({ range: fromLspRange(e.range), text: e.newText }));
          } catch {
            return [];
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerCodeActionProvider(lang, {
        provideCodeActions: async (model, range, context) => {
          if (!isMagicFixEnabled()) return { actions: [], dispose: () => {} };
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/codeAction', {
              textDocument: { uri },
              range: toLspRange(range),
              context: {
                diagnostics: context.markers.map((m) => ({
                  range: {
                    start: { line: m.startLineNumber - 1, character: m.startColumn - 1 },
                    end: { line: m.endLineNumber - 1, character: m.endColumn - 1 },
                  },
                  message: m.message,
                  severity: mapMarkerSeverityToLsp(m.severity),
                  code: m.code,
                })),
              },
            });
            if (!res) return { actions: [], dispose: () => {} };
            const actions: monaco.languages.CodeAction[] = [];
            for (const a of res) {
              const edits = a.edit ? collectWorkspaceEdits(a.edit) : [];
              if (edits.length === 0 && !a.command) continue;
              actions.push({
                title: a.title,
                kind: a.kind,
                ...(edits.length > 0 ? { edit: { edits } } : {}),
                ...(a.command
                  ? {
                      command: {
                        id: a.command.command || a.command.id,
                        title: a.command.title || a.title,
                        arguments: a.command.arguments,
                      },
                    }
                  : {}),
              });
            }
            return { actions, dispose: () => {} };
          } catch {
            return { actions: [], dispose: () => {} };
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerSignatureHelpProvider(lang, {
        signatureHelpTriggerCharacters: ['(', ','],
        provideSignatureHelp: async (model, position) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/signatureHelp', {
              textDocument: { uri },
              position: toLspPosition(position),
            });
            if (!res) return null;
            return {
              value: {
                signatures: (res.signatures || []).map((s: Json) => ({
                  label: s.label,
                  documentation: typeof s.documentation === 'string' ? s.documentation : s.documentation?.value,
                  parameters: (s.parameters || []).map((p: Json) => ({
                    label: p.label,
                    documentation: typeof p.documentation === 'string' ? p.documentation : p.documentation?.value,
                  })),
                })),
                activeSignature: res.activeSignature ?? 0,
                activeParameter: res.activeParameter ?? 0,
              },
              dispose: () => {},
            };
          } catch {
            return null;
          }
        },
      })
    );

    this.disposables.push(
      monaco.languages.registerInlayHintsProvider(lang, {
        provideInlayHints: async (model, range) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/inlayHint', {
              textDocument: { uri },
              range: toLspRange(range),
            });
            if (!res) return { hints: [], dispose: () => {} };
            return {
              hints: res.map((h: Json) => ({
                position: fromLspPosition(h.position),
                label: typeof h.label === 'string' ? h.label : h.label.map((p: Json) => p.value).join(''),
                kind: h.kind === 1 ? monaco.languages.InlayHintKind.Type : monaco.languages.InlayHintKind.Parameter,
                paddingLeft: h.paddingLeft,
                paddingRight: h.paddingRight,
              })),
              dispose: () => {},
            };
          } catch {
            return { hints: [], dispose: () => {} };
          }
        },
      })
    );

    this.registerSemanticTokens();
  }

  private registerSemanticTokens(): void {
    // Deliberately off by default. The TextMate grammar is more expressive than
    // the server's 16 token types, and layering semantic tokens on top causes
    // visible colour flicker as each source lands at a different time.
    // Flip ENABLE_SEMANTIC_TOKENS to true to compare the two.
    if (!ENABLE_SEMANTIC_TOKENS) return;

    const TOKEN_TYPES = [
      'type', 'class', 'enum', 'interface', 'parameter', 'variable', 'property',
      'enumMember', 'function', 'method', 'keyword', 'comment', 'string', 'number',
      'operator', 'decorator',
    ];
    const TOKEN_MODIFIERS = ['declaration', 'readonly'];

    this.disposables.push(
      monaco.languages.registerDocumentSemanticTokensProvider('spid3r', {
        getLegend: () => ({ tokenTypes: TOKEN_TYPES, tokenModifiers: TOKEN_MODIFIERS }),
        provideDocumentSemanticTokens: async (model) => {
          try {
            const uri = model.uri.toString();
            this.flushChange(uri);
            const res = await this.request('textDocument/semanticTokens/full', {
              textDocument: { uri },
            });
            if (!res?.data) return null;
            return { data: new Uint32Array(res.data), resultId: undefined };
          } catch {
            return null;
          }
        },
        releaseDocumentSemanticTokens: () => {},
      })
    );
  }

  private mapCompletionKind(kind?: number): monaco.languages.CompletionItemKind {
    const K = monaco.languages.CompletionItemKind;
    switch (kind) {
      case 2: return K.Method;
      case 3: return K.Function;
      case 4: return K.Constructor;
      case 5: return K.Field;
      case 6: return K.Variable;
      case 7: return K.Class;
      case 8: return K.Interface;
      case 9: return K.Module;
      case 10: return K.Property;
      case 13: return K.Enum;
      case 14: return K.Keyword;
      case 15: return K.Snippet;
      case 21: return K.Constant;
      case 22: return K.Struct;
      case 25: return K.TypeParameter;
      default: return K.Text;
    }
  }

  /** Public symbol query for the Outline view. */
  async documentSymbols(uri: string): Promise<Array<{ name: string; kind: number; range: Json; children?: any[] }>> {
    try {
      this.flushChange(uri);
      const res = await this.request('textDocument/documentSymbol', { textDocument: { uri } });
      return res || [];
    } catch {
      return [];
    }
  }

  /** Tears down and rebuilds the connection. Used by "Restart Language Server". */
  restart(url: string): void {
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
    this.openDocs.clear();
    this.pendingChanges.forEach((p) => clearTimeout(p.timer));
    this.pendingChanges.clear();
    this.pending.forEach((p) => p.reject(new Error('language server restarting')));
    this.pending.clear();
    this.initialized = false;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.connect(url);
  }

  /** Re-announces every open buffer. Required after a restart, or the new
   *  server instance has no documents and every provider returns nothing. */
  reopenDocuments(docs: Array<{ uri: string; text: string; languageId?: string }>): void {
    // Force didOpen rather than didChange: the server on the other end is new
    // and has never seen these URIs, so a change notification would be invalid.
    this.openDocs.clear();
    for (const d of docs) this.openDocument(d.uri, d.text, d.languageId);
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.pendingChanges.forEach((p) => clearTimeout(p.timer));
    this.pendingChanges.clear();
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
    try {
      this.notify('shutdown', null);
      this.notify('exit', null);
    } catch {
      /* server already gone */
    }
    this.ws?.close();
  }
}
