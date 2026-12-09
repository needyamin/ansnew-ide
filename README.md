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

### AI assistant — local, two engines, one resident
The AI chat runs entirely on this machine. The header dropdown switches between
two chat models; switching evicts the resident engine first, so RAM never holds
two at once:

| Model | Engine | Measured on this machine (CPU-only) | Licence |
|---|---|---|---|
| `gemma-3n-e2b-it-q4km` (default) | `vendor/llama/llama-server.exe` | ~33 tok/s decode, TTFB 1.3–2.2 s, 3.0 GB | Gemma Terms |
| `ternary-bonsai-2-9b-q2_0` | `vendor/colibri/coli serve` (Colibrì core) | ~16.4 tok/s decode, TTFB 1.7–5.0 s, 2.8 GB | Apache-2.0 |

Both models answer under the same rules: they cannot touch the filesystem, every
proposed change arrives as a diff card with a real `spid3r check` verdict before
Apply is enabled, and file creation is approval-gated. Inline ghost-text
completion is a separate FIM model (`qwen2.5-coder-1.5b`) and is unchanged by the
switcher. Numbers come from `scripts/colibri/bench.mjs`; rerun it rather than
trusting any table, including this one.

`vendor/colibri/` is a build/distribution artefact and is not in this repository —
place the Colibrì distribution (containing `coli.cmd`, `qwen36.exe` and the
gateway scripts) there to enable the second engine; the switcher reports what is
missing otherwise.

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
- The debug adapter (`spid3r debug --dap`) is bridged and verified, but the
  step/variables UI is not built. `Debug` currently reports adapter status only.
- No extension system, no settings GUI (configuration is environment variables),
  no split editor, no git integration.
- The bundled renderer is ~3.9 MB because Monaco ships every language. Trimming
  to just the spid3r contributions would cut most of that.
