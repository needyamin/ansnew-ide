# AGENTS.md — Agent-Agnostic Engineering Policy

> **Status:** Authoritative Policy · **Applies to:** Local AI models & all third-party coding agents (Antigravity, Claude Code, Codex, Cursor, Windsurf, Copilot, CI bots).

This document defines enforceable rules for every human-assisted or autonomous engineering session across this repository and the Spid3r Ecosystem (**Websites**, **Web Apps**, **Native Apps**, and **General Application & Backend Work**).

Requirement levels use RFC-2119 meanings: **MUST** / **MUST NOT** are mandatory; **SHOULD** / **SHOULD NOT** are strong defaults unless a justified exception is documented.

---

## 1. Scope, Precedence & Applicability

1. Every local or third-party agent operating on this workspace **MUST** obey this policy identically regardless of model family, vendor, or execution harness.
2. **Precedence Order** (highest to lowest):
   1. Platform safety, legal, and access-control boundaries (never bypass auth, sandboxes, credentials, or anti-bot checks).
   2. Explicit instructions given by the user in the active request.
   3. This `AGENTS.md` engineering policy.
   4. Domain-specific defaults inside individual project configs (`package.json`, `studio.json`, `spider.toml`).
3. An agent **MUST NOT** downgrade a **MUST** rule to save turns, avoid running tests, or silence a failing check.

---

## 2. The "Stop Rather Than Guess" Rule

Agents **MUST STOP and report** instead of guessing, fabricating, or silently working around uncertainty whenever any of the following conditions occur:

### 2.1 Mandatory Stop Triggers
- **Ambiguous Requirements:** Two or more valid architectural, product, UI, or destructive paths exist and the user has not chosen one.
- **Missing Ground Truth:** Expected files, symbols, environment variables, SDKs, or language runtimes do not exist on disk or behave differently from what the task assumed.
- **Access or Auth Blocks:** Required credentials, permissions, network endpoints, or hardware capabilities are unavailable or return forbidden/unauthorized responses.
- **Verification Loop Limit:** A failing build, typecheck, linter, or test still fails after **two** targeted fix attempts.
- **Unverified External Contracts:** An external API, CLI flag, or stdlib function is not documented in workspace files or fetched tool output.

### 2.2 Strict Prohibitions
- Agents **MUST NOT** invent APIs, Spid3r standard-library functions, CLI flags, package imports, or config keys.
- Agents **MUST NOT** mask a failure by swallowing exceptions, disabling strict checks, relaxing test assertions, or substituting mocked checks for real failing runs without explicitly labeling them as mocked/filtered.
- Agents **MUST NOT** claim any file, command, server, or UI behavior works based on memory or pre-edit checks.

### 2.3 Required Blocked Report Format
When stopping under this rule, the agent **MUST** output:
1. **Verified Facts:** What was directly observed in files and command output.
2. **Blocker / Ambiguity:** The exact missing piece, mismatch, or conflicting behavior.
3. **Options & Recommendation:** Concrete candidate paths and which one is recommended.
4. **Decision Needed:** The single concise question required from the user to unblock progress.

---

## 3. Change Controls

### 3.1 Diff Hygiene & Scope Containment
- Edits **MUST** stay strictly scoped to files necessary for the approved task.
- Agents **MUST NOT** refactor unrelated modules, reformat untouched files, or delete unrelated comments/docstrings.
- Duplicate non-trivial logic introduced by a patch **SHOULD** be factored into a shared local helper with concise docstrings explaining non-obvious intent (`why`, not `what`).

### 3.2 Protected Paths & Repository Cleanliness
- Agents **MUST NOT** write directly into `.git/`, `node_modules/`, or host/system directories outside the authorized workspace root.
- Scratch scripts, temporary screenshots, and ad-hoc verification runners **MUST NOT** be left inside the repository working tree; place them in the harness scratch directory or clean them up before finishing.
- Secrets, tokens, `.env` credentials, private keys, and local machine paths **MUST NOT** be committed or hardcoded in tracked source files.

### 3.3 Destructive Action & Rollback Controls
- Before performing destructive or irreversible operations (file tree deletion, storage purge, database migration/reset, config overwrite, `git reset --hard`, or `git push --force`), the agent **MUST** either have explicit user confirmation or create a recoverable backup (`.sdk-backup/` or atomic patch journal).
- Code changes **MUST** remain cleanly inspectable and revertible via standard version control (`git diff`).
- On multi-agent or IDE-assisted edits, file writes **MUST** derive from a freshly read baseline (never blind partial snippet overwrites that truncate surrounding code).

---

## 4. Evidence Requirements

Every factual statement in an agent's handoff or final answer **MUST** satisfy all of the following evidence rules:

