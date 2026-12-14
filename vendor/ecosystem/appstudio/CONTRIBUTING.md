# Contributing to Spid3r Studio (AppStudio)

Thank you for contributing to **Spid3r Studio**! This guide covers environment setup, coding standards, architectural rules, extension recipes, and the verification checklist required before submitting changes.

---

## 1. Prerequisites & Local Setup

1. Install **Spid3r v1.5.0+** (`spid3r` on `PATH`) and **Node.js** (for `client_js.test.mjs`).
2. Verify your environment from the repository root:
   ```powershell
   spid3r run studio.mt doctor
   ```
3. Run the full verification suite before making changes:
   ```powershell
   Remove-Item Env:SPID3R_PATH -ErrorAction SilentlyContinue
   spid3r run studio.mt test
   node --test core/tests/client_js.test.mjs
   ```

---

## 2. Project Structure & Placement Rules

Keep the 3-layer architecture intact (SDK source repo / per-user SDK home / self-contained apps):

- `frameworks/studio/` — Core UI framework modules (`.mt`) and `client.js`.
- `frameworks/targets/` — Host shells, WASM worker, Service Worker, Android, iOS, and Desktop templates.
- `frameworks/templates/` — Starter project templates used by `studio new` (apps are scaffolded in any folder).
- `packages/` — Checksum-pinned toolchain catalog (`catalog.json` + `.sha256` sidecar). Toolchains download to the per-user SDK home (`%LOCALAPPDATA%\AppStudio` / `~/.appstudio`) — never commit binaries.
- `docs/` — Guides, tutorials, references, SVG diagrams, and HTML handbook.
- `examples/` — Showcase app (`examples/demo/`).
- `core/` — CLI subcommands (`core/cli/`, incl. `Install.mt` & `Toolchain.mt`), bundler (`core/tools/`), Control Panel (`core/gui/`), `Version.mt`, `Diagnostics.mt`, `Recovery.mt`, `Plugins.mt`, and automated tests (`core/tests/`).

---

## 3. Coding Conventions (Spid3r v1.5.0)

1. **UTF-8 without BOM + LF line endings:** Never write `.mt` files with a UTF-8 BOM. Format all modified `.mt` files with `spid3r fmt`.
2. **Strict `--deny-warnings`:** Every `.mt` file must pass `spid3r check --deny-warnings` cleanly (no unused variables, unused parameters, unused imports, or unreachable code). Prefix intentionally unused variables with distinct `_` names (e.g., `_ev`, `_unused`).
3. **Explicit visibility:** In Spid3r v1.5.0, class members and top-level declarations default to private. Mark exported APIs, class methods, and public fields with `public`.
4. **Raw strings for embedded code:** Regular `"..."` strings interpolate `{ident}` holes. Always use `r#"..."#` for JS, CSS, HTML, or JSON code blocks.
5. **Root-relative imports:** Parent-relative `../` imports are disallowed. Use root-relative paths (`import "studio/Components" as ui;`, `import "core/Version" as ver_info;`).
6. **Sync `ClientJS.mt` and `client.js`:** Whenever you edit client runtime JS in `frameworks/studio/ClientJS.mt`, update `frameworks/studio/client.js` identically (`client_js.test.mjs` enforces byte-for-byte parity).
7. **Single source of version truth:** Reference `core/Version.mt` (`STUDIO_VERSION`, `SPID3R_TARGET_VERSION`) instead of hardcoding version literals.
8. **Defensive copies & error boundaries:** Return `U.deep_copy(...)` from state/storage getters and handle operational I/O via `Result` (`is_ok()` / `is_err()`) or `try/catch`.

---

## 4. Extension Recipes

### Adding a UI Component
1. Add the constructor function in `frameworks/studio/Components.mt` returning a node map `{"el": "...", ...}`.
2. Add its HTML renderer in `frameworks/studio/Render.mt` and register it in the O(1) element dispatch table.
3. Add styles in `frameworks/studio/CSS.mt` using CSS variables (`--primary`, `--surface`, `--border`, etc.) and logical RTL-friendly properties (`padding-inline`, `inset-inline-*`).
4. Add unit tests in `core/tests/framework.mt` verifying escaped output and ARIA attributes.

### Adding a CLI Subcommand
1. Implement the handler in an existing or new module under `core/cli/`.
2. Wire the route in `studio.mt` and update `usage()` in `core/cli/Args.mt`.
3. Document the command in `docs/references/configuration-reference.md`.

### Adding a Control Panel View
1. Create a page module under `core/gui/pages/` exporting a `public fn <PageName>() -> map`.
2. Register the page in `core/gui/app.mt` and add its sidebar navigation item in `core/gui/Shell.mt`.
3. Verify dark/light rendering in `core/tests/gui_center.mt` and `--dry-run`.

---

## 5. Pre-PR Verification Checklist

Run all checks from the repository root after your final edit:

```powershell
# 1. Canonical format + strict static checks + all 5 .mt test suites
Remove-Item Env:SPID3R_PATH -ErrorAction SilentlyContinue
spid3r run studio.mt test

# 2. ClientJS, DOM morph, wasmhost & spid3r.wasm runtime suite
node --test core/tests/client_js.test.mjs

# 3. Headless GUI smoke checks
$env:SPID3R_PATH = '.;frameworks;core;core/cli'
spid3r gui core/gui/main.mt --html core/gui/host.html --dry-run once
spid3r gui examples/demo/main.mt --html frameworks/targets/host.html --dry-run once
Remove-Item Env:SPID3R_PATH -ErrorAction SilentlyContinue

# 4. Multi-target build smoke test (optional local sanity check)
spid3r run studio.mt build examples/demo --target web
spid3r run studio.mt clean examples/demo
```

Ensure `git status --short` contains no leftover `_test_*`, `._tmp_*`, or `build/` artifacts, and never commit local-only `bugs.html` or `AGENTS.md` if ignored.
