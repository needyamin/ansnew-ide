# AppStudio Architecture

**AppStudio (Spid3r Studio v1.5.0)** is a cross-platform application framework, multi-file bundler, CLI, and MVC Desktop Control Panel authored in **Spid3r v1.5.0** (`.mt`), targeting **Web/PWA**, **Android**, **iOS**, **Windows**, **macOS**, and **Linux**.

---

## 1. Repository Layout (3-Layer Structure)

**Layer 1 — SDK source (this repo):**

| Tier | Path | Responsibility |
| :--- | :--- | :--- |
| **1. Frameworks** | `frameworks/` | Core reactive runtime (`frameworks/studio/*.mt` + `client.js`), 6-platform target templates (`frameworks/targets/*`), starter scaffolding templates (`frameworks/templates/starter/*`), and `registry.json`. |
| **2. Core & Tools** | `core/` | Single-source version constants (`core/Version.mt`), CLI subcommands (`core/cli/*.mt`, incl. `Install.mt` & `Toolchain.mt`), scope-aware bundler (`core/tools/FlatKit.mt`), diagnostics (`core/Diagnostics.mt`), recovery (`core/Recovery.mt`), extension registry (`core/Plugins.mt`), MVC Control Panel (`core/gui/*`), and automated tests (`core/tests/*`). |
| **3. Packages** | `packages/` | Checksum-pinned toolchain catalog (`catalog.json` + `catalog.json.sha256`) driving on-demand `studio toolchain install` downloads. |
| **4. Docs** | `docs/` | Visual Developer Handbook (`documentation.html`), SVG architecture diagrams, onboarding & workflow guides (`guides/`), language tutorial (`tutorials/`), configuration reference (`references/`), logs, and QA reports. |
| **5. Examples** | `examples/` | Showcase multi-file application (`examples/demo/`). User apps are self-contained projects created in any folder via `studio new`. |

**Layer 2 — SDK home (per-user, created by `studio install`):** `%LOCALAPPDATA%\AppStudio` (Windows) or `~/.appstudio` (Linux/macOS) holds the installed SDK copy (`sdk/`, resolved via `APPSTUDIO_HOME`), launcher shims (`bin/`), managed toolchains (`toolchains/` — `xtool 1.24.0`, versioned `spid3r.wasm`/`spid3r.js` runtime cache with `checksums.sha256`, `Xcode .xip` installers), and `cache/` + `logs/`. Toolchains are never stored inside the repo or a user app.

**Layer 3 — User apps (anywhere on disk):** each app is fully self-contained (`studio.json`, `vendor/studio/` pinned runtime, `build/` outputs), so projects can live in any folder and be opened from the Control Panel via *Open Project*.

---

## 2. Layered Framework Architecture (`frameworks/studio/`)

AppStudio separates declarative app authoring from platform transport:

1. **Foundation, Validation & Logging:** `Util.mt` (defensive deep-copy, context-aware HTML/CSS/URL escaping, FNV-1a), `Errors.mt` (`AppError`, structured Result helpers), `Validate.mt` (`Validator`, `required`, `email`, `url`, `range_int`, `one_of`), `Log.mt` (ring-buffered logger with automatic secret redaction), `EventBus.mt` (error-isolated pub/sub).
2. **Application State, Caching & Persistence:**
   - `State.mt`: Deep-copied reactive in-memory key-value store.
   - `Storage.mt`: Crash-safe JSON persistence using `.bak` backups, corruption locks, schema migrations, dirty-flag `batch`/`flush`, `DefaultStore`, and `write_file_atomic()`.
   - `Store.mt`: Interface-backed `Store` contract implemented by `MemoryStore` and `FileStore`, plus a DI `Container`.
   - `Cache.mt`: `CacheStore` contract with L1 `MemoryCache` (LRU + TTL + tag invalidation) and L2 `PersistentCache` (SWR over `interface Store`).
   - `Cookies.mt` & `Session.mt`: RFC-6265 `CookieJar` (`Secure`/`HttpOnly`/subdomain isolation/Vault split) and `SessionManager` (timeouts, Vault tokens, atomic `revoke()`).
3. **Presentation & Localization:** `Theme.mt` (light/dark schemes & custom token overrides), `CSS.mt` (sanitized `:root` vars & RTL logical CSS), `I18n.mt` (locale catalog & RTL direction), `Components.mt` (declarative UI node constructors + `ui.component` memoization), `Render.mt` (O(1) table-dispatched HTML renderer with roving `tabindex` & ARIA).
4. **Navigation, Networking & Host Bridge:**
   - `Router.mt`: Multi-tab navigation stacks (`push`, `pop`, `replace`, `switch_tab`, `snapshot`, `restore`).
   - `Bridge.mt`: Entry shim binding (`install` + `install_window_api`), CSPRNG `slot_nonce` (`random_bytes` on native / `sha256` on WASM), authenticated slot dispatch, host capabilities (`host_caps` / `has_cap`), 15 host effects, and desktop window controls.
   - `Http.mt`: SSRF-guarded sync/async HTTP (`spawn` workers on native, host effects on WASM/mobile) with host allow-listing.
   - `ClientJS.mt` + `client.js`: Browser/WebView runtime (keyed DOM morphing, atomic `postUiWithFlush`, modal focus trap, roving tablist, WebCrypto AES-GCM, native bridge dispatch).
   - `App.mt`: Application builder (`page`, `handler`, `tab_pages`, `boot`, `on_ready`, `on_error`, `on_deep_link`, `window_size`, `window_min_size`, `window_bg`, `window_icon`, `on_resize`, `on_focus`, `on_theme_changed`, `on_file_drop`, `on_before_close`), queued re-entrant `render()`, and `wasm_run()`.