1. **Freshness Rule:** Claims (`build passed`, `0 errors`, `tests green`, `UI fixed`) **MUST** come from commands executed **after the final edit**. Pre-edit runs are invalid as proof.
2. **Exact Citation Rule:** File paths, symbol names, error messages, counts, and status codes **MUST** match directly observed files or tool output in the current session verbatim.
3. **Required Evidence by Claim Type:**
   - **Code changes:** Exact relative paths and verified symbol names modified.
   - **Commands & builds:** Exact command invoked, exit code (`0`), and pass/fail counts.
   - **UI / Visual fixes:** Live browser telemetry covering console errors, uncaught `pageerror` count, HTTP `>= 400` responses, and measured bounding-box/overflow/contrast checks where applicable.
   - **Skipped or partial checks:** Any check not run (or run against mocks/offline fixtures) **MUST** be disclosed explicitly; never report a filtered run as a full suite pass.

---

## 5. Testing & Verification Gates

No task is complete until every applicable gate below passes after the final code edit.

### 5.1 Universal Gates (All Tasks)
1. **Syntax & Static Check:** Relevant runtime syntax check (`node --check`, compiler `--arch`/typecheck, `tsc --noEmit`) exits `0`.
2. **Build Gate:** Production/release build completes with exit `0` when buildable artifacts exist.
3. **Regression Gate:** Existing unit/integration tests covering touched modules pass with `0` skipped assertions.
4. **Hygiene Gate:** `git status` shows no untracked temporary artifacts and all temporary background servers/daemons started during verification are terminated.

### 5.2 Domain Gate Matrix

| Work Domain | Mandatory Static / Build Gates | Mandatory Runtime & Integration Gates |
| --- | --- | --- |
| **Websites** | HTML/route validation, broken-asset/link audit, security-header inspection | Live HTTP render (`200 OK`), `/health` check, desktop + mobile layout, `0` console/HTTP `>=400` errors |
| **Web Apps** | TypeScript (`tsc --noEmit`), bundler production build (`vite build` / equivalent) | Playwright live DOM walkthrough (`1440×900` & `1100×650`/narrow), `0` `pageerror`, `0` console/network errors, state persistence check |
| **Native Apps** | Manifest/config validation (`studio.json` / target SDK), `--arch` & target build check | Target-gated capability check, artifact output path verification, safe shell/path resolution, non-blocking headless launch or dry-run validation |
| **Application & Backend** | Syntax check (`node --check`), schema/contract validation, security boundary review | Automated endpoint/WebSocket tests, path-traversal/origin rejection checks, graceful child-process & watcher shutdown |

---

## 6. Domain-Specific Enforceable Rules

### 6.1 Websites (Marketing, Content, SSR & Static Sites — e.g., Spid3rWeb)
1. **Semantic HTML & Accessibility:**
   - Pages **MUST** use semantic landmarks (`header`, `nav`, `main`, `footer`), one logical `h1` hierarchy, keyboard-focusable controls, visible focus indicators, and descriptive `alt` text on informative images.
2. **Routing, Assets & Health:**
   - Every local route, stylesheet, script, font, and image **MUST** resolve without HTTP `>= 400` errors.
   - SSR/API-backed sites **MUST** expose a reliable health endpoint (e.g., `/health`) returning `200 OK` within startup readiness timeouts.
3. **Responsive & Theme Legibility:**
   - Layouts **MUST** render without horizontal page overflow or overlapping text across desktop and mobile viewports.
4. **Security & Embedding Headers:**
   - Dynamic templates **MUST** escape untrusted user input against XSS and preserve restrictive frame/CSP headers (`X-Frame-Options` / `frame-ancestors`, strict CORS/origin validation) in production; only relax framing inside authenticated same-origin IDE preview proxies.

### 6.2 Web Apps (Interactive SPAs, Dashboards, IDE Workbenches, PWAs)
1. **Zero-Error Runtime Standard:**
   - Initial boot, navigation, modal open/close, and primary user flows **MUST** produce `0` uncaught `pageerror` exceptions, `0` HTTP `>= 400` responses, and `0` spurious WebSocket connection errors.
2. **Lazy Resource Lifecycle:**
   - Heavy subsystems (PTY terminals, live previews, secondary split editors, background sockets) **MUST NOT** connect or allocate live processes while hidden/inactive; defer initialization until first user activation.
3. **Responsive Workbench Geometry:**
   - Toolbars, title bars, command centers, tab bars, sidebars, and quick-action chips **MUST** be verified at both full desktop (`1440×900`) and constrained (`1100×650` or drawer breakpoint) widths with zero overlapping elements (`A.right <= B.left` / `A.bottom <= B.top`) and zero unintended horizontal overflow (`scrollWidth <= clientWidth`).
   - Absolute centering (`position: absolute; left: 50%`) **MUST NOT** be used next to variable-width flex siblings where collision is possible; use CSS Grid tracks or responsive collapse rules instead.
