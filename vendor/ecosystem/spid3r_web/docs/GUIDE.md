# Spid3rWeb v2.0 Developer Guide

A practical walkthrough of building MVC applications, REST APIs, and microservices with Spid3rWeb.

---

## 1. Routing & Request Handling

```php
import "framework/Web";

let app = web();

// 1-arg handler: return a map (JSON), string (HTML), or Response
app.get("/health", req => {
    let _ = req;
    return {"status": "ok"};
});

// Explicit 2-arg handler (zero arity-probe overhead)
app.get2("/users/:id", (req, res) => {
    return res.json({"id": req.int("id")});
}).name("users.show");

// Route groups & versioning
app.group({"prefix": "/api/v1", "middleware": ["request_id", "throttle:60,60"]}, fn() {
    app.get("/status", req => {"request_id": req.request_id()});
});
```

- `req.request_id()` returns the incoming `X-Request-Id` / `X-Correlation-Id` header or lazily mints a cached `req_<hex>` ID for tracing.
- `ErrorRenderer` automatically formats 404, 419, 4xx, and 500 responses as JSON whenever `req.wants_json()` is true or the path starts with `config/http.mt`'s `api_prefix` (default `"/api/"`).

---

## 2. Database Queries, Models & Concurrency-Safe Transactions

File-backed SQLite (WAL mode, `busy_timeout = 5000 ms`), PostgreSQL, and MySQL/MariaDB all route queries through `ConnectionPool`.

### Scoped Transactions (Recommended for Multi-Worker Servers)

Always pass a `tx` parameter to `DB.transaction(fn(tx) { ... })` so each transaction runs on its own exclusively checked-out connection with savepoint support for nested calls:

```php
DB.transaction(fn(tx) {
    let order_id = tx.table("orders").insert({
        "user_id": 42,
        "total": 9900
    });
    tx.table("order_items").insert({
        "order_id": order_id,
        "sku": "SPDR-01"
    });
    // Nested transaction automatically uses SAVEPOINT
    tx.transaction(fn(inner) {
        inner.table("audit_log").insert({"action": "order_created", "ref_id": order_id});
    });
});
```

### Zero-Boilerplate Models & Mass-Assignment Protection

```php
let Post = model("posts", {
    "fillable": ["title", "body", "published"],
    "hidden": ["internal_notes"],
    "casts": {"published": "bool"}
});

let p = Post.create({"title": "Hello", "body": "World", "published": true});
```

**`fillable` vs `guarded` precedence:**
- Explicit assignments via `model.set("password_hash", hash); model.save();` **always persist** — `save()` never silently drops explicitly set attributes.
- Mass-assignment methods (`fill()`, `update()`, `ModelRepository.create()`) enforce `is_mass_assignable()`:
  - When `fillable` is non-empty, `fillable` acts as an explicit allowlist (Laravel/Eloquent convention).
  - When `fillable` is empty, `Model` blocks default `guarded` privilege columns (`id`, `role`, `roles`, `is_admin`, `admin`, `is_superuser`, `is_staff`, `permissions`, `password_hash`, `remember_token`, `api_token`).
  - Set `strict_mass_assignment: true` in `config/database.mt` to require an explicit non-empty `fillable` list on every model.

---

## 3. Authentication, Sessions & JWT

### Cookie Sessions & Fixation Defense

```php
if Auth.attempt(email, password) {
    // Rotate the session ID on privilege/auth transitions
    req.session().regenerate();
    req.session().flash("notice", "Welcome back!");
    return redirect_to("/dashboard");
}
```

- `req.session().regenerate()` rotates the cache-backed session ID and invalidates the old session key (note: DB-backed auth sessions rotate both session token and CSRF token via `Auth.login()`).
- `Auth.attempt()` enforces configurable failed-login throttling (`config/auth.mt` → `throttle.max_attempts`, `decay_seconds`) and logs failed attempts via `Log.warn` without exposing passwords.
- Authenticated DB session `last_activity` writes are throttled by `config/session.mt` → `touch_interval` (default `60` seconds).
- Cookie names are configured in `config/session.mt`: `cookie` (`spid3r_session`) for DB auth sessions and `store_cookie` (`spid3r_sid`) for cache-backed flash/session storage.

### Stateless JWT Verification

> **Note:** `Jwt.verify()` and `Jwt.verify_result()` require an `exp` claim by default (`require_exp = true`) and validate `nbf` whenever present. Pass `require_exp: false` explicitly only for legacy non-expiring tokens.

```php
let token = Jwt.sign({"sub": 42, "role": "editor"}, 3600);

// Structured diagnostics (enforces exp by default and validates nbf)
let res = Jwt.verify_result(token);
if not res["ok"] {
    abort(401, "Invalid token: " + res["reason"]);
}
let claims = res["claims"];
```

### Scoped API Keys

```php
let api_keys = new ApiKeyMiddleware({
    "key_readonly_secret": ["orders:read"],
    "key_admin_secret": ["orders:read", "orders:write"]
});
```

---

## 4. Validation

```php
app.post("/api/posts", req => {
    let clean = req.validate_or_fail({
        "title": "required|min:3|max:120",
        "published": "required|bool"
    });
    return api_created(clean);
});
```

---

## 5. Views (SpiderBD v3 AST)

Templates live under `resources/views/*.bd.html` and compile to a cached AST:

```html
<h1>{{ title }}</h1>
@foreach(item in items)
  <p>{{ loop.iteration }}. {{ item.name }}</p>
@endforeach
<form method="POST" action="/posts">
  @csrf
  <button type="submit">Save</button>
</form>
```

Double-brace `{{ expr }}` escapes HTML automatically and prevents second-pass interpolation injection.

---

## 6. HTTP Limits, Production Readiness & Diagnostics

Safe non-zero defaults ship out of the box in `config/http.mt`:

| Key | Env Override | Default |
|---|---|---|
| `http.max_body_bytes` | `SPID3R_NET_MAX_BODY` | `2_097_152` (2 MB) |
| `http.max_headers` | `SPID3R_NET_MAX_HEADERS` | `64` |
| `http.timeout_ms` | `SPID3R_NET_TIMEOUT_MS` | `30_000` (30 s) |
| `http.keepalive_ms` | `SPID3R_NET_KEEPALIVE_MS` | `5_000` (5 s) |

Run health diagnostics before deployment:

```bash
spid3r magic doctor --strict
spid3r magic lint
spid3r magic test
spid3r benchmarks/bench.mt --gate
```