---

## 3. Runtime Execution Models

### Native Desktop (`spid3r gui` / `BuildDesktop`)
- Long-lived `tao` + WebView2/WKWebView/WebKitGTK process served over `https://spid3r.app` (`isSecureContext === true`).
- Entry `main.mt` binds the 5 core `gui_*` shims via `.bridge(...)` and optional Spid3r v1.5.0 window controls via `.window_bridge(...)`.
- `App.run()` applies Phase-1 window geometry/theme/background color (preventing startup flash), mounts `ClientJS`, restores optional `.studio-hot-state.json` on hot reload, subscribes `ui`, `ready`, and optional window lifecycle events, and morphs the DOM via `window.__studio.patch()`.
- Release desktop builds (`--release`) compile a minimal `run_payload_strict()` launcher with `--bytecode`, `--embed`, `--bundle-runtime`, platform packaging templates (MSIX/DMG/desktop), and `update-feed.json`.

### Web / Mobile WASM (`BuildWeb` / `BuildAndroid` / `BuildIos`)
- Bundled by `core/tools/FlatKit.mt` (single-pass scope-aware emitter):
  - Isolates module top-level symbols (`pub_`, `cls_`, `iface_`, `enum_`, `mod_`) while preserving class methods, fields, and enum variant constructors.
  - Supports Spid3r v1.5.0 `import "mod" as alias;`, `import { a, b as c } from "mod";`, embedded stdlib module passthrough (`import "semver" as __std_semver;`), `.mt` sources, `enum` + exhaustive `match`, destructuring `let (a, b) = ...`, bare `catch e`, C-style `for let`, and `line_map` / `map_line`.
- `wasmworker.js` and `wasmhost.template.html` load definitions once into a **persistent `spid3r.wasm` v1.5.0 session** (`sp.evalSession(..., 'vm')`) and dispatch events via `__studio_dispatch(evJson)` (with stateless `sp.eval()` fallback).
- Each turn exchanges an envelope (`event`, `router`, `state`, `storage`, `theme`, `i18n`, `slot_nonce`, `frame_epoch`, `caps`) and returns an atomic `@@STUDIO_FRAME@@` payload (`css`, `html`, `html_hash`, `storage_version`, `effects`).

---

## 4. Pure MVC Desktop Control Panel (`core/gui/`)

- **Model (`core/gui/models/StudioModel.mt`):** Tracks the 5-tier inventory, active project metadata, source file discovery, notifications, documentation catalog, and version constants from `core/Version.mt`.
- **Controller (`core/gui/controllers/StudioController.mt` & `core/gui/Jobs.mt`):** Coordinates multi-kind project switching/creation (`ui_app`, `cli`, `hybrid_web`), external editor handoff (`Open in VS Code` / `Open Folder`), Desktop/CLI/Web LAN execution, project tests (`<app>/tests/*.mt`), `spid3r fmt`, strict checks + `Diagnostics.mt` analysis, `Recovery.mt`, Debug/Release `--release` builds, and log/report export.
- **Views (`core/gui/Shell.mt` + `core/gui/pages/*.mt`):** Fixed sidebar with official `core/app_studio.svg` logo + 3 clean views (`Projects`, `Build`, `Setup`) + 2 topbar actions (`Run`, `Open in VS Code`) + collapsible bottom Output drawer.

---

## 5. Security & Verification Gates

Every Web/Android/iOS build runs `BuildWeb.verify_flat_bundle()`:
1. **Secret Scanner (`BuildWeb.scan_secrets`):** Blocks hardcoded AWS/GitHub/Stripe/Slack/Google API keys and PEM private key blocks.
2. **Strict Compiler + Architecture Linter (`spid3r check --deny-warnings` + `RunDev.check_architecture`):** Enforces strict compiler checks and MVC boundary rules (`ARCH-01`..`ARCH-06`).
3. **Supply-Chain Integrity:** `Exec.sha256_file()` and `Exec.sri_sha256_attr()` compute native SHA-256 digests and SRI attributes for `spid3r.js`; `--release` emits CycloneDX 1.5 `sbom.json`.
4. **Web Hardening:** Per-build CSP nonce (`nonce-{{APP_CSP_NONCE}}`), `require-trusted-types-for 'script'`, `trusted-types appstudio`, SHA-256 SRI, and configurable `connect-src`.