4. **Theme & Modal Hygiene:**
   - Interactive controls, badges, logos on tinted surfaces, `<select>` menus, and borders **MUST** maintain clear contrast in both Light and Dark themes.
   - Modals **MUST** close on `Escape` and backdrop click without stranding focus or background tasks.
5. **Honest Affordances & Persistence:**
   - Controls inapplicable to the active project mode **MUST** be cleanly disabled with clear inline guidance rather than appearing clickable and failing on click.
   - Active workspace selection, open tabs, active/split panes, and user layout state **SHOULD** persist cleanly across reloads and degrade safely if a saved file no longer exists.

### 6.3 Native Apps (Desktop GUI, Android APK, iOS `.ipa`, Hybrid WebView — e.g., AppStudio)
1. **Target & Toolchain Gating:**
   - Target-specific actions (Android, iOS, Desktop, PWA) **MUST** verify required manifests (`studio.json`), architecture checks (`--arch`), and local/SDK availability before execution and surface actionable remediation when missing.
2. **Self-Contained & Offline-First Storage:**
   - Toolchain binaries, SDK snapshots, and model weights **SHOULD** live inside managed IDE storage directories so relocation, switching, and clean uninstallation leave no orphaned machine state.
3. **Cross-Platform Process & Path Portability:**
   - Command runners and shells **MUST NOT** assume POSIX syntax on Windows or hardcode platform-specific shell binaries without existence checks and fallback handling.
   - File paths exchanged across UI, bridge, and native tools **MUST** normalize separators explicitly.
4. **Artifact Verification & Discoverability:**
   - Native/mobile builds **MUST** check exit codes, verify expected output directories/artifacts exist, and return normalized artifact paths so users can locate or reveal outputs in one click.
5. **Hardware-Safe Defaults:**
   - On constrained hardware, resource-intensive optional engines (e.g., heavy local AI weights) **MUST** default off or select lightweight tiers automatically with non-blocking notices rather than degrading system stability.

### 6.4 General Application & Backend Work (APIs, Bridges, Compilers/LSP, Workers, AI Runtimes)
1. **Trust Boundary Enforcement:**
   - Local bridges, HTTP APIs, and WebSocket upgrades **MUST** validate both `Host` (loopback only) and `Origin` (same-loopback or absent for non-browser CLI), rejecting unexpected hosts/origins with `403`.
2. **Canonical Path Security:**
   - Every user- or model-supplied path **MUST** be canonicalized via realpath ancestor resolution (`realpathNearest` / equivalent), reject NUL bytes, UNC paths, and drive-relative Windows forms, and verify `path.relative(realRoot, realTarget)` never escapes workspace containment (`..` or absolute).
   - Write routes **MUST** block writes into protected metadata/dependency directories (`.git`, `node_modules`).
3. **Bounded I/O & Watchers:**
   - Recursive searches, file reads, uploads, and build commands **MUST** enforce explicit byte limits, match caps, binary checks, and request/process timeouts.
   - Filesystem watchers **MUST** debounce events and ignore churn directories (`.git`, `node_modules`, cache/backup directories).
4. **Process & Signal Lifecycle:**
   - Every spawned server, PTY, LSP/DAP child, or model runtime **MUST** handle stream/socket errors safely and terminate cleanly on WebSocket close, replacement start, `SIGINT`, `SIGHUP`, `SIGBREAK`, and `exit`.
5. **Explicit Error Contracts:**
   - API routes **MUST** return structured payloads (`{ ok: boolean, error?: string }`) with appropriate HTTP status codes (`400`/`403`/`404`/`502`/`503`) and actionable diagnostics — never silent 200 successes on failed operations.

---

## 7. Definition of Done (Mandatory Pre-Report Sign-Off)

Before stating that a task is finished, the acting agent **MUST** confirm every box holds true:

- [ ] Request requirements met strictly within scope (`Change Controls`).
- [ ] Zero unverified assumptions — blocked or ambiguous points stopped and asked (`Stop Rather Than Guess`).
- [ ] Applicable static checks, builds, and domain test gates ran **after the final edit** and passed (`Testing & Verification Gates`).
- [ ] UI work verified live across Dark/Light and target viewports with zero `pageerror`, console error, or HTTP `>= 400` regressions (`Websites` / `Web Apps`).
- [ ] All claims, paths, symbols, and results cite directly observed session evidence (`Evidence Requirements`).
- [ ] Workspace is clean of temporary scripts, stray outputs, and orphaned background processes.
