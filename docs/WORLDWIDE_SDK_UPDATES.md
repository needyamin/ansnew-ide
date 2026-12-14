# Worldwide Offline-First Ecosystem SDK Distribution Guide

Spid3r IDE (`needyamin/ansnew-ide`) ships **AppStudio** (`needyamin/spid3r-studio`) and **Spid3rWeb** (`needyamin/spid3r_web`) with an industry-standard **Offline-First + OTA CDN Update** architecture designed for global users.

## How Users Worldwide Receive Updates (Zero Git Required)

1. **Offline-First Bundled Snapshot**:
   - Every IDE build bundles tested copies under `vendor/ecosystem/appstudio` and `vendor/ecosystem/spid3r_web`, pinned in `vendor/ecosystem/manifest.json`.
   - New users anywhere in the world can scaffold and build Mobile, Native, and Web projects completely offline on first launch.

2. **3-Tier SDK Resolution (`server/sdk-manager.js`)**:
   - **Tier 1 (`env`)**: Developer overrides via `APPSTUDIO_SDK_PATH` or `SPID3RWEB_SDK_PATH`.
   - **Tier 2 (`ota`)**: User-local downloaded SDKs stored inside the IDE's self-contained data directory by default:
     - Default (all OSes): `<IDE_ROOT>/.spid3r-data/sdk/` (singular `sdk/`, relocatable via Storage Hub or `SPID3R_SDK_HOME`)
     - Legacy fallback locations migrated/recognized by Storage Hub on upgrade:
       - Windows: `%LOCALAPPDATA%\Spid3rIDE\sdk\`
       - macOS: `~/Library/Application Support/Spid3rIDE/sdk/`
       - Linux: `~/.local/share/spid3r-ide/sdk/`
   - **Tier 3 (`bundled`)**: Built-in `vendor/ecosystem/` snapshot fallback.

3. **SHA-256 Verified OTA Downloads + Atomic Rollback**:
   - Clicking **Check Updates** in the Ecosystem sidebar fetches `ecosystem-index.json` (8 s timeout; falls back gracefully offline).
   - Downloading an update verifies HTTPS, checks `minIdeVersion`, verifies the **SHA-256 digest**, extracts without symlinks or path traversal, validates entry markers (`studio.mt` / `server.mt`), and swaps `state.json` atomically.
   - Any OTA update can be reverted in one click with **Rollback**.

4. **Safe Existing Project Upgrades**:
   - Global SDK updates never overwrite existing user project files.
   - Users opt in per project via **Upgrade Project SDK**, which backs up `vendor/studio` or `framework/` to `.sdk-backup/` before updating runtime files and preserving `app/`, `views/`, `routes/`, `.env`, and `storage/`.

## How Maintainers Publish a New AppStudio or Spid3rWeb Release

### Automatic CI/CD Setup (Recommended)
1. Copy [`docs/ci-templates/appstudio-release.yml`](ci-templates/appstudio-release.yml) into `needyamin/spid3r-studio/.github/workflows/release-sdk.yml`.
2. Copy [`docs/ci-templates/spid3r-web-release.yml`](ci-templates/spid3r-web-release.yml) into `needyamin/spid3r_web/.github/workflows/release-sdk.yml`.
3. Add a GitHub Personal Access Token secret named `IDE_DISPATCH_TOKEN` (with `repo` scope on `needyamin/ansnew-ide`) to both upstream repos.
4. Tag and push a release (e.g. `git tag v1.6.0 && git push origin v1.6.0`).
5. `.github/workflows/sync-ecosystem-sdks.yml` in `spid3r-ide` automatically updates `ecosystem-index.json` + bundled snapshots, runs `typecheck`, `build`, and `test:sdk`, and opens a PR. Once merged to `main`, all worldwide IDEs see the update automatically.

### Local Manual Sync (Developer Machine)
```bash
# Sync from local sibling repos under "../Spid3r Ecosystem/"
npm run ecosystem:sync -- --source=local --appstudio-version=1.6.0 --web-version=2.1.0

# Or sync latest releases/HEAD directly from GitHub
npm run ecosystem:sync -- --source=github
```
