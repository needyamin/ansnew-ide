<p align="center">
  <img src="public/company_logo.png" width="110" alt="Spid3r IDE Logo">
</p>

<h1 align="center">ANSNEW IDE</h1>

<p align="center">
  An all-in-one VS Code-grade IDE for the <strong>Spid3r Programming Language</strong>, <strong>AppStudio</strong>, and <strong>Spid3rWeb</strong>.
</p>

<p align="center">
  <a href="https://github.com/needyamin/spid3r"><img src="https://img.shields.io/badge/Spid3r-v1.7.5-0078D4?style=flat-square" alt="Spid3r Language"></a>
  <a href="https://github.com/needyamin/spid3r-studio"><img src="https://img.shields.io/badge/AppStudio-v1.5.0-2EA043?style=flat-square" alt="AppStudio"></a>
  <a href="https://github.com/needyamin/spid3r_web"><img src="https://img.shields.io/badge/Spid3rWeb-v2.0.0-8957E5?style=flat-square" alt="Spid3rWeb"></a>
  <a href="https://github.com/needyamin/spid3r_web"><img src="https://img.shields.io/badge/ANSNEW_IDE-v0.2.0-8957E5?style=flat-square" alt="ANSNEW IDE"></a>
</p>

---

## About ANSNEW IDE

**ANSNEW IDE (Spid3r IDE)** brings the complete Spid3r development ecosystem into a familiar Visual Studio Code Dark Modern & Light Modern workbench powered by Monaco Editor, the native `spid3r` compiler/LSP/DAP toolchain, AppStudio, Spid3rWeb, and a built-in local & custom-endpoint AI coding assistant.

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
- **Local AI models (optional):** see [AI Model System Requirements](#ai-model-system-requirements) — minimum **6 GB RAM / 4 logical CPU cores**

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

## AI Model System Requirements

ANSNEW IDE ships three built-in local GGUF models (manifest: [`models/manifests/models.json`](models/manifests/models.json)). Local inference runs on the bundled **CPU-only** `llama-server` (llama.cpp `b12977`, `gpuLayers: 0` — no CUDA/Vulkan/Metal backend), so requirements are driven by **system RAM and logical CPU cores**, not VRAM.

### Requirements by model

| Model | Quant | Download size | Context | Tasks | Minimum RAM | Minimum CPU threads | Free-RAM gate before load | Resident memory |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Qwen2.5-Coder-1.5B-Instruct**<br>`qwen2.5-coder-1.5b-q4km` | Q4_K_M | 1.12 GB (1.04 GiB) | 32,768 | FIM completion (default), code, chat | 6 GB | 4 | 1.40 GB (weights × 1.25) | ~2.59 GB at 32K context; ~1.84 GB at 8K (measured) |
| **Ternary-Bonsai-2-9B**<br>`ternary-bonsai-2-9b-q2_0` | Q2_0 | 2.56 GB (2.38 GiB) | 8,192 | Chat, code (architect / reviewer) | 12 GB | 6 | 3.20 GB (weights × 1.25) | Not measured yet; plan for ≥ 3.20 GB |
| **Qwen2.5-Coder-7B-Instruct**<br>`qwen2.5-coder-7b-q4km` | Q4_K_M | 4.68 GB (4.36 GiB) | 16,384 | Chat, code (coder / repair) | 16 GB | 8 | 5.85 GB (weights × 1.25) | ~5.6 GB at 16K context (estimated) |

### Model notes

- **Qwen2.5-Coder-1.5B-Instruct (Q4_K_M)** — first entry in the manifest, so it is the default on a fresh install and the only model used for inline FIM ghost text (latency-bound). Measured on the reference CPU: 1.3 s load, 47.8 tok/s at 8 threads (512-token prompt), 2,585 MB engine RSS at 32K context (1,842 MB at 8K). Fits the **Light** profile.
- **Ternary-Bonsai-2-9B (Q2_0)** — Q2_0 is the only quantization in its repository that the bundled upstream llama.cpp build can load; thinking mode is disabled via `chat_template_kwargs`. Serves as the Chief Architect / Diagnostician / Adversarial Reviewer in the dual-model orchestrator. Fits the **Balanced** profile.
- **Qwen2.5-Coder-7B-Instruct (Q4_K_M)** — never selected implicitly and excluded from FIM completion because it is ~3.8× slower per token than the 1.5B. Measured CPU-only (16 threads, 2K context): 118.6 tok/s prompt, 12.7 tok/s generation. Fits the **Performance** profile.

### Automatic hardware profiles

The IDE chooses a default local model from total RAM and logical CPU cores (`server/ai/hardware.js`):

| Profile | Hardware | Default chat model |
| --- | --- | --- |
| **Unsupported** | < 6 GB RAM or < 4 logical cores | Local AI disabled by default — use a custom OpenAI-compatible endpoint instead |
| **Light** | 6–<12 GB RAM or 4–<6 logical cores | Qwen2.5-Coder-1.5B |
| **Balanced** | 12–<16 GB RAM or 6–<8 logical cores | Ternary-Bonsai-2-9B |
| **Performance** | ≥ 16 GB RAM and ≥ 8 logical cores | Qwen2.5-Coder-7B |

### Shared local-AI runtime rules

- **Free-memory gate:** a model is loaded only when free RAM exceeds its file size × 1.25 (25% KV/working-set margin). If the gate fails, the IDE reports the required vs. available numbers instead of failing obscurely.
- **CPU threads:** `llama-server` uses `min(16, max(4, logical cores − 4))` threads, leaving headroom for the editor, bridge server, and language server.
- **Dual-model orchestration:** Bonsai 9B + Qwen 7B run **dual-hot** (both resident) only on hosts with ≥ 15.5 GB total RAM and > ~9.05 GB free RAM (3.20 + 5.85 GB load gates); otherwise they run **phase-multiplexed** (one loaded at a time), with context capped to 8,192 tokens on hosts under 11.5 GB RAM.
- **Disk space:** weights are downloaded and SHA-256-verified into `.spid3r-data/models/` (or legacy `%LOCALAPPDATA%\Spid3rIDE\models\` if weights already exist there; override with `SPID3R_AI_MODELS`). All three models together need **~8.4 GB** of free disk space (1.12 + 2.56 + 4.68 GB).
- **No GPU required:** the bundled runtime is CPU-only; this build has no VRAM requirement and no GPU acceleration.
- **Remote/custom endpoints:** OpenAI-compatible providers run off-machine and need no extra local RAM or CPU beyond the IDE itself.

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
