# Spid3r Language Quick Reference for Spid3rWeb Developers

Spid3rWeb is written entirely in **Spid3r v1.5.6+** (`.mt` source files). Most syntax feels immediately familiar if you have used TypeScript, Rust, or PHP, with a few runtime specifics worth knowing on day one.

---

## 1. File Extensions

- **`.mt`** — All Spid3r source files (routes, controllers, models, middleware, config, tests).
- **`.bd.html`** — SpiderBD v3 HTML view templates under `resources/views/`.
- **`.matrixc`** — Compiled Spid3r bytecode packages produced by `spid3r compile`.

---

## 2. Imports & Modules

`import "path/to/Module";` exposes **only** symbols declared `public` directly inside that file (no transitive re-exports).

Use the layered entry barrels to import only what your app needs:

```php
import "framework/Core";         // Micro-kernel (app, router, request, response)
import "framework/Api";          // Core + Validator, Jwt, Policy, HttpClient, OpenAPI
import "framework/Mvc";          // Core + Controller, DB/ORM, SpiderBD Views, Auth, Session
import "framework/Microservice"; // Opt-in ServiceApp, ServiceAuth, ServiceRegistry, ModuleBus
import "framework/Web";          // Full-stack convenience barrel
```

---

## 3. String Interpolation (`{expr}`)

Every double-quoted string interpolates `{identifier}` at compile time:

```php
let name = "Spid3r";
let greeting = "Hello, {name}!";
```

**Gotcha:** Never put literal `{id}` or JavaScript `${x}` inside a double-quoted `.mt` string unless that identifier is a Spid3r variable in scope. Build literal braces via concatenation (`"{" + param + "}"`).

---

## 4. `type_of()` & `is_response()`

In Spid3r v1.5.6+, `type_of(instance)` returns the **class name** (`"Response"`, `"Model"`, `"Request"`), not `"instance"`.

Use the built-in helper exported by `framework/Core` and `framework/Web`:

```php
if is_response(result) {
    return result;
}
```

And for safe map access without panicking on missing keys:

```php
let role = map_get(user, "role", "guest");
```

---

## 5. `Option` and `Result` Values

Runtime builtins such as `env()`, `read_file()`, `file_size()`, and `exec_capture()` return `Option` or `Result`:

```php
let port = int(env("PORT").unwrap_or("8000"));

let raw = read_file("config.json");
if raw.is_ok() {
    let text = raw.unwrap();
}
```

---

## 6. Concurrency & `mutex()`

HTTP handlers run concurrently across `serve_listener` worker threads.

- Always guard shared mutable module-level maps/lists with `mutex(true)`.
- **`mutex()` is non-reentrant:** Never lock the same mutex twice on the same thread (e.g., from a helper called while holding the lock) or it will deadlock.
- Always pair `.lock()` with `.unlock()` (use `try { ... } finally { lock.unlock(); }` when the body can throw).
- For concurrent database transactions, always use the scoped 1-arg form `DB.transaction(fn(tx) { tx.table(...).insert(...); })` so each worker gets an isolated pooled connection.

---

## 7. Loop Mutation (`for` vs `while`)

`for item in list` iterates over a copy. Use indexed `while` loops for hot paths and in-place mutations:

```php
let i = 0;
let n = items.len();
while i < n {
    items[i] = transform(items[i]);
    i += 1;
}
```

---

## 8. SQLite Shared Library Setup

Spid3r loads `sqlite3` dynamically at runtime. If `spid3r magic test` or `spid3r magic serve` reports `cannot load the SQLite library (sqlite3)`:

- **Windows:** Set `SPID3R_SQLITE_PATH` to your `sqlite3.dll` (for example from a local Python installation or SQLite download), or configure `paths.sqlite_path` in `spid3r.ini`, or place `sqlite3.dll` next to `spid3r.exe`.
- **Linux / macOS:** Install `libsqlite3` (`apt install libsqlite3-0`, `brew install sqlite`) or point `SPID3R_SQLITE_PATH` at `libsqlite3.so` / `libsqlite3.dylib`.
