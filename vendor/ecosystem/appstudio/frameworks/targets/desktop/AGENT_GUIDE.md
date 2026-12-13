# AppStudio Desktop Target (Windows & macOS) — AI Agent Guide (Run, Test & Debug)

> Location: `frameworks/targets/desktop/`
> Key templates: `AppxManifest.xml.tmpl`, `package-msix.ps1.tmpl` (Windows) · `Info.plist.tmpl`, `package-dmg.sh.tmpl` (macOS) · `app.desktop.tmpl` (Linux) · `update-feed.json.tmpl`.
> Runners & builders: `core/cli/RunDev.mt`, `core/cli/BuildDesktop.mt`, `frameworks/targets/host.html`.

---

## 1. Prerequisites

- **Spid3r CLI (`spid3r`)** on `PATH` (v1.5.0+).
- **Windows:** WebView2 Runtime (built into Windows 10/11) + MSVC/LLVM if building AOT desktop binaries.
- **macOS:** WKWebView (built into macOS) + Xcode Command Line Tools (`xcode-select --install`).
- Check environment:
  ```powershell
  spid3r run studio.mt doctor
  ```

---

## 2. How to Run on Windows & macOS

### Interactive Desktop Window (Fastest Dev Loop)
```powershell
# Default engine
spid3r run studio.mt run examples/<app>

# With WebView DevTools enabled (inspect DOM / CSS / JS console)
spid3r run studio.mt run examples/<app> --devtools

# Force specific Spid3r engine (compare tree semantic oracle vs bytecode VM)
spid3r run studio.mt run examples/<app> --engine tree --devtools
spid3r run studio.mt run examples/<app> --engine vm --devtools
```

### AppStudio Control Panel GUI
```powershell
# Windows (or double-click AppStudio.bat)
spid3r run studio.mt gui

# macOS / Linux
spid3r run studio.mt gui
```

### Hot-Reload Web Preview (Instant Browser Iteration on Windows/macOS)
```powershell
spid3r run studio.mt dev examples/<app> --target web --port 8080
```

### Build Standalone Desktop Executable
```powershell
# Debug build
spid3r run studio.mt build examples/<app> --target desktop

# Release build (strict payload verification + packaging scripts)
spid3r run studio.mt build examples/<app> --target desktop --release
```
- **Windows output:** `examples/<app>/build/desktop/<AppName>.exe` (+ `AppxManifest.xml`, `package-msix.ps1`).
- **macOS output:** `examples/<app>/build/desktop/<AppName>` (+ `Info.plist`, `package-dmg.sh`).

---

## 3. How to Test on Windows & macOS

### Full Framework & CLI Test Suite
```powershell
# Windows PowerShell
Remove-Item Env:SPID3R_PATH -ErrorAction SilentlyContinue
spid3r run studio.mt test
node --test core/tests/client_js.test.mjs
```
```bash
# macOS / Linux
unset SPID3R_PATH
spid3r run studio.mt test
node --test core/tests/client_js.test.mjs
```

### Headless GUI Dry-Run Smoke Tests (CI & Agent Safe)
```powershell
# Windows PowerShell
$env:SPID3R_PATH = '.;frameworks;core;core/cli'
spid3r gui core/gui/main.mt --html core/gui/host.html --dry-run once
spid3r gui examples/demo/main.mt --html frameworks/targets/host.html --dry-run once
```
```bash
# macOS / Linux
SPID3R_PATH=".:frameworks:core:core/cli" spid3r gui core/gui/main.mt --html core/gui/host.html --dry-run once
SPID3R_PATH=".:frameworks:core:core/cli" spid3r gui examples/demo/main.mt --html frameworks/targets/host.html --dry-run once
```

### Architecture & Static Check
```powershell
spid3r run studio.mt check examples/<app> --arch
```

---

## 4. How to Debug on Windows & macOS

1. **WebView DevTools (`--devtools`):**
   - Run `spid3r run studio.mt run examples/<app> --devtools`.
   - Right-click anywhere in the window → **Inspect** (Windows WebView2 DevTools / macOS Web Inspector) to inspect HTML, CSS variables, `window.ipc.postMessage`, and console errors.
2. **Engine Differential Check (`tree` vs `vm`):**
   - If behavior looks wrong in desktop mode, run once with `--engine tree` (the semantic oracle) and once with `--engine vm`. If `tree` works and `vm` fails, it's a Spid3r VM issue (log locally in `bugs.html`, never commit `bugs.html`).
3. **Diagnostic Logs & Reports:**
   - Control Panel log: `docs/logs/studio-control-panel.log`
   - Diagnostic report JSON: `docs/reports/latest-diagnostics.json`
4. **Known Desktop Pitfalls:**
   - **Bytecode extension must be `.matrixc`:** `BuildDesktop.mt` `bytecode_path()` pins `._tmp_<name>.matrixc`. Any other extension fails `spid3r build --bytecode` with `the payload would contain no program`.
   - **`exec_capture(cmd, argv, stdin)` 3rd arg:** Must be `null` or `string` (never an `int`).
   - **`client.js` mirror:** Edits to `frameworks/studio/client.js` MUST also be mirrored into `frameworks/studio/ClientJS.mt`.
   - **Windows PowerShell UTF-8 BOM trap:** Never edit `.mt` files with `Set-Content`; use BOM-free UTF-8 file edit tools.
   - **System default-app opening (`open_with_system`):** On Windows uses detached hidden `powershell` with `Start-Process` via env var (`FMSP_TARGET`) to avoid shell-escaping bugs; on macOS uses `open <path>`.
