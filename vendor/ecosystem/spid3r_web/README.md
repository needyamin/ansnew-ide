<div align="center">
<pre>
███████╗██████╗ ██╗██████╗ ██████╗ ██████╗   ██╗    ██╗███████╗██████╗&nbsp;
██╔════╝██╔══██╗██║██╔══██╗╚════██╗██╔══██╗  ██║    ██║██╔════╝██╔══██╗
███████╗██████╔╝██║██║  ██║ █████╔╝██████╔╝  ██║ █╗ ██║█████╗  ██████╔╝
╚════██║██╔═══╝ ██║██║  ██║ ╚═══██╗██╔══██╗  ██║███╗██║██╔══╝  ██╔══██╗
███████║██║     ██║██████╔╝██████╔╝██║  ██║  ╚███╔███╔╝███████╗██████╔╝
╚══════╝╚═╝     ╚═╝╚═════╝ ╚═════╝ ╚═╝  ╚═╝   ╚══╝╚══╝ ╚══════╝╚═════╝&nbsp;
</pre>

**The web framework for builders who ship.**

Expressive, elegant syntax. Batteries included. Zero dependencies.

[![Version](https://img.shields.io/badge/version-2.0.0-6f42c1)](https://github.com/)
[![Runtime](https://img.shields.io/badge/Spid3r-v1.5.6%2B-3366cc)](https://github.com/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](spider.toml)
[![Tests](https://img.shields.io/badge/tests-33%20suites%20%E2%9C%94-brightgreen)](tests/)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](#license)

**[Quick Start](#-quick-start) · [Feature Tour](#-the-feature-tour) · [Magic CLI](#-the-magic-cli) · [Architecture](#-pay-only-for-what-you-use) · [Docs](#-documentation)**

</div>

---

Spid3rWeb is an ultra-fast, lightweight MVC, REST API, and Microservice framework for the **Spid3r** language (`.mt` sources). It is built around one belief: **web development should be joyful** — powerful enough for production, simple enough for your first hour.

| | |
|---|---|
| **Expressive** | A model is one line. A route is one line. Validation, auth, and pagination read like sentences. |
| **Blazing fast** | Flat O(1) routing (~250k matches/sec), pre-compiled middleware, compiled AST views (~50k renders/sec), AOT binaries via LLVM-23. |
| **Batteries included** | ORM, migrations, sessions, CSRF, JWT, RBAC, rate limiting, OpenAPI 3.1 docs, WebSocket, queues, events, mail, testing client — all built in. |
| **Pay only for what you use** | Five layered entrypoints. A micro-kernel API imports nothing it doesn't need; a full-stack app gets everything. Microservices are 100% opt-in. |

---

## 🚀 Quick Start

One command — install, configure, migrate, serve:

```bash
sh install.sh --serve
```

Or step by step (Spid3r `v1.5.6+` required; ensure `sqlite3` is available via OS library path or `SPID3R_SQLITE_PATH` — see [docs/LANGUAGE.md](docs/LANGUAGE.md#8-sqlite-shared-library-setup)):

```bash
cp .env.example .env
spid3r magic key:generate      # generate your APP_KEY
spid3r magic migrate           # run database migrations
spid3r magic serve             # → http://127.0.0.1:8000  (health probe: /health)
```

Your first app fits in a tweet:

```php
import "framework/Web";

let app = web();

app.get("/", fn(req) {
    return send_html("<h1>Hello, Spid3rWeb.</h1>");
});

app.listen(8000);
```

> [!TIP]
> **Zero-setup demos** — run these without opening a port or touching a config:
> ```bash
> SPID3R_DB_DRIVER=sqlite spid3r run examples/task-api/main.mt            # full MVC REST API
> SPID3R_DB_DRIVER=sqlite spid3r run examples/microservice-demo/main.mt   # monolith ↔ microservice toggle
> ```

---

## 🎢 The Feature Tour

Every snippet below is a real, runnable pattern — the whole tour is ~5 minutes.

### 🛣️ Routing

RESTful verbs, typed path parameters, groups, and middleware chains:

```php
app.get("/users/:id", fn(req) {
    return send_json({"id": req.int("id")});
});

// Attach middleware to any route — auth, roles, scopes, rate limiting
app.get("/reports", fn(req) {
    return send_text("Monthly report");
}).middleware(["auth", "role:admin", "throttle:60,60"]);

// Group routes under a shared prefix + middleware
app.group({"prefix": "/admin", "middleware": ["auth"]}, fn(admin) {
    admin.get("/stats", fn(req) {
        return send_json({"uptime": "99.99%"});
    });
});
```

### 🗄️ Database & the ORM

Define a model in **one line**. Schema, migrations, and queries stay fluent:

```php
// One line. Fillable = mass-assignment safe by design.
let Task = model("tasks", {
    "fillable": ["title", "done", "priority"],
    "casts": {"done": "bool", "priority": "int"}
});

// Schema — fluent, timestamped, database-agnostic
schema().create("tasks", t => {
    t.id();
    t.string("title");
    t.integer("done").default(0);
    t.timestamps();
});

// Queries read like sentences
Task.create({"title": "Ship v2.0", "priority": 5, "done": false});
Task.find_or_fail(req.int("id"), "No task with that id.");
Task.orderBy("priority", "DESC").paginate(req.page(), req.per_page(10));
Post.cursor_paginate(req.query("cursor"), req.per_page(20));   // keyset pagination

// Power tools: bulk insert (~200k rows/sec), upsert, query caching, eager loading
Task.insertMany(rows);
Post.where("published", "=", true).cache(60).with("author").get();
```

### ✅ Validation

Declarative rules that fail loudly with per-field errors — never silently:

```php
let data = req.validate_or_fail({
    "title":    "required|min:3|max:200",
    "priority": "nullable|integer|between:1,9"
});
```

### 🔐 Authentication & Authorization

Cookie sessions with automatic CSRF tokens, or stateless JWT — both in a few lines:

```php
// Session login: Argon2id verification, transparent hash upgrades,
// a 192-bit CSPRNG session token and per-session CSRF token — all automatic.
app.post("/login", fn(req) {
    let data = req.validate_or_fail({"email": "required|email", "password": "required"});
    if Auth.attempt(data["email"], data["password"]) {
        return redirect_to("/dashboard");
    }
    return send_json({"error": "Invalid credentials"}, 401);
});

// Stateless JWT for APIs (HS256, signed, expirable)
let token = Auth.jwt(user, 3600);

// Protect routes — roles and scopes chain naturally
app.post("/posts", fn(req) { /* ... */ })
    .middleware(["auth", "role:editor", "scope:posts:write"]);
```

### 🧅 Middleware

Pre-compiled onion layers — request in, response out, zero overhead per hop:

```php
// Built-in: request_id, etag, timing, throttle, auth, csrf, static …
app.get("/api/tasks", fn(req) { /* ... */ })
    .middleware(["request_id", "etag", "timing", "throttle:10,60"]);

// Generate your own Onion middleware:
//   spid3r magic make:middleware EnsureTeamMember
```

### 🎨 Views — SpiderBD v3

Compiled AST templates: single-pass, XSS-escaped by default, ~50k renders/sec:

```html
<!-- resources/views/tasks.bd.html -->
<h1>{{ title }}</h1>                <!-- auto-escaped, always -->

@if user.role == "admin"
    <a href="/admin">Dashboard</a>
@endif

@foreach tasks as task
    <li>{{ task.title }} ({{ loop.count }}/{{ loop.total }})</li>
@endforeach

<form method="POST" action="/tasks">
    @csrf
    <input name="title">
</form>
```

```php
views().share("app_title", "Spid3rWeb");           // globals for every view
let html = views().render("tasks", {"tasks": page.items});
return send_html(html);
```

### 🌐 REST API Toolkit

Versioned APIs, resource transformers, and automatic OpenAPI 3.1 documentation:

```php
import "framework/Api";

let app = api_app();
let Post = model("posts", {"fillable": ["title", "body", "published"], "casts": {"published": "bool"}});

app.api("v1", fn(api) {
    api.get("/posts", fn(req) {
        return api_ok(Post.cursor_paginate(req.query("cursor"), req.per_page(20)));
    }).summary("List posts").tags(["Posts"]);

    api.post("/posts", fn(req) {
        let data = req.validate_or_fail({"title": "required|min:3", "body": "required|min:10"});
        return api_created(Post.create(data).to_map());
    }).middleware(["auth", "role:editor", "throttle:60,60"]);
});

// Interactive docs, generated for free at /api/docs
enable_openapi(app, "/api/openapi.json", "/api/docs", {"title": "Blog API", "version": "2.0.0"});
app.listen(8000);
```

### 🧩 Microservices — 100% Opt-In

Start as a monolith. Split when you're ready. **No rewrites** — the same code runs in-process or over HMAC-signed HTTP RPC:

```php
import "framework/Microservice";

let svc = service("orders", {
    "version": "2.0.0",
    "port": 8002,
    "auth": "hmac",
    "discovery": {"users": env("SERVICE_USERS_URL").unwrap_or("http://127.0.0.1:8001")}
});

svc.post("/api/v1/orders", fn(req) {
    let user = svc.call_rpc("users", "get_profile", {"id": req.int("user_id")}, req);
    svc.publish("order.created", {"user_id": user["id"]});
    return api_created({"customer": user["name"]});
});

svc.listen();   // auto-serves /health/live, /health/ready, /metrics
```

### 🧪 Testing You'll Actually Enjoy

An in-memory `TestClient` with chainable, readable assertions — no network, no flakiness:

```php
let client = app.test_client();

client.post_json("/api/tasks", {"title": "Ship Spid3rWeb 2.0", "priority": "5"})
    .assert_created()
    .assert_json_path("data.title", "Ship Spid3rWeb 2.0")
    .assert_json_path("data.priority", 5);

client.get("/api/tasks").assert_ok().assert_json_path("meta.total", 1);
client.get("/api/tasks/999").assert_not_found();
client.post_json("/api/tasks", {}).assert_unprocessable();
```

Run everything with `spid3r magic test` — 30 automated suites keep the framework honest.

---

## 💰 Pay Only For What You Use

Five entrypoint barrels. Import the smallest one your app needs:

| Import Barrel | Purpose | What You Pay |
|---|---|---|
| `framework/Core` | Micro-kernel: `core_app`, Router, lazy Request/Response, Middleware | Minimal — no DB, views, mail, or queues |
| `framework/Api` | REST APIs: `api_app`, versioning, RBAC/scopes/API keys, `Gate`, OpenAPI 3.1 | Slim JSON stack |
| `framework/Mvc` | MVC apps: `mvc_app`, controllers, ORM, SpiderBD v3, sessions, CSRF | MVC web stack |
| `framework/Microservice` | Microservices: `service`, discovery, HMAC auth, ModuleBus, MessageBus, probes | Opt-in only — monoliths pay **zero** |
| `framework/Web` | Full-stack & v1-compatible barrel | Everything |

---

## ⚡ Performance

Measured on the Spid3r v1.5.6 VM, all perf gates green (`spid3r magic bench --gate`):

| Benchmark | Throughput |
|---|---:|
| Route matching (200 routes) | ~250,000 ops/sec |
| ModuleBus local calls | ~312,500 calls/sec |
| JSON round-trip | 1,000,000 ops/sec |
| Query compilation | ~65,000 ops/sec |
| SpiderBD view render | ~50,000 renders/sec |
| `insertMany` (SQLite) | ~200,000 rows/sec |
| Full app lifecycle (`GET /health`) | ~41,600 req/sec |

Full methodology and AOT (LLVM-23) numbers: [`benchmarks/RESULTS.md`](benchmarks/RESULTS.md).

---

## 🪄 The Magic CLI

One command for every stage of your workflow:

```bash
# ─── Serve, build & document ───────────────────────────────
spid3r magic serve                      # HTTP/HTTPS server (--port/--watch/--tls)
spid3r magic build --release --bundle   # Native LLVM-23 AOT binary + assets
spid3r magic build --bytecode-only      # Compiled .matrixc bytecode
spid3r magic docs                       # API docs (docs/build/api.html, --json)
spid3r magic bench [--gate]             # Micro-benchmarks + performance gates

# ─── Verify, health & hygiene ──────────────────────────────
spid3r magic test                       # 30 suites (--filter/--differential)
spid3r magic doctor [--fix] [--strict]  # Runtime, perms, APP_KEY, ini & DB check
spid3r magic config:check               # Validate every config/*.mt file
spid3r magic lint                       # Static checks
spid3r magic fmt [--check]              # Format / verify formatting
spid3r magic route:list                 # All registered routes and names

# ─── Generators (scaffolding in .mt) ───────────────────────
spid3r magic make:controller <Name>     # MVC controller
spid3r magic make:model <Name> [-m]     # Model repository (+ optional migration)
spid3r magic make:middleware <Name>     # Onion HTTP middleware
spid3r magic make:policy <Name>         # Authorization policy gate
spid3r magic make:module <Name>         # Modular-monolith domain (splittable)
spid3r magic make:service <name>        # Standalone microservice in services/<name>/
spid3r magic make:provider <Name>       # Service provider
spid3r magic make:request <Name>        # Validation request class
spid3r magic make:resource <Name>       # REST resource transformer
spid3r magic make:command <Name>        # Console command
spid3r magic make:seeder <Name>         # Database seeder
spid3r magic make:test <name>           # TestClient test suite
spid3r magic make:migration <name>      # Timestamped migration (--fn for up/down)
```

---

## 🏗️ Project Structure

```text
spid3r_web/
├── app/                  # Your application code (controllers, models, jobs)
├── bootstrap/            # App bootstrapping
├── config/               # 14 typed config namespaces (app, auth, database, http, …)
├── database/             # Migrations & seeders
├── framework/            # The framework — 16 subsystems behind 5 barrels
│   ├── Core.mt           #   Layer 0: micro-kernel
│   ├── Mvc.mt / Api.mt   #   Layer 1A / 1B
│   ├── Microservice.mt   #   Layer 1C (opt-in)
│   ├── Web.mt            #   Full-stack compat barrel
│   └── Http/ Database/ Auth/ Session/ …
├── public/               # Web entrypoint & static assets
├── resources/views/      # SpiderBD v3 templates (*.bd.html)
├── routes/               # Route definitions
├── storage/              # Logs, uploads, caches
├── tests/                # 33 TestClient & stress suites (tests/run_all.mt)
├── benchmarks/           # Micro-benchmarks + perf gates (bench.mt, RESULTS.md)
├── examples/             # Runnable, zero-setup demos
├── tools/                # Dev tooling
└── server.mt  magic      # Entrypoints (server + Magic CLI)
```

---

## 📚 Documentation

| Document | What's Inside |
|---|---|
| [docs/GUIDE.md](docs/GUIDE.md) | End-to-end developer guide (routing, DB transactions, auth, JWT, views, APIs) |
| [docs/LANGUAGE.md](docs/LANGUAGE.md) | Spid3r v1.5.6 language quick reference, idioms & SQLite setup |
| [AGENTS.md](AGENTS.md) | Coding standards, Spid3r language traps & verification gates |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Layered architecture, module map & request lifecycle |
| [docs/SECURITY.md](docs/SECURITY.md) | Threat model, CSRF, sessions, service HMAC & sandbox |
| [docs/DRIVERS.md](docs/DRIVERS.md) | SQLite, PostgreSQL & MySQL/MariaDB support matrix |
| [docs/DEPLOY.md](docs/DEPLOY.md) | AOT binaries, Docker, Nginx & Caddy deployment |
| [benchmarks/RESULTS.md](benchmarks/RESULTS.md) | VM & AOT benchmarks vs the v1.1.1 baseline |
| [examples/task-api/main.mt](examples/task-api/main.mt) | Runnable MVC API, end to end |
| [examples/microservice-demo/main.mt](examples/microservice-demo/main.mt) | Runnable monolith ↔ microservice toggle |

---

## 🤝 Contributing

Thank you for considering a contribution! The whole engineering constitution — architecture boundaries, language traps, and verification gates — lives in [AGENTS.md](AGENTS.md). Read it first, then:

1. Fork & create your branch
2. `spid3r magic lint && spid3r magic test` — keep all 33 suites green
3. `spid3r magic bench --gate` — never regress a performance floor
4. Open your pull request

---

## 📄 License

Spid3rWeb is open-sourced software licensed under the **[GPL-3.0-or-later](https://www.gnu.org/licenses/gpl-3.0.html)**.

---

<div align="center">
<sub>Built with Spid3r · Fast enough to feel instant · Simple enough to feel fun</sub>
</div>
