# AppStudio Android Target — AI Agent Guide (Run, Test & Debug)

> Location: `frameworks/targets/android/`
> Key templates: `MainActivity.kt.tmpl`, `app.build.gradle.kts.tmpl`, `AndroidManifest.xml.tmpl`, `file_paths.xml.tmpl`, `network_security_config.xml.tmpl`, `gradlew.bat.tmpl`, `gradlew.tmpl`.
> Generator: `core/cli/BuildAndroid.mt`.

---

## 1. Prerequisites

- **JDK 17+** (`java -version`) — required for Gradle & Kotlin (`jvmTarget = "17"`).
- **Android SDK** (`ANDROID_HOME` / `ANDROID_SDK_ROOT`) + `adb` (Android Platform-Tools).
- **Gradle is NOT required:** Both `gradlew.bat` (Windows) and `gradlew` (macOS/Linux) self-bootstrap Gradle 8.5 automatically.
- Check host readiness:
  ```powershell
  spid3r run studio.mt doctor
  ```

---

## 2. How to Build & Run on Android

### Step 1 — Generate the Android Project
```powershell
# Debug project
spid3r run studio.mt build examples/<app> --target android

# Release project (minified + ProGuard)
spid3r run studio.mt build examples/<app> --target android --release
# Output: examples/<app>/build/android/AndroidApp/
```

### Step 2 — Compile Debug APK & Install via `adb`
**Windows (PowerShell):**
```powershell
Set-Location examples\<app>\build\android\AndroidApp
.\gradlew.bat assembleDebug
adb devices
adb install -r app\build\outputs\apk\debug\app-debug.apk
adb shell monkey -p sh.appstudio.<app> -c android.intent.category.LAUNCHER 1
```

**macOS / Linux:**
```bash
cd examples/<app>/build/android/AndroidApp
chmod +x gradlew
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

### Release Signing (Environment Variables)
Set before running `gradlew assembleRelease`:
- `STUDIO_ANDROID_KEYSTORE` (path to `.jks`/`.keystore`)
- `STUDIO_ANDROID_KEYSTORE_PASSWORD`
- `STUDIO_ANDROID_KEY_ALIAS`
- `STUDIO_ANDROID_KEY_PASSWORD`
- Optional: `STUDIO_VERSION_CODE`

---

## 3. How to Test Android

### Generated Unit Tests (`MainActivityTest.kt`)
```powershell
Set-Location examples\<app>\build\android\AndroidApp
.\gradlew.bat testDebugUnitTest
```

### Verify Template Rendering Without Android SDK Installed
If the host machine has no JDK/Android SDK, you can still verify generation and template output:
```powershell
spid3r run studio.mt build examples/<app> --target android
# Inspect generated Kotlin & Gradle files for unreplaced {{...}} placeholders:
Select-String -Path "examples/<app>/build/android/AndroidApp/app/src/main/java/*/*/MainActivity.kt" -Pattern "\{\{"
```
*(Always report honestly if `./gradlew assembleDebug` was not executed due to missing JDK/SDK.)*

---

## 4. How to Debug Android Issues

1. **WebView DevTools (Chrome on Windows or macOS):**
   - Enable **Developer Options → USB Debugging** on the Android device/emulator.
   - Connect via USB and open `chrome://inspect/#devices` in Chrome/Edge.
   - Click **inspect** on the `WebView in sh.appstudio.<app>` target for live DOM, Console, Network, and JS bridge (`window.StudioAndroid`) debugging.
2. **Native Kotlin & WebView Logs (`adb logcat`):**
   ```powershell
   adb logcat -c
   adb logcat *:W AndroidRuntime:E chromium:I System.err:W
   ```
3. **Native Bridge Architecture (`MainActivity.kt.tmpl`):**
   - Exposed to JS as `window.StudioAndroid` (`@JavascriptInterface`).
   - Async actions go through `StudioAndroid.invokeNative(reqId, action, payloadJson)` on a background `executor` thread pool and reply via `window.__studioNativeCallback(reqId, result)` on `webView.post { ... }`.
   - Local files live under `getExternalFilesDir(null)/FMSP` (fallback `filesDir/FMSP`) and are opened externally via `FileProvider` (`${packageName}.fileprovider`, configured in `file_paths.xml.tmpl`).
4. **Common Android Pitfalls:**
   - **Cleartext `http://` blocked:** Set `"android": { "cleartext": true }` in `studio.json` (updates `network_security_config.xml`).
   - **`gradlew.bat` fails on Windows with `... was unexpected at this time`:** `gradlew.bat` MUST have CRLF line endings (`BuildAndroid.mt` normalizes this; never overwrite with LF).
   - **WebView asset loading:** App bundle is served via `WebViewAssetLoader` at `https://appassets.androidplatform.net/assets/index.html` (`allowFileAccess = false` by design).
   - **Public Tunnel (`StudioAndroidPinggyTunnel`):** Uses `com.github.mwiede:jsch:2.28.9` (`free.pinggy.io:443`) to expose `StudioAndroidLanServer` with `Transfer-Encoding: chunked` and `/api/upload_chunk` support.
