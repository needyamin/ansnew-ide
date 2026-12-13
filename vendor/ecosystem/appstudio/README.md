# Spid3r Studio

One `.mt` codebase. Six platforms. Zero runtime dependencies for built apps.

![version](https://img.shields.io/badge/version-1.5.0-1a7f4b?style=flat-square) ![spid3r](https://img.shields.io/badge/spid3r-%5E1.5.0-6B7280?style=flat-square) ![platforms](https://img.shields.io/badge/platforms-6-6B7280?style=flat-square) ![docs](https://img.shields.io/badge/docs-handbook-1a7f4b?style=flat-square) ![license](https://img.shields.io/badge/license-MIT-6B7280?style=flat-square)

<img width="1204" height="711" alt="Spid3r Studio Control Panel" src="https://github.com/user-attachments/assets/87fa5431-b479-4e41-bdfe-fddb4a5dba0c" />

<img width="1592" height="875" alt="Spid3r Studio build output" src="https://github.com/user-attachments/assets/db2945fe-b93d-4843-8ef1-094af199c2db" />

## About

Spid3r Studio is a cross-platform declarative UI framework, a scope-aware bundler (`FlatKit`), a CLI driver, and an MVC desktop Control Panel, written in Spid3r v1.5.0 and distributed as `.mt` source. One application targets Web/PWA, Windows, macOS, Linux, Android, and iOS.

Built apps carry zero runtime dependencies: desktop targets link a standalone native executable, web targets ship a bundled `spid3r.wasm` worker, and mobile targets generate Gradle/Kotlin or SwiftPM projects. iOS needs no Mac — `xtool` builds, signs, and USB-installs `.ipa` packages from Windows or Linux.

```bash
spid3r run studio.mt new MyApp
spid3r run studio.mt dev MyApp
spid3r run studio.mt build MyApp --target web --release
```

## Requirements

- **Spid3r v1.5.0 on `PATH`** — required. This repository is `.mt` source, not prebuilt binaries. The language itself lives at [needyamin/spid3r](https://github.com/needyamin/spid3r).
- **Windows** — [Microsoft Store](https://apps.microsoft.com/detail/9NPH5XX0F6KF) (`9NPH5XX0F6KF`), or `Spid3r-Setup-<version>.exe` from [releases](https://github.com/needyamin/spid3r/releases).
- **Linux / macOS** — the [install script](https://raw.githubusercontent.com/needyamin/spid3r/main/install.sh) one-liner:

  ```bash
  curl -fsSL https://raw.githubusercontent.com/needyamin/spid3r/main/install.sh | sh
  ```

- **Optional** — the [Spid3r Formatter](https://marketplace.visualstudio.com/items?itemName=ANSNEWTECH.spid3r-formatter) extension (`ANSNEWTECH.spid3r-formatter`) for `.mt` highlighting, LSP, and formatting.

## Installation

```bash
spid3r run studio.mt install   # per-user SDK home + `studio` shim
spid3r run studio.mt doctor    # verify the toolchain
```

On Windows, `AppStudio.bat` launches the Control Panel by double-click.

## Quick Start

1. **Open the Control Panel.**
   ```bash
   spid3r run studio.mt gui
   ```
2. **Scaffold an app.** `--template` accepts `mvc` or `minimal`.
   ```bash
   spid3r run studio.mt new MyApp
   ```
3. **Preview, then analyse.**
   ```bash
   spid3r run studio.mt dev examples/demo --target web
   spid3r run studio.mt check examples/demo --arch
   ```

## Platform Support

| Capability | Web/PWA | Android | iOS | Desktop |
| :--- | :--- | :--- | :--- | :--- |
| UI, theming, i18n/RTL, keyed DOM morph | Yes | Yes | Yes | Yes |
| Offline launch | Service Worker | Bundled | Bundled | Standalone binary |
| Persistent storage | IndexedDB + `localStorage` | WebView storage | Application Support store | Atomic JSON |
| Encrypted secrets | WebCrypto AES-GCM | AndroidKeyStore | iOS Keychain | Host storage |
| Release packaging + CycloneDX SBOM | CSP + SRI + `sbom.json` | Gradle R8 + signing + `sbom.json` | SwiftPM + `xtool` + `sbom.json` | Self-contained + MSIX/DMG + `sbom.json` |

Every build runs a secret scanner (`BuildWeb.scan_secrets`) and `spid3r check --deny-warnings`. Never embed server secrets in client bundles.

## Project Structure

1. **SDK source** — this repo. `frameworks/` (UI framework, host templates), `core/` (CLI, MVC Control Panel, bundler, diagnostics), `packages/` (checksum-pinned toolchain catalog), `docs/`, `examples/`.
2. **SDK home** — per-user, created by `studio install`. `%LOCALAPPDATA%\AppStudio` on Windows, `~/.appstudio` on Linux/macOS: `bin/studio`, installed `sdk/`, downloaded `toolchains/`, `cache/`, `logs/`.
3. **User app** — anywhere on disk, created by `studio new`: `studio.json` manifest, `app.mt` composition root, `main.mt` native entry, `config/ models/ repositories/ services/ controllers/ views/ components/ tests/`, `vendor/studio/`, `build/`.

![3-layer architecture and 6-platform compilation pipeline](docs/diagrams/architecture-overview.svg)

![MVC Control Panel architecture and self-healing engine](docs/diagrams/mvc-control-panel.svg)

## Documentation

| Document | Purpose |
| :--- | :--- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | System design, runtime execution models, bundler, security gates |
| [docs/guides/getting-started.md](docs/guides/getting-started.md) | Onboarding for desktop, web, Android, and iOS |
| [docs/guides/development-workflow.md](docs/guides/development-workflow.md) | Daily loop, hot-reload, debugging, release checklist |
| [docs/tutorials/matrix-language-tutorial.md](docs/tutorials/matrix-language-tutorial.md) | Authoring `.mt` apps with `enum`/`match`, state, stdlib |
| [docs/references/configuration-reference.md](docs/references/configuration-reference.md) | `studio.json` schema, CLI flags, environment variables |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Conventions, extension recipes, verification gates |
| [docs/documentation.html](docs/documentation.html) | Standalone HTML handbook |
| [LICENSE.md](LICENSE.md) | MIT license and third-party notices |

## Commands

```bash
spid3r run studio.mt gui                                  # Desktop MVC Control Panel
spid3r run studio.mt new MyApp --template mvc|minimal      # Scaffold a project
spid3r run studio.mt run examples/demo                     # Native desktop preview
spid3r run studio.mt dev examples/demo --target web         # Hot-reload LAN server
spid3r run studio.mt check examples/demo --arch             # Compile + ARCH-01..06 lint
spid3r run studio.mt build examples/demo --target web|desktop|android [--release]
spid3r run studio.mt ios run examples/demo                  # Build, sign, USB-install .ipa
spid3r run studio.mt test                                   # fmt gate + 6 suites
spid3r run studio.mt clean
spid3r run studio.mt upgrade
spid3r run studio.mt install                                # SDK home + `studio` shim
spid3r run studio.mt uninstall
spid3r run studio.mt toolchain
spid3r run studio.mt doctor
```

## Testing

```bash
spid3r run studio.mt test                 # fmt --check + --deny-warnings + 6 suites
node --test core/tests/client_js.test.mjs # ClientJS, wasm host, spid3r.wasm
```

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first — it lists the coding conventions and the verification gates a branch must pass.

## Security

Report vulnerabilities privately through the process described in [CONTRIBUTING.md](CONTRIBUTING.md). Never commit secrets, signing keys, or Apple ID credentials to this repository.

## License

Released under the MIT License. See [LICENSE.md](LICENSE.md).
