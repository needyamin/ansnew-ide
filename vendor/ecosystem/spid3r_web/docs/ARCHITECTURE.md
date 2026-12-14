# Spid3rWeb v2.0 — Architecture & Technical Reference

**Version:** `2.0.0` · **Source Extension:** `.mt` (bytecode output: `.matrixc`) · **Verified against:** Spid3r `v1.5.6` (Bytecode VM + Tree-Walk oracle + LLVM 23 AOT) · **Related docs:** [Security Guide](SECURITY.md) · [Driver Support Matrix](DRIVERS.md) · [Deploy Guide](DEPLOY.md)

---

## 1. Layered Pay-Only-For-What-You-Use Architecture

Spid3rWeb v2.0 decouples the framework into lightweight, opt-in layers built on Spid3r's native Rust runtime primitives:

| Layer | Entrypoint | Responsibilities |
|---|---|---|
| **Runtime Natives (Rust)** | `spid3r` | Multi-threaded HTTP/1.1 `serve_listener` pool, native TLS `tls_listen`, `http_fetch`, chunked `http_stream`, RFC 6455 WebSocket, SQLite / PostgreSQL / MySQL native drivers, Argon2id / Bcrypt / SHA-256 / HMAC-SHA256 / `secure_compare`, `mutex`, `spid3r.ini` guardrails |
| **Layer 0: Micro-Kernel** | `framework/Core.mt` | Isolated `Application` instances, O(1) flat static + pre-parsed segment `Router` / `RouteMatcher`, arity-cached zero-exception dispatch, pre-compiled route middleware chains, lazy `Request` & `Response`, boot-cached `Config`, `ServiceContainer`, `ErrorRenderer` |
| **Layer 1A: MVC Stack** | `framework/Mvc.mt` | `Controller`, `DB` + idle-age `ConnectionPool` + `QueryBuilder` (`insertMany`, `upsert`, `cursor_paginate`, `.cache()`, `.with()`) + zero-hydration `ModelRepository`, SpiderBD v3 compiled AST views (`BD.mt`), Sessions, 2-layer CSRF, `StaticFiles` |
| **Layer 1B: REST API Stack** | `framework/Api.mt` | `api_app()`, URI + Header `ApiVersionMiddleware`, `Validator`, `Resource`, `Jwt`, `RoleMiddleware`, `ScopeMiddleware`, `ApiKeyMiddleware`, `Gate` policies, `HttpClient` (native `http_fetch` + retries + circuit breaker), automatic OpenAPI 3.1 + `/api/docs` |
| **Layer 1C: Microservice Stack (Opt-In)** | `framework/Microservice.mt` | `service()`, `/health/live`, `/health/ready`, `/metrics`, HMAC-SHA256 / Service JWT `ServiceAuth`, `ServiceRegistry` (static / env / DNS `:name` / heartbeat file), unified local ↔ HTTP `ModuleBus`, `MessageBus` pub/sub with idempotency keys |
| **Full-Stack Compatibility** | `framework/Web.mt` | Backward-compatible single-import barrel exporting v1.x & v2.0 helpers |

---

## 2. Optimized Request Lifecycle (`Application.handle_request`)

1. **Boot-Time Config Snapshot**: `app.boot()` snapshots `is_production()`, `session.cookie`, and HSTS configuration (invalidated automatically on `Config.version` change), eliminating `env()` and `Config.get()` dot-splits on the hot path.
2. **Lazy Request Parsing**: `Request.init_from_raw(raw, cookie_name)` skips JSON parsing on empty bodies (`GET`/`HEAD`) and lazily allocates `Response`, `CookieJar`, and `SessionStore` only when accessed.
3. **Request-Scoped Auth & Optional CSRF/Static**: Stateless `Bearer` JWTs verify in memory (0 DB hits). Pure API/microservice apps disable CSRF and static file checks cleanly (`static_files: false, csrf: false`).
4. **Pre-Compiled Middleware & 0-Middleware Fast Path**: Route middleware aliases (e.g. `"throttle:60,60"`) compile once per `RouteEntry`. Routes with zero global & route middleware bypass `Pipeline` allocation and invoke `router.dispatch_entry()` directly with cached handler arity (zero exception-driven dispatch).
5. **O(1) Flat Static + Pre-Parsed Dynamic Matching**: Static routes resolve via one flat lookup (`"{method} {path}"`); dynamic routes match pre-parsed `seg_kinds`/`seg_names` arrays without per-request string slicing.
6. **Zero-Copy Response Finalization**: `Response.to_http()` returns cached security headers directly when no cookies are queued and skips `is_secure()` on non-TLS stateless responses.

---

## 3. Monolith ↔ Microservice Continuum (`ModuleBus`)

Applications can start as a **Modular Monolith** under `app/Modules/<Name>/module.mt` using `bus.register("users", "find", handler)` and `bus.call("users", "find", payload)` (executing directly in-process at `312k+ calls/sec` with zero network/JSON overhead). When a module needs independent scaling, moving it to `services/users/server.mt` and configuring `SERVICE_USERS_URL` (or `ServiceRegistry`) switches the exact same `bus.call(...)` to HMAC-signed HTTP/JSON RPC (`POST /_rpc/find`) with zero caller code changes.
