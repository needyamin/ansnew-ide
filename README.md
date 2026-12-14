<p align="center">
  <img src="public/company_logo.png" width="110" alt="Spid3r IDE Logo">
</p>

<h1 align="center">ANSNEW IDE</h1>

<p align="center">
  An all-in-one VS Code-grade IDE for the <strong>Spid3r Programming Language</strong>, <strong>AppStudio</strong>, and <strong>Spid3rWeb</strong>.
</p>

<p align="center">
  <a href="https://github.com/needyamin/spid3r"><img src="https://img.shields.io/badge/Spid3r-v1.7.1-0078D4?style=flat-square" alt="Spid3r Language"></a>
  <a href="https://github.com/needyamin/spid3r-studio"><img src="https://img.shields.io/badge/AppStudio-v1.5.0-2EA043?style=flat-square" alt="AppStudio"></a>
  <a href="https://github.com/needyamin/spid3r_web"><img src="https://img.shields.io/badge/Spid3rWeb-v2.0.0-8957E5?style=flat-square" alt="Spid3rWeb"></a>
  <a href="https://github.com/needyamin/spid3r_web"><img src="https://img.shields.io/badge/ANSNEW_IDE-v0.1.0-8957E5?style=flat-square" alt="ANSNEW IDE"></a>
</p>

---

## About Spid3r IDE

**Spid3r IDE** brings the complete Spid3r development ecosystem into a familiar Visual Studio Code Dark Modern & Light Modern workbench powered by Monaco Editor, the native `spid3r` compiler/LSP/DAP toolchain, AppStudio, Spid3rWeb, and a built-in local & custom-endpoint AI coding assistant.

- **5-Mode Ecosystem Wizard** — Start a **Mobile App (Android & iOS)**, **Native Desktop App**, **Website (Spid3rWeb v2.0)**, **Full Ecosystem (App + Web)**, or **Blank Workspace** from launch.
- **Full VS Code Workbench** — Monaco editor, command palette, file explorer, outline, live web/mobile preview frames, integrated terminal, bytecode inspector, opcode profiler, and multi-engine runner (`VM`, `Tree`, `Native`, `WASM`).
- **Offline-First + Worldwide OTA Updates** — Ships verified bundled snapshots of **AppStudio** and **Spid3rWeb** alongside an in-IDE **SDK Manager** (`Stable` / `Beta`, SHA-256 verification, 1-click rollback, archive upload, and folder/URL linking).
- **Self-Contained Portable Storage** — Models, SDKs, and toolchain binaries install cleanly inside `.spid3r-data/` by default and can be relocated or purged from inside the IDE with zero leftovers.
- **Zero-Friction Toolchain Bootstrapper** — Automatically detects missing `spid3r` installations and lets users 1-click install, upload an archive, link a local binary, or re-scan `PATH`.
- **Smart AI Assistant** — Inline FIM completions, surgical exact-place code patches & revert, local GGUF inference (`llama.cpp`), and custom OpenAI-compatible API support.

---

## Quick Start

### Requirements

- **Node.js 18+**
- **Spid3r Language Toolchain** (optional before first launch — install or link directly inside the IDE)

### Installation & Running

```bash
npm install
npm run dev
```

For production builds:

```bash
npm run build
npm start
```

Open `http://127.0.0.1:5178` (or run `start.bat` on Windows).

---

## Verification Scripts

```bash
npm run typecheck
npm run test:sdk
npm run test:storage
npm run test:toolchain
npm run test:patch
npm run test:language
npm run test:security
npm run test:providers
```

---

## Ecosystem & Documentation

- **Spid3r Language:** <https://github.com/needyamin/spid3r>
- **AppStudio SDK:** <https://github.com/needyamin/spid3r-studio>
- **Spid3rWeb Framework:** <https://github.com/needyamin/spid3r_web>
- **Worldwide SDK Distribution & CI Guide:** [docs/WORLDWIDE_SDK_UPDATES.md](docs/WORLDWIDE_SDK_UPDATES.md)
