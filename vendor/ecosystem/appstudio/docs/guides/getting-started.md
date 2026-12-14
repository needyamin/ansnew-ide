# Spid3r Studio — Getting Started Guide

Welcome to **Spid3r Studio (v1.5.0)**, the cross-platform application development environment for building **iOS**, **Android**, **Windows**, **macOS**, **Linux**, and **Web/PWA** applications from a single `.mt` codebase.

---

## 1. Prerequisites

1. **Install Spid3r v1.5.0+** (`spid3r` and `sp` on `PATH`):
   - **Windows:** Install from the [Microsoft Store](https://apps.microsoft.com/detail/9NPH5XX0F6KF) (`9NPH5XX0F6KF`) or run `Spid3r-Setup-<version>.exe` from [Spid3r Releases](https://github.com/needyamin/spid3r/releases).
   - **Linux / macOS:**
     ```sh
     curl -fsSL https://raw.githubusercontent.com/needyamin/spid3r/main/install.sh | sh
     ```
2. **Optional target toolchains:**
   - **Web / PWA & Desktop:** Zero extra tools required (`spid3r` includes the desktop WebView host, AOT compiler, and WASM runtime).
   - **Android:** JDK 17+, Gradle 8.5+, Android SDK (`ANDROID_HOME`), and `adb`.
   - **iOS (without a Mac):** `xtool 1.24.0`, Swift 6.x (via WSL2 on Windows or native Linux), Darwin Swift SDK (`Xcode.xip`), and `usbmuxd`/`ideviceinstaller`.
3. **Verify setup** from the repository root:
   ```powershell
   spid3r run studio.mt doctor
   ```

---

## 2. 3-Layer Directory Architecture

Spid3r Studio separates the SDK source, the installed toolchains, and your apps:

**Layer 1 — SDK source (this repo):**

1. **`frameworks/`** — Core UI framework (`frameworks/studio/`), 6-OS target SDK templates (`frameworks/targets/`), starter templates (`frameworks/templates/`), and `registry.json`.
2. **`core/`** — CLI commands (`core/cli/`, incl. `install` & `toolchain`), FlatKit bundler (`core/tools/`), MVC Control Panel (`core/gui/`), diagnostics, recovery, and automated test suites (`core/tests/`).
3. **`packages/`** — Checksum-pinned toolchain catalog (`catalog.json`) driving on-demand installs.
4. **`docs/`** — Developer Handbook (`documentation.html`), guides (`guides/`), tutorials (`tutorials/`), configuration reference (`references/`), logs (`logs/`), and QA reports (`reports/`).
5. **`examples/`** — `examples/demo/` showcase app (your apps are created anywhere on disk).

**Layer 2 — SDK home (per-user):** `%LOCALAPPDATA%\AppStudio` (Windows) or `~/.appstudio` (Linux/macOS) holds the installed SDK (`sdk/`, via `studio install`), the `studio` launcher shim (`bin/`), managed toolchains (`toolchains/` — `xtool 1.24.0`, `spid3r.wasm` runtime cache, `Xcode.xip` installers), plus `cache/` and `logs/`. Toolchains never live inside the repo.

**Layer 3 — Your apps (any folder):** every app is self-contained (`studio.json`, `vendor/studio/` runtime copy, `build/` outputs), so projects can live in any folder and be opened from the Control Panel via **Open Project**.

---

## 3. Launching the MVC Control Panel GUI

- **Windows Double-Click:** Open `AppStudio.bat`.
- **Command Line:**
  ```powershell
  spid3r run studio.mt gui
  ```

Inside the **SPID3R App Studio** Control Panel (write code in VS Code or any external editor — apps live in any folder):
- **Projects:** Switch, create (in any folder), or **Open Project** from disk for UI Apps and CLI programs, click **Open in VS Code** or **Open Folder**, and trigger essential actions (**Desktop Run / Hot Reload**, **Web / Phone Preview**, **Run Tests / Check Code**, or jump to **Build**).
- **Build:** Switch **Debug** vs **Release** and package for **Desktop**, **Web & PWA**, **Android**, and **iOS**.
- **Setup:** Check toolchains, install missing mobile SDKs in 1 click, open the SDK home `toolchains/` folder, or run AppStudio self-tests.

---

## 4. Your First App via CLI

```powershell
# 0. Optional: install the SDK + `studio` command to the per-user home (Flutter-style)
spid3r run studio.mt install

# 1. Create a new MVC project in the current folder (use --template minimal for single-file)
studio new HelloStudio                       # or: spid3r run studio.mt new HelloStudio

# 1b. Run MVC architecture & static checks + unit tests
studio check HelloStudio --arch
spid3r run HelloStudio/tests/unit_test.mt

# 2. Preview on your desktop with hot reload
studio dev HelloStudio

# 3. Preview on your phone over Wi-Fi (Web/PWA WASM server)
studio dev HelloStudio --target web --host 0.0.0.0 --port 8080

# 4. Build for production
studio build HelloStudio --target web --release
studio build HelloStudio --target desktop --release
studio build HelloStudio --target android
studio build HelloStudio --target ios
```

---

## 5. Next Steps

- Learn the language & framework patterns in the [Spid3r v1.5.0 `.mt` Tutorial](../tutorials/matrix-language-tutorial.md).
- Master the daily dev loop & release workflow in the [Development Workflow Guide](development-workflow.md).
- Check all manifest keys and CLI options in the [Configuration Reference](../references/configuration-reference.md).
