# Spid3r Studio

A VSCode-class IDE for the [Spid3r](https://github.com/needyamin/spid3r) language
(`.matrix` / `.mt`), built on the same editor component VSCode uses (Monaco),
driven by the real `spid3r` toolchain already installed on this machine.

It is not a text editor with a syntax file bolted on. It talks to the language's
own language server and debug adapter, and it surfaces the parts of the toolchain
a general-purpose editor cannot reach: three interchangeable run engines, a
bytecode inspector, an opcode profiler, and an engine comparison runner.

---

## Quick start

```bash
npm install
npm run build      # bundle the renderer
npm start          # serve at http://127.0.0.1:5178
```

Then open <http://127.0.0.1:5178>.

For development with hot reload:

```bash
npm run dev        # Vite on :5179, bridge on :5178, proxied
npm test           # edit-engine regression suite, including live compiler checks
npm run test:engine # AI engine lifecycle: spawn failure, port conflict, crash recovery
npm run test:bridge # the same guarantees, through the bridge's WebSocket
```

The browser suite for the chat surface needs a throwaway config file (it
registers a fake OpenAI-compatible endpoint so the editing flow is
deterministic, while the compiler gate underneath is the real `spid3r check`):

```bash
SPID3R_AI_CONFIG=.tmp/p13-config.json node scripts/run-verify.mjs scripts/phase13/chat-ui.mjs
```

### Requirements

- Node 18+ (tested on 22)
- The Spid3r toolchain. Resolution order: `SPID3R_BIN` env var → `PATH` →
  known install locations (`%LOCALAPPDATA%\Programs\Spid3r`, `%ProgramFiles%\Spid3r`,
  `~/.spid3r/bin`). The status bar shows the resolved version, or `spid3r missing`.
- **For the AI features:** `vendor/llama/` (the bundled `llama-server` binaries)
  is **not** in this repository — it is a 65 MB build artefact. Extract
  `llama-b12977-bin-win-cpu-x64.zip` from
  <https://github.com/ggml-org/llama.cpp/releases> into `vendor/llama/` so that
  `vendor/llama/llama-server.exe` exists. Model weights are separate again: the
  IDE's model manager downloads them on first run into
  `%LOCALAPPDATA%\Spid3rIDE\models` and verifies each file against
  `models/manifests/models.json`. Without either, the editor works and the AI
  surfaces report what is missing.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `5178` | Bridge HTTP/WebSocket port |
| `HOST` | `127.0.0.1` | Bind address (loopback only by default) |
| `SPID3R_BIN` | auto | Explicit path to the `spid3r` executable |
| `SPID3R_WORKSPACE` | `./workspace` | Folder the IDE may read and write |

---

## What it actually does

### Language intelligence — via the real `spid3r lsp`
Diagnostics, hover, completion, go-to-definition, find-references, rename,
signature help, inlay hints, outline, formatting, and quick fixes, all proxied
from the language server the language ships. Syntax colouring does **not** depend
on the server: it comes from the upstream TextMate grammar run through
`vscode-textmate`, so a crashed or hung server never leaves you with uncoloured
code — only with stale squiggles, which the status bar tells you about.

### The engine switcher
`spid3r run --engine` accepts three backends, and the IDE exposes all three:

| Engine | What it is |
|---|---|
| `tree` | Slot-indexed AST interpreter — the semantic reference oracle |
| `vm` | Tiered bytecode VM, with a JIT modifier (`off` / `auto` / `eager`) |
| `native` | LLVM AOT compiled executable |

`JIT` is a VM-only modifier, so it disables itself on the other engines rather
than silently doing nothing.

### Engine comparison — `Run → Compare`
Runs the same file on all three engines and prints wall-clock time, exit code and
first output line side by side, then states whether the outputs were identical.
A divergence is flagged as an error, because three backends that disagree is a
compiler bug, not a preference.

```
ENGINE      TIME      EXIT   FIRST LINE
tree          41ms     0     Hi, Ada - rank gold
vm            33ms     0     Hi, Ada - rank gold ← fastest
native      1462ms     0     Hi, Ada - rank gold
All engines produced identical output.
```

### Bytecode inspector
`Spid3r: Show Bytecode / Disassembly` compiles the current file and renders
`spid3r disasm` output grouped by section, with offsets and opcodes aligned.

### Profile
`Run: Profile Current File` runs with `--prof` and charts per-opcode execution
counts as a ranked bar list.

### Build and bundle
`Build` runs `spid3r build --release` (LLVM AOT). `WASM` runs
`spid3r bundle --target wasm`.

### Terminal
A real ConPTY terminal via `node-pty`, so ANSI, colours and interactive programs
(`spid3r repl`) behave normally. Falls back to a line-based shell if `node-pty`
is unavailable.

### AI assistant — one local model, plus your own API
The AI runs entirely on this machine with a single bundled model. It serves
every local task, so nothing is reloaded when you move between ghost text, a
refactor and a chat:

| Model | Engine | Measured on this machine (CPU-only) | Licence |
|---|---|---|---|
| `qwen2.5-coder-1.5b-q4km` | `vendor/llama/llama-server.exe` | ~47 tok/s decode at 8 threads, TTFB 0.6 s at a 512-token prompt, 1.8 GB resident | Apache-2.0 |

It covers `completion` (FIM ghost text), `code` (Generate/Refactor/Multi-file)
and `chat`. Under the same rules as before: it cannot touch the filesystem,
every proposed change arrives as a diff card with a real `spid3r check` verdict
before Apply is enabled, and file creation is approval-gated. Numbers come from
`scripts/phase7/thread-sweep`-style runs and the manifest's `measured` block;
rerun them rather than trusting any table, including this one.

A bigger or smarter chat model is not bundled — add your own endpoint (below).
The local model stays in place as the fallback for anything a remote endpoint
cannot do.

#### Custom API endpoints (bring your own)
`AI: Custom API Providers` in the palette, or the `+ API` button in the chat
header, adds any **OpenAI-compatible** endpoint — base URL, bearer key, model id.
It then appears in the chat model picker, tagged with its host, and chat goes
there instead of local weights. Saved to `server/ai/config.local.json` (gitignored)
as `customProviders`.

- **Chat and Explain only.** Generate, Refactor, Multi-file and inline completion
  are local-weight features and keep running on the manifest models; with no
  local weights they fail with a message that says so.
- **The URL is normalized.** Paste what you would `curl` — `…/v1`,
  `…/v1/chat/completions` and a bare origin all resolve to the same base; a
  gateway prefix (`/openai/v1`) and query string (`?api-version=…`) are kept.
- **A switch is verified.** Selecting an endpoint sends one real token before the
  pane says "ready", so a wrong key (HTTP 401 → "check the API key"), a wrong path
  (404) or a model id the server does not list surfaces on the switch, not on the
  first question. A failed switch rolls back to the model that worked.
- **The key never comes back.** The renderer only ever receives `fdec…0c5`;
  status frames and logs carry the host, never the URL or the token. It is stored
  in plain text in the gitignored config file — the UI says so once.
- **Non-streaming servers work.** If a proxy ignores `stream: true`, the single
  JSON body is parsed as one chunk instead of yielding a blank answer.

`npm run test:providers` exercises the whole path against a loopback fake
endpoint: normalization, masking, 401 mapping, streaming, non-streaming, and the
"remote chat survives a failed local start" case.

### How the assistant edits files

The original edit path was one line — `text.slice(0, regionStart) + proposed +
text.slice(regionEnd)` — and when the model failed to return a region, the span
defaulted to the whole file. A partial reply therefore replaced the file, and
"the edit did nothing" and "the edit destroyed the file" were the same bug seen
from two sides. The current path is a patch engine with a compiled verdict in
front of every write.

**The model writes edits, not regions.** The prompt teaches the SEARCH/REPLACE
format, so the model quotes what it is replacing instead of describing a
location it cannot measure:

```
<<<<<<< SEARCH
    println(fib sum: string(fibonacci(10)));
=======
    println(fibonacci sum: string(fibonacci(10)));
>>>>>>> REPLACE
```

**The engine resolves it** (`server/ai/patch.js`). Seven strategies are tried in
order of how much they assume, and the winner is named on the diff card so the
guess is never invisible:

| Strategy | What it means |
|---|---|
| `search-replace` | The model quoted the exact original text. Highest confidence. |
| `region` | The caller supplied the span (an editor selection, or `locate`). |
| `exact` | The reply is already the whole replacement for the hinted span. |
| `declaration` | The reply is a whole `fn` / `class` / `interface` / `test`; the engine finds that declaration in the baseline and replaces only it. |
| `normalized` | As `declaration`, after collapsing whitespace and trailing commas. |
| `anchor` | First and last lines matched and the middle drifted. |
| `insert` | Nothing matched; appended at the hinted position — never a replacement. |

Two guards sit on top of the strategies:

- **`trustRegion` / `coversRegion`** — a reply that is neither a selection nor a
  genuine envelope match (first *and* last non-empty line both present in the
  baseline) may not replace a region. It degrades to an insertion, which is
  visible and reversible instead of silently destructive.
- **`duplicatesIntroduced`** — if the patched text contains more top-level
  declarations of the same name than the baseline did, the patch is refused.
  This is what stopped the model from appending a second `fn main` and having
  the result reported as a success.

**Every proposal is compiled before it is offered.** `spid3r check` runs against
the patched text and the card shows `parses · search-replace` or the diagnostic.
Parse failures and *semantic* failures are reported separately, so a card can no
longer say "parses" for code whose import does not resolve (E1300 — a private
declaration is not importable). When the patch parses but fails semantically,
the diagnostic is fed back to the model once and the card is relabelled
`parses · repaired`; the repair is still a proposal, still approved by hand.

**Multi-file turns.** The *Multi-file* button sends one instruction and accepts
several sections:

```
=== lib.matrix
<<<<<<< SEARCH … ======= … >>>>>>> REPLACE
=== main.matrix
<<<<<<< SEARCH … ======= … >>>>>>> REPLACE
```

Each section is patched, compiled and approved on its own card, so one
unresolvable file does not block the rest.

**Module grounding.** `server/ai/language.js` holds a contract of
compiler-verified facts about the language — accepted import forms, the
`public` export rule, E1300 — probed against the real binary rather than
remembered. `server/ai/grounding.js` hands the model the exported shape of every
imported module and, for an agent turn, the source of up to two of them. Private
declarations are marked `(private)` in that shape, because "why can't I import
this" is almost always "it isn't public".

**The compiler also gets to propose edits.** Grounding is not enough on its own:
asked to fix a private import, a 1.5 B model reliably edits the *importer* and
leaves the error exactly where it was. But the compiler already knows the
answer — `fn 'add' in module '_probe_lib.matrix' is private (add 'public' to
export it)` names the symbol, the declaring file and the fix. `diagnosticTargets`
reads the target out of that message and `exportDecl` inserts `public` on the
declaration line. The result is a normal approval card labelled
`compiler-fix`, with the compiler's own sentence quoted above the diff. It is
still compiled, still a proposal, and still needs approval — but the
module-connection case no longer depends on the model choosing the right file.

The same applies to the compiler's least helpful message. A missing semicolon
before a keyword is reported as E1027 **on the line after the mistake** —
`expected ';' after expression, found keyword 'if'` points at the `if`, while
the `;` belongs at the end of the line above. A model asked to repair that
edits the named line, the error survives, and a repair round is spent learning
nothing. `server/ai/repairs.js` reads the two E1027 shapes, appends the
semicolon to the line the expression actually ends on (skipping lines that end
in a block boundary, an operator or a comment, where appending cannot be
right), and re-compiles. It runs before the model repair and before the
inference engine starts, so a punctuation fix answers in ~100 ms without
booting a 3 GB model; anything the compiler still rejects falls through to the
model repair unchanged.

E1302 gets the same treatment from the other direction. `return type mismatch:
expected int, got string` names both types and points at the `return` line
itself, so when the returned value is exactly a cast to the wrong type
(`return string(t);` in a `-> int` function) the cast is stripped, and when it
is one plain value (`return 5;` in a `-> string` function) the conversion the
compiler's own help names is applied. A composed value — `return "big " +
string(t);` — is deliberately left alone: what it should have been is not
decidable from one line, and a guessed wrap compiles while still being wrong.
Those keep the semantic warning on the card, which since this change also
carries a **Fix with AI** button, so "Parses, but the compiler still reports
E1302" is no longer a dead end.

**Prompt order is part of the fix.** In a 1.5 B code model the instruction has
to come *after* the file, not before it: placed first, recency pulls the model
to the wrong line and it rewrites something adjacent but unrelated. The message
is therefore ordered focus lines → the file → `TASK:` → format reminder.
`focusLines` pre-selects up to eight lexically relevant lines (a quoted fragment
scores 4×) so there is less text for the model to misread.

**Tests.** `npm test` runs `scripts/phase11/run.mjs` — assertions over the patch
engine (interface declarations, nested methods, indentation drift, CRLF
buffers, ambiguity, `trustRegion`), prompt building and the language facts, plus
live checks that shell out to the real `spid3r` binary. The `live-*.mjs` scripts
in the same folder are manual probes against a running bridge and are not part
of `npm test`.

### Chrome
Explorer with create/rename/delete, tabs with dirty state and middle-click close,
breadcrumbs, minimap, sticky scroll, bracket colourisation, command palette
(`Ctrl+Shift+P`), quick open (`Ctrl+P`), problems panel, output panel, resizable
bottom panel, and a status bar carrying cursor position, diagnostics counts,
language-server health, active engine, and toolchain version.

### Keyboard

| Key | Action |
|---|---|
| `Ctrl+P` | Quick open |
| `Ctrl+Shift+P` | Command palette |
| `Ctrl+S` | Save |
| `F5` | Run current file |
| `Shift+F5` | Stop |
| `Ctrl+Shift+B` | Build native |
| `Shift+Alt+F` | Format document |
| `Ctrl+J` | Toggle panel |
| `Ctrl+B` | Toggle sidebar |
| `` Ctrl+` `` | Toggle terminal |
| `F12` | Go to definition |

---

## Architecture

```
server/                     local bridge (Node, no framework beyond Express)
  spid3r-bin.js             binary resolution + process helpers
  proxy.js                  Content-Length framing for LSP/DAP over WebSocket
  bridge.js                 REST + WebSocket surface
  ai/
    socket.js               the /ai protocol: propose, generate, refactor,
                            repair, agent, chat, explain, diagnose
    patch.js                SEARCH/REPLACE parser, seven-strategy resolver,
                            trustRegion / coversRegion / duplicatesIntroduced
    language.js             compiler-verified language contract, module shape,
                            diagnosticTargets / exportDecl (compiler-directed edits)
    repairs.js              deterministic E1027 semicolon repair
    grounding.js            project index, module context, module sources
    prompts.js              primers, message builders, focusLines, section parser
    config.js               one knob set, optional config.local.json override
    runtime.js              engine lifecycle, KV cache, continuation
src/
  lib/lsp.ts                Monaco <-> LSP client and all provider registrations
  lib/textmate.ts           TextMate grammar -> Monaco tokenizer
  lib/monaco-setup.ts       language registration, theme from CSS tokens
  lib/api.ts                REST client + output parsers
  state/ide.tsx             single reducer for tabs/diagnostics/engine/output
  components/               Editor, Explorer, Tabs, Panel, StatusBar, Palette
  styles/tokens.css         every colour in the app, dark + light
```

The renderer never touches the filesystem or spawns a process. Everything
privileged goes through the bridge:

| Endpoint | Purpose |
|---|---|
| `GET /api/info` | resolved toolchain, version, workspace |
| `GET/POST /api/fs/*` | list, read, write, mkdir, rename, delete (path-scoped) |
| `POST /api/exec` | buffered one-shot command |
| `WS /lsp` | `spid3r lsp`, framed and proxied |
| `WS /dap` | `spid3r debug --dap`, framed and proxied |
| `WS /exec` | streaming run/build with cancel |
| `WS /term` | ConPTY shell |
| `WS /ai` | assistant: `propose` / `generate` / `refactor` / `repair` / `agent` / `chat` / `explain` / `diagnose` |

Filesystem paths are resolved against the workspace root and rejected if they
escape it.

---

## Design notes worth knowing

**TextMate, not Monarch.** Monaco cannot read `.tmLanguage.json`, so the grammar
is executed through `vscode-textmate` and translated into Monaco tokens. That
means the colours come from the grammar the language author maintains, not a
hand-written approximation that drifts.

**Semantic tokens are deliberately off.** The server offers 16 token types; the
TextMate grammar is more expressive, and layering both produces visible colour
flicker as each source lands at a different moment. See
`ENABLE_SEMANTIC_TOKENS` in `src/lib/lsp.ts`.

**Coverage is file-level only.** `spid3r run --coverage` reports totals per file,
not per line, so the IDE shows a percentage rather than a gutter heat map. The
profile pane is opcode-level for the same reason.

**Flags precede the file.** `spid3r run --engine=vm file.matrix` works;
`spid3r run file.matrix --engine=vm` is a usage error. `buildArgs()` in
`server/bridge.js` is the single place this ordering is encoded.

---

## Known limitations

- Go-to-definition and find-references are **single-file**. This is a language
  server limitation, not an IDE one — cross-file navigation does not exist yet
  server-side.
- **Multi-file file selection is the weakest link at 1.5 B parameters.** The
  mechanism is sound — each section is resolved, patched and compiled — but the
  code model will sometimes edit the importer when the task names the module.
  When the open file still has a compiler diagnostic afterwards, the
  deterministic `compiler-fix` card covers the cases the compiler can name
  (a private export, E1300); it does not cover a task like "move this function
  to the other file". The probe `scripts/phase11/live-agent.mjs` reports what
  the model chose rather than asserting it, because a test that hides this would
  be worse than one that says so. The change still arrives as a
  compiler-checked card and still needs approval, so the failure mode is a
  rejected diff, not a broken workspace.
- The debug adapter (`spid3r debug --dap`) is bridged and verified, but the
  step/variables UI is not built. `Debug` currently reports adapter status only.
- No extension system, no settings GUI (configuration is environment variables),
  no split editor, no git integration.
- A custom endpoint serves **chat only**, and it is chat-wide: there is no
  per-task routing, so `Explain` uses it too. With chat on a remote endpoint and
  a local code model also installed, every Generate/Refactor evicts the remote
  session and the next chat message re-establishes it — one token of probe, but
  the two engines do not co-exist (the one-resident rule is unchanged).
- The bundled renderer is ~3.9 MB because Monaco ships every language. Trimming
  to just the spid3r contributions would cut most of that.
