# AppStudio iOS Target — AI Agent Guide (Run, Test & Debug)

> Location: `frameworks/targets/ios/`
> Key templates: `Package.swift.tmpl`, `App.swift.tmpl`, `Info.plist.tmpl`, `Entitlements.plist.tmpl`, `xtool.yml.tmpl`.
> Generator: `core/cli/BuildIos.mt` · Toolchain bridge: `core/cli/IosToolchain.mt`.

---

## 1. Prerequisites & Health Check

```powershell
spid3r run studio.mt ios status
spid3r run studio.mt ios auth-status   # Check "Token expiry" — expired tokens still print "Logged in."
spid3r run studio.mt ios devices       # Check usbipd (Windows) + usbmuxd + idevice_id
```

- **Windows:** Uses WSL2 Ubuntu + Swift (`~/.local/share/swiftly/bin`) + Darwin iOS Swift SDK + managed `xtool 1.24.0` + `usbipd-win` + `usbmuxd`.
- **macOS:** Uses native `xtool` or Xcode (`open examples/<app>/build/ios/<AppName>/Package.swift`).

---

## 2. How to Build & Run on iPhone

### Generate the SwiftPM iOS Package Only
```powershell
spid3r run studio.mt build examples/<app> --target ios
# Output: examples/<app>/build/ios/<SwiftName>/
```

### Build, Sign & Install on Connected iPhone (USB)
```powershell
spid3r run studio.mt ios run examples/<app>
```
*(Or click **One-Click Install on iPhone** in `spid3r run studio.mt gui`.)*

### Re-authenticate Apple ID (Interactive Terminal Only — Never Run Captured)
```powershell
spid3r run studio.mt ios auth
# Follow printed command in a live terminal: xtool auth login
```

---

## 3. How to Compile-Test iOS Without an iPhone Connected

**CRITICAL WSL2 RULE:** On Windows, **do NOT run `xtool dev build` directly inside `/mnt/c/...`** if the path contains spaces (e.g. `Spid3r Ecosystem`) or C-module dependencies (`swift-nio` / `swift-nio-ssh`). `swift-build` fails with `Failed to query serialized dependencies ... .scan`. Always stage to Linux ext4 (`~/.cache/appstudio-xtool/<hash>`), which `core/cli/IosToolchain.mt` already does automatically for `ios run`:

```powershell
# Compile-verify generated iOS package via WSL2 ext4 stage (PowerShell)
@'
export PATH="$HOME/.local/share/swiftly/bin:$HOME/.local/bin:$PATH"
XTOOL="/mnt/c/Users/needyamin/AppData/Local/AppStudio/toolchains/xtool/1.24.0/squashfs-root/usr/bin/xtool"
SRC="/mnt/c/Users/needyamin/OneDrive/Desktop/Spid3r Ecosystem/AppStudio/examples/fmsp/build/ios/FMSP"
KEY=$(printf '%s' "$SRC" | sha256sum | cut -c1-12)
STAGE="$HOME/.cache/appstudio-xtool/$KEY"
mkdir -p "$STAGE"
rm -rf "$STAGE/Sources" "$STAGE/Assets.xcassets" "$STAGE/xtool"
cp -a "$SRC/Sources" "$SRC/Assets.xcassets" "$SRC/Package.swift" "$SRC/Info.plist" "$SRC/LaunchScreen.storyboard" "$SRC/Entitlements.plist" "$SRC/xtool.yml" "$STAGE/"
[ -f "$SRC/icon.png" ] && cp -a "$SRC/icon.png" "$STAGE/"
[ -f "$SRC/Package.resolved" ] && [ ! -f "$STAGE/Package.resolved" ] && cp -a "$SRC/Package.resolved" "$STAGE/"
cd "$STAGE" && "$XTOOL" dev build
echo "XTOOL_EXIT=$?"
'@ | wsl -e bash -c "tr -d '\r' | bash"
```

On **macOS**, simply run:
```bash
cd examples/<app>/build/ios/<SwiftName>
xtool dev build
```

---

## 4. How to Debug iOS Issues

1. **Swift 6 strict concurrency (`swift-tools-version: 6.0`):**
   - `WKURLSchemeHandler` and `StudioNativeBridge` are `@MainActor`.
   - Never run disk I/O, `PHAsset.fetchAssets`, or image encoding on `@MainActor`; dispatch to `ioQueue` / `Task.detached` and use `nonisolated static` helpers.
   - Wrap non-`Sendable` `WKURLSchemeTask` in `UnsafeSchemeTaskBox` and track active task IDs so `webView(_:stop:)` never crashes WebKit with `didFinish` on a stopped task.
2. **Custom `appstudio://` URL scheme (`StudioSchemeHandler`):**
   - App assets load from `appstudio://app/<path>`.
   - Fast off-main-thread media endpoints: `appstudio://app/__photo_thumb?id=...`, `appstudio://app/__local_thumb?path=...`, `appstudio://app/__local_file?path=...` (all allowed by `Util.safe_url`).
   - Avoid returning large base64 strings through `sendCallback` — it blocks JS/WASM serialization on every UI re-render.
3. **Live iPhone system logs:**
   ```bash
   # Windows WSL2 or macOS (requires libimobiledevice)
   idevicesyslog | grep -iE "FMSP|Studio|WKWebView|Photos|NIOSSH"
   ```
4. **Safari Web Inspector (macOS):**
   - On iPhone: **Settings → Safari → Advanced → Web Inspector = ON**.
   - On macOS Safari: **Develop → `<iPhone>` → `<AppName>`** to inspect DOM, CSS, console errors, and `window.webkit.messageHandlers.studioNative` calls.
5. **Common iOS Failures:**
   - **USB drops mid-install (`Could not connect to lockdownd`):** Unlock iPhone + enable **Settings → Face ID & Passcode → USB Accessories**.
   - **`[Provisioning]` no devices on team:** Run full `xtool dev` (not `xtool dev build --sign --ipa`) once to register the iPhone UDID with the Apple ID team.
   - **`swift-nio-ssh` KEX failure (`ChannelError error 9`):** Apple `swift-nio-ssh` supports Ed25519/ECDSA host keys only (no RSA). Always flush `context.flush()` in `channelReadComplete` on `SSHChildChannel` so SSH `WINDOW_ADJUST` packets are sent.
   - **Local server / tunnel stops when switching apps:** iOS suspends background sockets after ~3s — keep the app open in foreground during Wi-Fi / Tunnel transfers.
