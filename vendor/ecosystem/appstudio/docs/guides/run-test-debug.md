# AppStudio — Run, Test & Debug Guide (Windows, macOS, iOS, Android)

> **Audience:** AI agents and developers working in AppStudio (`studio.mt`, `frameworks/`, `core/`, `examples/`).
> All commands below assume CWD is the AppStudio root unless noted otherwise.

---

## 0. Fast Orientation & Environment Rules

- **CLI entry:** `spid3r run studio.mt <command> [args]` (or `studio <command>` after `spid3r run studio.mt install`).
- **Import path (`SPID3R_PATH`):** When invoking `spid3r` directly on an app or test file (bypassing `studio.mt`), you **must** set `SPID3R_PATH`:
  - Windows PowerShell: `$env:SPID3R_PATH = "frameworks;examples/<app>;examples/<app>/vendor"`
  - macOS / Linux: `export SPID3R_PATH="frameworks:examples/<app>:examples/<app>/vendor"`
- **UTF-8 / No BOM:** Never use PowerShell `Get-Content`/`Set-Content` on `.mt` or `.sh` files (writes UTF-8 BOM and breaks `spid3r fmt --check`).
- **Throwaway scripts:** Never leave stray `.mt` files inside the repo — `spid3r run studio.mt test` runs `fmt --check` across the whole tree. Put scratch scripts in `%TEMP%` / `/tmp`.
- **Platform-specific guides:**
  - Windows & macOS: [`frameworks/targets/desktop/AGENT_GUIDE.md`](../../frameworks/targets/desktop/AGENT_GUIDE.md)
  - iOS (WSL2 `xtool` & macOS Xcode): [`frameworks/targets/ios/AGENT_GUIDE.md`](../../frameworks/targets/ios/AGENT_GUIDE.md)
  - Android (Gradle & `adb`): [`frameworks/targets/android/AGENT_GUIDE.md`](../../frameworks/targets/android/AGENT_GUIDE.md)
  - FMSP showcase app: [`examples/fmsp/AGENT_GUIDE.md`](../../examples/fmsp/AGENT_GUIDE.md)

---

## 1. Check Environment & Toolchains First

```powershell
spid3r run studio.mt doctor
spid3r run studio.mt toolchain list
```

---

## 2. Running Apps (All Platforms)

| Platform | Command | Notes |
| :--- | :--- | :--- |
| **Control Panel GUI** | `spid3r run studio.mt gui` (or double-click `AppStudio.bat` on Windows) | Visual launcher for run/build/doctor/iPhone deploy |
| **Windows / macOS (Desktop)** | `spid3r run studio.mt run examples/<app> [--engine tree\|vm] [--devtools]` | Opens native desktop WebView window |
| **Web / Hot-Reload Dev** | `spid3r run studio.mt dev examples/<app> --target web [--host 0.0.0.0] [--port 8080]` | Live WASM preview in any browser |
| **iOS (iPhone via USB)** | `spid3r run studio.mt ios run examples/<app>` | Builds SwiftPM package, signs & installs via `xtool` (WSL2 on Windows, native on macOS) |
| **Android (Project / APK)** | `spid3r run studio.mt build examples/<app> --target android` then `gradlew assembleDebug` + `adb install` | Self-bootstrapping Gradle wrapper (only JDK + Android SDK needed) |
| **Desktop Standalone Binary** | `spid3r run studio.mt build examples/<app> --target desktop [--release]` | Emits native `.exe` (Windows) or macOS binary + packaging scripts |

---

## 3. Testing (All Layers)

### Full AppStudio SDK Verification
```powershell
Remove-Item Env:SPID3R_PATH -ErrorAction SilentlyContinue
spid3r run studio.mt test
node --test core/tests/client_js.test.mjs
```

### Static & Architecture Check for Any App
```powershell
spid3r run studio.mt check examples/<app> --arch
```

### Single App Unit Tests (e.g. FMSP or Demo)
```powershell
# Windows PowerShell
$env:SPID3R_PATH = "$PWD\frameworks;$PWD\examples\fmsp;$PWD\examples\fmsp\vendor"
spid3r run examples/fmsp/tests/fmsp_test.mt
spid3r run examples/fmsp/tests/lanshare_test.mt
```
```bash
# macOS / Linux
SPID3R_PATH="$PWD/frameworks:$PWD/examples/fmsp:$PWD/examples/fmsp/vendor" spid3r run examples/fmsp/tests/fmsp_test.mt
```

