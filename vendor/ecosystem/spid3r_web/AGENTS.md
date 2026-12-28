# Spid3rWeb v2.0 — AI Agent Constitution, Engineering Standards & Strict Guidelines

> **Project:** **Spid3rWeb** (`v2.0.0`) — Ultra-fast, lightweight, zero-dependency MVC, REST API, and Microservice web framework built in **Spid3r** (`.mt` sources).  
> **Target Runtime:** Spid3r `v1.5.6+` (Bytecode VM default · Tree-Walk semantic oracle · LLVM 23.1.0 AOT · `.matrixc` bytecode).  
> **Core Principle:** *Maximum developer simplicity, minimum boilerplate, minimum overhead, and maximum execution speed.*

Every AI coding agent working in this repository **MUST READ AND OBEY** every rule in this file without exception.

---

## §0. Prime Directives & Strict Anti-Hallucination Constitution (NON-NEGOTIABLE)

### 0.1 Mandatory Read-Before-Edit & Verify-Before-Claim Protocol
1. **Never assume or invent:** Never guess file paths, module exports, class names, method signatures, config keys, CLI commands, or counts. Always read the actual `.mt` file or inspect the directory first.
2. **Verify every claim with real execution:** Never declare a test, benchmark, build, or refactor "passing" or "done" unless you actually ran the verification command and observed exit code `0` and passing output.
3. **No fake passes, no silent stubs, no weakened tests:** Never write placeholder/stub implementations, comment out assertions, or loosen security/performance checks just to turn a test green. If blocked or failing, report `FAIL` or `BLOCKED` honestly with the exact error and stack trace.
4. **Zero unrequested scope creep & zero external dependencies:** Spid3rWeb has **zero external package dependencies** (`spider.toml` `[dependencies]` is empty; everything runs on Spid3r's native Rust stdlib). Never add third-party packages, heavy abstractions, background daemons, or unrequested CLI commands/configs without explicit owner approval.
5. **Respect architecture boundaries:** Never couple `spid3r_web` internals back into the Spid3r compiler repository, and never introduce circular imports between framework subsystems.

### 0.2 Verified Repository Ground Truth (Verify via Disk If Changed)
- **Version:** `2.0.0` (`spider.toml` and `config/app.mt` MUST stay in sync; enforced by `tests/test_phase5_release.mt`)
- **Source files:** `143` `.mt` files across `app/`, `bootstrap/`, `config/`, `database/`, `framework/`, `routes/`, `tests/`, `benchmarks/`, `examples/`, `tools/`, and root `server.mt` (plus extensionless `magic` CLI entry)
- **Layered entry barrels (`framework/*.mt`):** `5` (`Core.mt`, `Api.mt`, `Mvc.mt`, `Microservice.mt`, `Web.mt`)
- **Framework subsystems (`framework/*/`):** `16` (`Auth`, `Cache`, `Console`, `Database`, `Events`, `Filesystem`, `Foundation`, `Http`, `Log`, `Mail`, `Microservice`, `Queue`, `Session`, `Testing`, `View`, `WebSocket`)
- **Configuration namespaces (`config/*.mt`):** `14` (`13` core namespaces loaded by `Config.mt` + `1` opt-in `microservices.mt`)
- **Automated test suites (`tests/test_*.mt`):** `33` (`25` core/regression suites + `8` v2.0 suites including concurrency, security, and Round-2 hardening regressions)
- **Magic CLI commands (`framework/Console/ConsoleKernel.mt`):** `40` registered commands (`+ help`)
- **Runnable examples (`examples/*/`):** `2` (`examples/task-api/main.mt`, `examples/microservice-demo/main.mt`)

### 0.3 Strict File Extension Law
| File Type | Mandatory Extension | Rule |
|---|---|---|
| All Spid3r source files (app, framework, config, routes, migrations, tests, benchmarks, examples, scripts) | **`.mt`** | **NEVER** create or reference legacy `.matrix` source files anywhere in active code, configs, generators, CI, Dockerfiles, or active docs. |
| SpiderBD v3 HTML view templates | **`.bd.html`** | Stored under `resources/views/`. |
| Compiled Spid3r bytecode containers | **`.matrixc`** | Required by Spid3r's runtime (`spid3r compile` / `spid3r exec` / `spid3r build --bytecode`). Do **not** rename `.matrixc`. |
| Historical archive logs (`docs/history/*`) | *(immutable)* | Never edit historical logs; exclude them from active-file sweeps. |

---

## §1. Spid3r Language & Runtime Traps (MANDATORY BEFORE WRITING `.mt` CODE)

Violating any of these Spid3r v1.5.6 runtime rules causes subtle compile errors, runtime failures, or AOT breakage:

1. **Direct-Export-Only `import` Rule (No Transitive Re-Exports):**
   - `import "X"` exposes **only** `public` symbols declared directly inside `X.mt`.
   - When building barrel modules (`Core.mt`, `Api.mt`, `Mvc.mt`, `Microservice.mt`, `Web.mt`), re-export helpers via thin `public fn` wrappers—and **never** shadow an imported symbol name with a local `public fn` of the exact same name (`error[semantic]: local 'X' shadows an imported binding`).
   - *Established pattern:* Underlying module exports `make_api_ok(...)` / `abort_http(...)`; barrels import it and export `public fn api_ok(...)` / `public fn abort(...)`.
2. **`type_of(instance)` Returns Runtime Class Name (Spid3r v1.5.6 `LB-22`):**
   - `type_of(new Response())` returns `"Response"` (the class name), **NOT** `"instance"`.
   - Checking for a `Response` object: ALWAYS write `is_response(val)` (or `t == "Response" or t == "instance"`, compatible with both v1.5.6+ and v1.1.1).
   - Checking for any generic user class instance: exclude primitives (`t != "null" and t != "bool" and t != "int" and t != "float" and t != "string" and t != "list" and t != "map" and t != "function" and t != "bytes"`).
3. **String Interpolation `{...}` Trap:**
   - Spid3r interpolates `{expr}` inside every double-quoted string literal at compile time.
   - **NEVER** write literal `{id}`, `{name}`, or JS template literals `${x}` inside `.mt` strings unless `id`/`name`/`x` is an actual Spid3r variable in scope!
   - For OpenAPI path strings, construct `"{" + name + "}"`; for DNS templates, use `:name` or `%name%`; for inline JS inside HTML strings, use `'...' + expr + '...'` concatenation.
4. **Copy-on-Iterate `for x in list` Trap:**
   - `for x in list` iterates over copies in Spid3r.
   - Always use indexed `while i < n` loops for in-place mutations, provider booting (`self.providers[i].boot(...)`), and hot loops.
5. **Map Safety, Shared Concurrency & LLVM AOT Rules:**
   - Always guard map reads with `m.has(k)` (or `map_get(m, k, default)`) before `m[k]`.
   - Guard any shared mutable state across HTTP worker threads (`serve_listener` pool) with Spid3r's native `mutex()` (note: `mutex()` is **non-reentrant**; never double-lock on the same thread).
   - **Shared-State & Memoization Cache Invariant:** Every check-then-act or read-modify-write on module-level state must acquire its protecting lock. Write-once memoization caches may be pre-warmed at boot instead of locked only if no runtime path (including `Config.set`/`load` hot-reload) can invalidate them; Config-derived caches are mutex-guarded or hot-reload-disabled.
   - Under concurrent HTTP traffic, always use the scoped 1-arg transaction API `DB.transaction(fn(tx) { tx.table(...).insert(...); })` for isolated pooled connections.
   - Use `req.session().regenerate()` on auth/privilege transitions, and `Jwt.verify_result()` when callers need explicit failure reasons (`missing_exp`, `expired`, `not_yet_valid`, `invalid_signature`).
   - Avoid `super()` in class hierarchies for LLVM-23 AOT compatibility.
   - Use `let _ = self;` in methods that don't reference `self` (prevents unused-variable lint warnings).
6. **Zero Circular Imports (Strict Acyclic Module Graph):**
   - Spid3r rejects circular imports at semantic check time.
   - Critical invariant: `framework/Database/*` MUST **NEVER** import `framework/Cache/*` (because `framework/Cache/CacheStore.mt` imports `framework/Database/DB`). `QueryBuilder.mt` uses its own decoupled in-memory query cache with an optional `set_query_cache_store(Cache)` injection hook.
7. **Windows PowerShell UTF-8 BOM Trap:**
   - **NEVER** use PowerShell `Set-Content` or `Out-File` on `.mt`, `.bd.html`, `.sh`, or `.toml` files (PowerShell 5.1 writes UTF-8 with BOM / UTF-16, breaking parsers and bash scripts). Always use dedicated file-edit tools or UTF-8-no-BOM writers.

---

## §2. Layered Architecture & Modularity Standards

### 2.1 Pay-Only-For-What-You-Use Layer Hierarchy

```text
Layer 0   framework/Core.mt          Micro-kernel: Application, Router, Request, Response, Middleware, HttpException, TestClient
Layer 1A  framework/Mvc.mt           MVC Web: Core + Controller, DB/ORM, SpiderBD v3 Views, Auth/Hash, Session, CSRF, StaticFiles
Layer 1B  framework/Api.mt           REST API: Core + Validator, Resource, Jwt, Policy/RBAC/ApiKey, ApiVersioning, HttpClient, OpenAPI 3.1
Layer 1C  framework/Microservice.mt  Opt-in Microservices: ServiceApp, ServiceAuth, ServiceRegistry, ServiceClient, ModuleBus, MessageBus, HealthCheck
Compat    framework/Web.mt           Full-stack & v1.x backward-compatible convenience barrel
```

**Strict Layer Rules:**
- **Never bloat `Core.mt`, `Api.mt`, or `Microservice.mt`** with `Mail`, `Storage`, `Session`, `Csrf`, or `StaticFiles` imports.
- **Never force monoliths to pay microservice costs:** `framework/Microservice/*` and `config/microservices.mt` remain 100% opt-in.
- **Prefer isolated `Application` instances:** All new code, APIs, microservices, and tests MUST use isolated routers (`core_app()`, `api_app()`, `mvc_app()`, `service()`, or `new Application(".", {"isolated": true})`). Keep global `Route` intact solely for v1 backward compatibility.

### 2.2 Clean MVC Separation of Concerns
- **Models (`app/Models/*.mt`, `framework/Database/`):** Own persistence, schema casts, hidden fields, fillable allowlists, dirty tracking, query scopes, and relations. Never touch HTTP `Request`/`Response` inside a Model.
- **Views (`resources/views/*.bd.html`, `framework/View/`):** Own HTML presentation only. Zero database queries or business mutations inside templates.
- **Controllers (`app/Controllers/*.mt`):** Thin HTTP orchestration only — validate input (`req.validate_or_fail`), enforce authorization (`Gate.authorize` / middleware), delegate to Models or Modules/Services, and return `Response` / `Resource` / `view()`. Never embed raw SQL strings in controllers.
- **Modular Monolith Domains (`app/Modules/<Name>/module.mt`) & Microservices (`services/<name>/server.mt`):**
  - Cross-module communication MUST go through `ModuleBus` (`bus.register(svc, action, fn)` / `bus.call(svc, action, payload, req)`).
  - In monolith mode (no remote URL configured), `bus.call(...)` executes in-process with zero network/JSON overhead.
  - When split into a standalone service, setting `SERVICE_<NAME>_URL` or `ServiceRegistry.register(...)` transparently routes the exact same `bus.call(...)` to HMAC-signed `POST /_rpc/<action>` with **zero caller code changes**.

---

## §3. Section-by-Section Framework Rules & Engineering Standards

### 3.1 Foundation (`framework/Foundation/`)
- **`Application.mt`:**
  - Hot config values (`snap_is_prod`, `snap_session_cookie`, `snap_auto_hsts`, `snap_hsts_val`) MUST be snapshotted on `boot()` and refreshed only when `Config.version` changes. **NEVER** call `env()` or `Config.get()` unconditionally per request.
  - Route middleware lists MUST compile **once** into `route_entry.compiled_mw` and be invalidated only if `.middleware(...)` is called on the route or `app.middleware(...)` registers a new alias.
  - Preserve the **0-middleware direct dispatch fast path**: when `global_middleware.len() == 0` and `compiled_mw.len() == 0`, bypass `Pipeline` completely.
- **`Config.mt`:**
  - All reads go through the O(1) `flat_cache`. Any write via `Config.set()` or `Config.load()` MUST clear `flat_cache` and increment `self.version` so downstream caches (`Response`, `Application`) automatically refresh.
- **`Container.mt` & `ServiceProvider.mt`:**
  - Keep `ServiceContainer` lightweight (named factories/singletons/aliases/decorators). Always boot providers via indexed `while` loop.

### 3.2 Routing & Matching (`framework/Http/Router.mt`, `RouteMatcher.mt`)
- **Static routes** MUST resolve in O(1) via the single flat map `static_flat["{METHOD} {path}"]` (one hash lookup, never nested method→path maps).
- **Dynamic routes** MUST match against pre-parsed `seg_kinds` (`0=LIT, 1=PARAM, 2=WILDCARD`) and `seg_names` populated at registration time — never call `starts_with(":")` / `slice()` inside `match_entry_segments()`.
- **Zero-Exception Dispatch:** Always dispatch matched routes via `router.dispatch_entry(entry, req)` so `entry.arity` (`1` vs `2`) is cached after the first call. Prefer 1-arg `fn(req)` handlers (with `req.ensure_res()` when needed) or explicit `app.get2`/`post2`/`put2`/`patch2`/`delete2` for 2-arg `(req, res)` handlers.
- **OpenAPI Metadata:** Attach `.doc({...})`, `.summary("...")`, and `.tags([...])` on public API routes so OpenAPI 3.1 specs stay accurate automatically.

### 3.3 Request, Response & Onion Middleware (`framework/Http/`)
- **`Request.mt` & `RequestParser.mt`:**
  - Keep `req.res` and `req.session_store` **lazy** (`req.ensure_res()`, `req.session()`).
  - **Never** call `http_body_json(raw)` when `self.body == ""` (avoids throwing/catching JSON parse errors on every `GET`).
  - Cache `req.is_secure()` on `self.secure_cache` so repeated checks within one request never re-evaluate proxy headers or `env()`.
- **`Response.mt`:**
  - Keep `CookieJar` **lazy** (allocate only when `.cookie()`, `.signed_cookie()`, or `.clear_cookie()` is invoked).
  - Build default headers from the `Config.version`-keyed `_hdr_cache` snapshot.
  - Keep `to_http()` zero-copy when `self.cookies.len() == 0` (return `self.headers` directly).
  - Reject any CR (`\r`), LF (`\n`), or NUL (`chr(0)`) in header names/values — never silently strip them.
- **`Middleware.mt`:**
  - All new middleware MUST implement the Onion 2-arg contract: `fn(req, next) { ... let res = next(req); ... return res; }` or `public fn handle(self, req: any, next: any = null)`.
  - Preserve `_mw_arity_cache` in `Pipeline.run_step` so legacy 1-arg class middleware never throws arity exceptions after the first request.

### 3.4 Database, Pooling, QueryBuilder & ORM (`framework/Database/`)
- **SQL Safety & Compilation (`Connection.mt`, `QueryCompiler.mt`):**
  - Every table/column identifier interpolated into SQL MUST pass through `sql_check_identifier()` (O(1) `_valid_sql_idents` cache + byte-range check — **never** revert to `split("")`).
  - Every value MUST be bound as `?` parameters (SQLite native bind) or escaped via linear `O(N)` chunk-list `sql_interpolate()` (PG/MySQL — **never** use `out = out + ch` concatenation).
  - Use the static `ALLOWED_SQL_OPS` map in `check_sql_op()`.
- **Connection Pooling (`ConnectionPool.mt`, `DatabaseManager.mt`):**
  - Never run `conn.ping()` on every checkout; respect `ping_interval_ms` (default `30_000` ms) so hot pooled connections incur zero extra round-trips.
  - Keep `DatabaseManager.select()`, `statement()`, and `run_query()` routed through `ConnectionPool` for PostgreSQL/MySQL outside active transactions, and keep SQLite WAL + `temp_store=MEMORY` + `cache_size` + `mmap_size` PRAGMAs intact.
- **High-Throughput Queries & Zero-Copy ORM (`QueryBuilder.mt`, `ModelRepository.mt`):**
  - Use `insertMany(rows)` / `upsert(...)` for bulk writes instead of single-row insert loops.
  - Prefer keyset `cursor_paginate()` over offset `paginate()` for large datasets and infinite API feeds.
  - Prevent N+1 queries using fluent `.with("rel", table, fk, "hasMany"|"belongsTo")`.
  - Use `.cache(ttl_secs, key)` for read-heavy queries and `flush_query_cache(prefix)` on writes.
  - Preserve zero-hydration `ModelRepository.format_rows()` (pre-built `hidden_set` + direct casts on raw row maps without instantiating `new Model()` per row).

### 3.5 SpiderBD v3 Compiled AST Templates (`framework/View/`)
- **Compile Once, Evaluate Fast:** All directives (`@extends`, `@section`/`@yield`, `@include`, `@csrf`, `@method`, `@if`/`@elif`/`@else`/`@endif`, `@foreach`/`@endforeach`, `{{ }}`, `{!! !!}`) MUST compile into flat tagged AST nodes (`t: 0=TEXT, 1=VAR, 2=IF, 3=LOOP`) once per template load.
- **Zero-Copy Loop Scopes:** Never deep-copy the entire `data` map per `@foreach` iteration. Reuse the `local_vars`/`child_scope` overlay and only allocate `loop` metadata when `uses_loop == true`.
- **Single-Pass XSS Safety (CRITICAL):** Output MUST be assembled in a single pass via `out.push(...)` + `out.join("")`. **NEVER** run `evaluate_variables()` a second time over already-rendered output (prevents double-interpolation template injection).
- **Production Caching:** When `cache_forever` / `SPID3R_VIEW_CACHE=1` is active, skip `file_exists()` and `file_mtime()` syscalls after first compile.

### 3.6 REST APIs, Authorization, Built-in HTTP Client & OpenAPI (`framework/Api.mt`, `framework/Http/`)
- **Standard API Responses:** Use `api_ok()`, `api_created()`, `api_no_content()`, `api_error()`, and `resource_item()` / `resource_collection()` / `resource_paginated()`.
- **Input Validation:** Always validate mutating API payloads with `req.validate_or_fail(rules)` (returns 422 JSON with field errors automatically).
- **Versioning (`ApiVersioning.mt`):** Mount versioned endpoints with `app.api("v1", fn(api) { ... })`. `ApiVersionMiddleware` MUST NEVER rewrite paths that already match an explicit unversioned route (e.g., `/api/openapi.json`, `/api/docs`, `/health`).
- **Authorization (`Policy.mt`):** Enforce access control cleanly with `auth`, `role:...`, `scope:...`, `api_key:...` middleware and `Gate.define(...)` / `Gate.authorize(...)`. Always use `secure_compare()` for key verification.
- **HTTP Client (`Client.mt`):** All outbound third-party and internal HTTP calls MUST use `Http` / `HttpClient` (wrapping Spid3r's native `http_fetch`) with explicit timeouts/retries and opt-in circuit breaking. Never hand-roll raw TCP HTTP strings.
- **Auto-OpenAPI (`OpenApi.mt`):** Keep `generate_openapi_spec()` and `mount_openapi()` zero-dependency, deriving path params from `RouteEntry.seg_kinds`/`seg_names` and security schemes from route middleware automatically.

### 3.7 Opt-In Microservices (`framework/Microservice/`, `framework/Microservice.mt`)
- **Standard Probes:** Every microservice created via `service(name, opts)` MUST expose `/health/live` (process alive, always fast), `/health/ready` (runs dependency probes; returns `200` ready or `503` degraded), and `/metrics`.
- **Inter-Service Security (`ServiceAuth.mt`):** Default to `"hmac"` (HMAC-SHA256 over `service\ntimestamp\nmethod\npath\nbody` + `secure_compare` + 300s replay-window check) or `"jwt"` (short-lived scoped Service JWT with `iss`, `aud`, `svc: true`). Never use `"none"` in production.
- **Discovery (`ServiceRegistry.mt`):** Preserve resolution precedence: `SERVICE_<UPPER_NAME>_URL` env → static registered map → heartbeat file (respecting TTL) → DNS `:name` template.
- **Unified RPC & Messaging (`ModuleBus.mt`, `MessageBus.mt`):** Propagate `X-Request-Id` / `X-Correlation-Id` across every service hop; supply idempotency keys on `MessageBus.publish()` for at-most-once subscriber execution.

### 3.8 Magic CLI & Code Generators (`framework/Console/`)
- Every generator in `MakeCommand.mt` (`make:controller`, `make:model`, `make:middleware`, `make:provider`, `make:request`, `make:resource`, `make:command`, `make:seeder`, `make:test`, `make:migration`, `make:service`, `make:module`, `make:policy`) MUST emit valid, formatted `.mt` code following v2.0 conventions.
- `MigrationRegistry.mt` MUST scan `*.mt` and slice extension with `f.len() - 3` (never `- 7`).
- `TestRunner.mt` MUST auto-discover all `tests/test_*.mt` suites cleanly.

---

## §4. Performance & Memory Optimization Laws

### 4.1 Banned Hot-Path Anti-Patterns vs. Mandatory Fast Idioms

| Banned on Hot Paths | Mandatory v2.0 Fast Idiom |
|---|---|
| `s = s + chunk` inside loops (`O(N^2)`) | `parts.push(chunk)` + `parts.join("")` (`O(N)`) |
| `str.split("")` character loops | `bytes(str)` byte-code checks + bounded cache map |
| `try { ... } catch` for normal control flow / arity probing | Explicit contracts or probe-once cached arity flags |
| `env()` or `Config.get()` per request / per row / per render | Boot-time snapshots (`Config.version` invalidated) |
| `file_exists()` / `file_mtime()` per render in production | Path + compiled AST cache (`SPID3R_VIEW_CACHE=1`) |
| Deep-copying full maps per loop iteration | 2-level scope overlay (`{"vars": local, "parent": scope}`) |
| `conn.ping()` on every pool checkout | Idle-age gating (`now_ms() - released_at >= ping_interval_ms`) |
| Single-row `INSERT` loops for batch data | `QueryBuilder.insertMany(rows)` / `upsert(...)` |
| Instantiating `new Model()` per row just to serialize JSON | Zero-hydration `ModelRepository.format_rows()` |

### 4.2 Benchmark Verification & Regression Floors
Any change touching routing, middleware, request/response lifecycle, `Config`, `Database/`, `View/`, or `ModuleBus` MUST be verified with `benchmarks/bench.mt --gate` (no speed claims without real measurements):
- Reference v2.0 VM baselines (Spid3r v1.5.6, Windows 11 NVMe, `SPID3R_VIEW_CACHE=1`):
  - `route_matching`: `~250,000 ops/sec` (gate floor `>= 20,000`)
  - `query_compilation`: `~62,500–65,217 ops/sec` (gate floor `>= 4,000`)
  - `view_render`: `~47,619–50,000 ops/sec` (gate floor `>= 1,500`)
  - `sqlite_select`: `~6,666–6,976 ops/sec` (gate floor `>= 800`)
  - `sqlite_insertMany` ×200: `~200,000 rows/sec`
  - `core_app` `GET /health`: `~41,666 ops/sec`
  - `ModuleBus` local call: `~312,500 ops/sec`

---

## §5. Non-Negotiable Security Invariants

1. **Fail-Closed Secrets:** Production boot MUST fail closed if `APP_KEY` / `SPID3R_APP_KEY` (or `JWT_SECRET` / `SPID3R_SERVICE_SECRET` when used) is missing, `< 16` chars, or a placeholder value. Never weaken `is_insecure_app_key()`.
2. **Constant-Time Secret Comparisons:** Always use `secure_compare()` for HMAC signatures, signed cookies, JWT signatures, CSRF tokens, and API keys — never `==`.
3. **Zero SQL Injection:** Never concatenate user input into SQL. Identifiers go through `sql_check_identifier()`; values go through parameterized bindings or `sql_interpolate()`.
4. **Two-Layer CSRF Defense:** Preserve Origin/Referer verification + synchronizer `_csrf` token validation for cookie-authenticated web forms.
5. **Single-Pass HTML Escaping:** Escape all `{{ ... }}` output by default; use `{!! ... !!}` only for explicitly trusted HTML; never double-interpolate rendered template strings.
6. **CRLF Header Splitting Prevention:** Never bypass `has_header_ctl()` in `Response.header()` or `append_http_header()`.
7. **Path Traversal & Upload Hardening:** Never weaken segment traversal checks in `StaticFiles.mt` / `Storage.mt` or extension/MIME/size checks in `RequestParser.mt`.
8. **No Internal Error Leaks:** HTTP 500 responses from `ErrorRenderer.server_error()` MUST log full error details server-side and return only a generic safe message to clients (never leak SQL fragments, secrets, or filesystem paths).
9. **Replay Protection:** Inter-service HMAC requests MUST verify timestamp skew (`max_skew_seconds`, default 300s).
10. **Strict `spid3r.ini` Validity:** Never add unsupported/removed Spid3r ini keys (e.g., `allow_wasm`, `allow_host`, `ssh`) to `spid3r.ini` or `spid3r.ini.example`; verify with `spid3r config validate`.

---

## §6. Coding Style, Naming & Project Structure Conventions

- **Naming:**
  - Classes & Controllers & Policies: `PascalCase` (`PostController`, `ServiceClient`, `PostPolicy`)
  - Functions, methods, variables, file slugs: `snake_case` (`find_or_fail`, `cursor_paginate`, `api_ok`)
  - Module constants: `UPPER_SNAKE_CASE` (`MIN_SPID3R_VERSION`, `DEFAULT_REGISTRY_PATH`, `ALLOWED_SQL_OPS`)
  - Route names, events, cache keys, policy abilities: `dot.case` (`posts.show`, `model.tasks.created`, `order.created`, `post.edit`)
- **File Headers:** Start every `.mt` file with a concise `// relative/path/File.mt` comment + one-line purpose summary, and document every `public class` / `public fn` with `///` doc comments (consumed by `spid3r magic docs`).
- **Formatting & 500-Line CI Guard:** All edited `.mt` files MUST pass `spid3r magic fmt --check` AND stay **`<= 500` lines** after formatting (enforced by `.github/workflows/ci.yml`). Extract cohesive `*Helpers.mt` / `*Extras.mt` modules before approaching 500 lines.
- **Clean Tests:** Every new feature or bug fix requires a deterministic, self-contained test in `tests/test_*.mt` that cleans up any tables or temp files it creates and sets `env_set("APP_ENV", "testing")` + `env_set("APP_KEY", ...)` when testing auth/JWT/signing.

---

## §7. Mandatory Testing, Debugging & Verification Protocol

### 7.1 Pre-Flight Checklist (Before Editing)
1. Read the target file(s) and their direct callers/tests.
2. Check which architectural layer the file belongs to (`Core` / `Mvc` / `Api` / `Microservice` / `Database` / `View` / `Console`) so you introduce **zero** upward/circular imports.
3. Plan the minimal, cleanest change that upholds §1–§6.

### 7.2 Fast Verification Loop (During Active Coding)
Run targeted suites immediately after every change:

```powershell
# Windows PowerShell (adjust $spid3r and $env:SPID3R_SQLITE_PATH to local machine paths if spid3r is not on PATH)
$env:SPID3R_PATH = "."
$env:SPID3R_DB_DRIVER = "sqlite"
# Run targeted suite(s)
spid3r run tests/test_v2_kernel_isolation.mt
spid3r run magic test --filter test_v2_
```

### 7.3 Mandatory Final Verification Gate (Before Declaring ANY Task Complete)
Every non-trivial task MUST pass ALL applicable checks below before completion:

```powershell
# 1. Config validation (all 13 core namespaces)
spid3r run magic config:check

# 2. Full automated test suite (all 30+ suites)
spid3r run magic test

# 3. Runnable demos
spid3r run examples/task-api/main.mt
spid3r run examples/microservice-demo/main.mt

# 4. Performance regression gate (required when touching hot paths)
$env:SPID3R_VIEW_CACHE = "1"
spid3r run benchmarks/bench.mt --gate

# 5. Bytecode & static lint check (required before release / major changes)
spid3r run magic lint
spid3r run magic build --bytecode-only

# 6. Zero-.matrix source leak check (must report 0 .matrix files)
Get-ChildItem -Recurse -Filter '*.matrix' | Measure-Object
```

*(Note: On a fresh checkout/DB, run `spid3r run magic migrate` once before running DB-dependent suites so the `users`, `sessions`, and `jobs` tables exist.)*

### 7.4 Systematic Debugging Playbook
When a test or feature fails, diagnose systematically — **never guess blindly**:
1. **Engine isolation:** Run the failing file on both `--engine tree` (semantic oracle) and `--engine vm` (default) to distinguish framework bugs from engine-specific issues.
2. **Semantic errors:**
   - `unknown name 'X'` → check direct exports (remember §1 #1: `import` is non-transitive) OR check for accidental `{X}` string interpolation inside a string literal (§1 #3)!
   - `local 'X' shadows an imported binding` → rename internal helper (`make_X`) vs barrel export (`X`).
   - `circular import` → break the cycle via dependency inversion or a decoupled registry/hook (§1 #6).
3. **Unexpected stringified objects / `json_parse` failing on `'R'` or `'M'`:** Check `type_of(val)` comparisons (§1 #2: Spid3r v1.5.6 returns `"Response"` / `"Model"`, not `"instance"`).
4. **`no such table: users` / `sessions`:** Run `spid3r run magic migrate` first.
5. **`APP_KEY is required in production`:** Set `env_set("APP_ENV", "testing")` and `env_set("APP_KEY", "...")` in isolated test `main()` functions, or generate `.env` via `spid3r run magic key:generate`.
6. **`cannot load the SQLite library (sqlite3)`:** Set `SPID3R_SQLITE_PATH` (or `paths.sqlite_path` in `spid3r.ini`) to a valid `sqlite3.dll` / `libsqlite3.so`.

---

## §8. Mandatory Documentation Sync & Git Discipline

1. **Keep Docs Synchronized:** Whenever public APIs, CLI commands, config keys, architecture layers, security behavior, or benchmark baselines change, update the affected docs in the same task:
   - `README.md` (user-facing features, quick start, CLI table)
   - `docs/ARCHITECTURE.md` (layer map & request lifecycle)
   - `docs/SECURITY.md` (when security boundaries change)
   - `benchmarks/RESULTS.md` (only with real measured numbers)
   - `AGENTS.md` (if counts, barrels, traps, or invariants change)
2. **Git Discipline:**
   - **NEVER** commit, push, force-push, amend, or rewrite git history unless the owner explicitly asks.
   - **NEVER** commit runtime/generated artifacts (`storage/database/*.sqlite*`, `storage/framework/migrations.mt`, `storage/logs/*`, `dist/*`, `.env`).
   - Always check `git status --short` before finishing to ensure no temporary test files were left behind.
