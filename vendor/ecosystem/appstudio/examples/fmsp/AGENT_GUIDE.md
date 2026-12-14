# FMSP (`examples/fmsp`) — AI Agent Guide (Run, Test & Debug)

> Cross-platform File Manager + Wi-Fi Transfer + Worldwide Public Tunnel + iPhone Photos Gallery.
> Entry points: `main.mt` (desktop), `app.mt` (MVC composition root), `studio.json` (manifest & CSP).

---

## 1. Quick Commands (Run from AppStudio Root)

### Static & MVC Architecture Check
```powershell
spid3r run studio.mt check examples/fmsp --arch
```

### Run All FMSP Automated Tests
**Windows (PowerShell):**
```powershell
$env:SPID3R_PATH = "$PWD\frameworks;$PWD\examples\fmsp;$PWD\examples\fmsp\vendor"
spid3r run examples/fmsp/tests/fmsp_test.mt
spid3r run examples/fmsp/tests/lanshare_test.mt
```
**macOS / Linux:**
```bash
SPID3R_PATH="$PWD/frameworks:$PWD/examples/fmsp:$PWD/examples/fmsp/vendor" spid3r run examples/fmsp/tests/fmsp_test.mt
SPID3R_PATH="$PWD/frameworks:$PWD/examples/fmsp:$PWD/examples/fmsp/vendor" spid3r run examples/fmsp/tests/lanshare_test.mt
```

### Run & Build per Platform
| Platform | Command |
| :--- | :--- |
| **Windows / macOS Desktop** | `spid3r run studio.mt run examples/fmsp --devtools` |
| **Desktop Standalone** | `spid3r run studio.mt build examples/fmsp --target desktop [--release]` |
| **Web / WASM** | `spid3r run studio.mt build examples/fmsp --target web` |
| **iOS (generate only)** | `spid3r run studio.mt build examples/fmsp --target ios` |
| **iOS (deploy to iPhone)** | `spid3r run studio.mt ios run examples/fmsp` |
| **Android (generate)** | `spid3r run studio.mt build examples/fmsp --target android` |

---

## 2. Architecture & Platform Bridges

- **Desktop (Windows / macOS):** Uses native filesystem (`FmspService.mt`), system default-app launcher (`open_with_system`), `LanShareService.mt` (local HTTP server on port `8688` + free Cloudflare Quick Tunnel `*.trycloudflare.com`).
- **iOS (`frameworks/targets/ios/App.swift.tmpl`):**
  - Native FS under `Documents/FMSP/` via `window.webkit.messageHandlers.studioNative` (`ios_fs_*` on background `ioQueue`).
  - Fast off-main-thread thumbnails & file streaming via `StudioSchemeHandler`: `appstudio://app/__photo_thumb`, `appstudio://app/__local_thumb`, `appstudio://app/__local_file`.
  - Two-way iPhone Photos integration (`photos_list_albums`, `photos_list_assets`, `photos_export`, `ios_save_to_photos`).
  - Wi-Fi Transfer (`StudioLanServer`) + Public HTTPS Tunnel (`localhost.run:22` via `swift-nio-ssh`, 20 KB chunked uploads via `/api/upload_chunk`).
- **Android (`frameworks/targets/android/MainActivity.kt.tmpl`):**
  - Native FS + `FileProvider` default-app opening + MediaStore Gallery/Downloads export + `StudioAndroidLanServer` + Pinggy SSH Tunnel (`JSch 2.28.9` on `free.pinggy.io:443`).

---

## 3. FMSP-Specific Rules & Debugging Traps

1. **Handler registration loop (BUG-37):** Keep handlers registered via the `for h in handlers` loop in `app.mt` — never chain >21 `.handler(...)` calls.
2. **State key rule (`ARCH-04`):** Never store a `state.set` key containing `"token"` — use `"share_nonce"`.
3. **Nested `if`-expression trap:** Avoid nested `if { ... } else { ... }` inside another `if`-expression branch; assign inner branches to a local `let` first.
4. **Testing mobile callbacks headlessly:** `tests/fmsp_test.mt` tests `on_tunnel_native_started`, `on_photos_albums_loaded`, `on_photos_assets_loaded`, `on_photos_toggle`, `on_photos_import_done`, and `LocalView` HTML rendering directly in Spid3r without needing a phone.
5. **See platform guides for deep native debugging:**
   - [`../../docs/guides/run-test-debug.md`](../../docs/guides/run-test-debug.md)
   - [`../../frameworks/targets/ios/AGENT_GUIDE.md`](../../frameworks/targets/ios/AGENT_GUIDE.md)
   - [`../../frameworks/targets/android/AGENT_GUIDE.md`](../../frameworks/targets/android/AGENT_GUIDE.md)
   - [`../../frameworks/targets/desktop/AGENT_GUIDE.md`](../../frameworks/targets/desktop/AGENT_GUIDE.md)