### Headless Desktop GUI Smoke Test (No Interactive Window)
```powershell
$env:SPID3R_PATH = '.;frameworks;core;core/cli'
spid3r gui core/gui/main.mt --html core/gui/host.html --dry-run once
spid3r gui examples/demo/main.mt --html frameworks/targets/host.html --dry-run once
```

### Platform Build Verification
- **Web:** `spid3r run studio.mt build examples/<app> --target web`
- **iOS (compile check without iPhone plugged in):** `spid3r run studio.mt build examples/<app> --target ios`, then compile with `xtool dev build` (on Windows WSL2, stage to Linux ext4 — see `frameworks/targets/ios/AGENT_GUIDE.md`).
- **Android (unit tests + APK):** `cd examples/<app>/build/android/AndroidApp && ./gradlew testDebugUnitTest assembleDebug`

---

## 4. Debugging by Platform

### Windows & macOS Desktop
1. **DevTools Inspector:** Run `spid3r run studio.mt run examples/<app> --devtools` (right-click → Inspect in WebView2 on Windows / WKWebView on macOS).
2. **Switch VM vs Tree Oracle:** If you suspect a VM bug vs app bug, compare `--engine tree` and `--engine vm`.
3. **Logs:** Check `docs/logs/studio-control-panel.log` and `docs/reports/latest-diagnostics.json`.
4. **Client runtime mirror trap:** `frameworks/studio/client.js` is mirrored inside `frameworks/studio/ClientJS.mt`. Always update **both** or builds ship stale JS.

### iOS (iPhone)
1. **Toolchain & Auth health:** `spid3r run studio.mt ios status`, `spid3r run studio.mt ios devices`, `spid3r run studio.mt ios auth-status` (check `Token expiry`!).
2. **Live device logs:**
   - Windows WSL2: `wsl -e bash -lc "idevicesyslog | grep -iE 'FMSP|appstudio|webkit'"`
   - macOS: `idevicesyslog` or Xcode → Window → Devices and Simulators → Open Console.
3. **WebView JS/DOM inspection (macOS):** iPhone Settings → Safari → Advanced → Web Inspector ON → macOS Safari → Develop → `<iPhone>` → `FMSP`.
4. **WSL2 space/DrvFs build trap:** `IosToolchain.mt` automatically stages `/mnt/...` builds to `~/.cache/appstudio-xtool/<hash>` so C-target builds (`swift-nio`) don't fail on spaces or Windows DrvFs.
5. **Custom `appstudio://` scheme & native bridge:** Check `StudioSchemeHandler` and `userContentController(_:didReceive:)` in `frameworks/targets/ios/App.swift.tmpl`.

### Android
1. **WebView DevTools (Windows & macOS):** Connect phone/emulator with USB debugging → open Chrome → `chrome://inspect/#devices` → click **inspect** under the app's WebView.
2. **Native Kotlin / Bridge logs:** `adb logcat -s AndroidRuntime:E WebView:W chromium:I System.err:W`
3. **Common Android pitfalls:**
   - Cleartext `http://` blocked unless `android.cleartext: true` in `studio.json`.
   - `FileProvider` URIs require `frameworks/targets/android/file_paths.xml.tmpl` paths to match the directory (`FMSP/`).
   - Generated `gradlew.bat` must stay CRLF on Windows.

---

## 5. Quick Troubleshooting Cheat-Sheet

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `unknown module` when running `spid3r run` directly | `SPID3R_PATH` missing | Export `SPID3R_PATH` or invoke via `spid3r run studio.mt ...` |
| `fmt --check` fails in `studio.mt test` | Unformatted `.mt` or stray scratch `.mt` | Run `spid3r fmt <file>` and delete scratch `.mt` files |
| `xtool` hangs during iOS build | Expired Apple ID token prompting on stdin | Run `spid3r run studio.mt ios auth` in an interactive terminal |
| `xtool dev build` fails with `.scan` missing on WSL | Building directly on `/mnt/c/...` (DrvFs / space in path) | Build in Linux ext4 stage (`~/.cache/appstudio-xtool/...`) |
| `error[build]: the payload would contain no program` | Desktop bytecode file doesn't end in `.matrixc` | Always use `BuildDesktop.bytecode_path()` |
| `ARCH-04` failure on `state.set` | State key name contains `"token"` | Rename key (e.g. `share_nonce`) |
| Compiler hangs on `App` builder | >21 chained `.handler(...)` calls (BUG-37) | Register handlers in a `for` loop |
