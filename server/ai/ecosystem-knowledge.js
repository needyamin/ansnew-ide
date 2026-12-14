/**
 * Official Spid3r language depth & framework reference for AI agents.
 *
 * Distilled from the official repositories and verified against `spid3r check`:
 *   - Language & Stdlib:  needyamin/spid3r (docs/ + examples/)
 *   - AppStudio v1.5.0:   needyamin/spid3r-studio (docs/ + examples/ + frameworks/studio/)
 *   - Spid3rWeb v2.0.0:   needyamin/spid3r_web (docs/ + examples/ + framework/)
 *
 * Designed for dual delivery:
 *   - Full delivery for 3rd-party Custom APIs and high-context (>=16K) models.
 *   - Context/query-selected delivery for compact local GGUF models so KV cache
 *     prefill stays fast while still giving exact OOP, type, AppStudio, or
 *     Spid3rWeb rules whenever relevant.
 */

export const DEEP_TYPES_AND_OOP_GUIDE = [
  'SPID3R DATA TYPES, OOP & COMPILER PRECISION (official spid3r docs/LANGUAGE_SPEC.md):',
  '- Primitives & values: `int` (64-bit signed, overflow throws), `float` (IEEE-754 f64), `bool` (`true`/`false`), `string` (immutable UTF-8; scalars copy by value, strings copy via atomic refcount, containers share references and `.clone()` deep-copies).',
  '- Strings: use double quotes `"..."` (multi-line allowed) or raw `r#"..."#` (no interpolation). Interpolation `"v={name}"` triggers ONLY when `{` is immediately followed by an identifier without spaces (`"{ x }"`, `"{{v}}"` stay literal). Never write single-quoted strings.',
  '- Containers & algebraic types: `list(1, 2)` / `[1, 2]` (`list<T>`), `vec(1, 2)` (`vec<T>`), `vector(list(1.0, 2.0))`, `map()` / `{"k": v}` (`map<K, V>`, UTF-8 exact keys, access `m["k"]`, check `m.has("k")`), `set()`, `bytes("hi")`, `tuple(1, "a")`, `ref(v)`, `mutex(v)`. Container type annotations are statically checked (`spid3r check`) and erased at runtime.',
  '- Option/Result & nullability: `some(v)` / `none`, `ok(v)` / `err(e)`, `.is_ok()` / `.is_err()` / `.is_some()` / `.is_none()` / `.unwrap()` / `.unwrap_or(d)`. Flow narrowing refines nullable `T?` inside `if x != null { … }` branches (`if x == null { return …; }` also narrows the remainder).',
  '- OOP, Abstract Classes, Interfaces & Enums:',
  '  * `abstract class Base { public abstract fn area(self) -> float; public fn kind(self) -> string { return "shape"; } }` cannot be instantiated directly with `new Base()`. Subclasses use `extends Base` (single inheritance) and implement abstract methods.',
  '  * `interface Named { fn name(self) -> string; }` implemented via `class User implements Named { … }`. Combine both as `class Admin extends User implements Audit, Named { … }`.',
  '  * Class members (`let` fields and `fn` methods) are `private` by default — EVEN when overriding a parent method or interface method. Mark externally called fields/methods `public`. There is NO `protected` keyword (parser error E1027).',
  '  * Constructors use `fn new(args) { super(parent_args); self.x = 1; }` and are invoked with `new ClassName(args)`. Parent methods are called via `super.method(args)`.',
  '  * Top-level functions accept positional or named arguments (`f(b: 2, a: 1)`), whereas class methods accept positional arguments only (passing `obj.m(a: 1)` is E1300).',
  '  * Algebraic enums: `enum Mode { All, Active, Range(int, int) }` checked exhaustively in `match(mode) { Mode.All => …, Mode.Range(a, b) => …, _ => … }`.',
  '- Truthiness & equality: Falsy values are `false`, `null`, `0`, `0.0`, `""`, `none`. Empty `[]`, `map()`, `set()`, `bytes()` are truthy! Always use `==` / `!=` (no `===`), `and` / `or` / `not`, and `+= 1` (no `++`/`--`). Mutable variables use `let` (never `let mut`).',
].join('\n');

export const APPSTUDIO_GUIDE = [
  'APPSTUDIO v1.5.0 FRAMEWORK GUIDE (needyamin/spid3r-studio):',
  '- Purpose: One `.mt` codebase compiles to 6 targets — Web/PWA (`spid3r.wasm`), Desktop (`tao` + WebView), Android (Gradle/Kotlin), iOS (`xtool`/SwiftPM), without Flutter/React/Electron.',
  '- Project structure: root `studio.json` manifest (`{"name", "bundleID", "version", "entry": "main.mt", "architecture": "mvc"}`), thin native bridge `main.mt`, MVC composition root `app.mt` (`public fn studio_app()`), and folders `config/`, `models/`, `repositories/`, `services/`, `controllers/`, `views/`, `components/`, `tests/`.',
  '- Core SDK imports (root-relative string paths — NEVER use `../` parent relative imports):',
  '  * `import "studio/App" as appkit;` — builder `appkit.App(name, bundleId, version).data_dir(...).page("Home", HomeView).handler("ev", ctrl.on_ev).boot(() => { … }).tab_pages([{"label": "Home", "icon": "&#9989;"}])`',
  '  * `import "studio/Components" as ui;` — declarative nodes: `ui.page(kids)`, `ui.navbar(title, right)`, `ui.column(kids, {"gap": 8})`, `ui.row(kids, {"gap": 10})`, `ui.form(kids, "submit_ev")`, `ui.input(placeholder, "change_ev", val, "text", {"flex": 1})`, `ui.button("Add", "click_ev")`, `ui.segmented(["All", "Active"], idx, "filter_ev")`, `ui.badge(...)`, `ui.empty(...)`, `ui.toast(...)`, `ui.confirm(...)`, `ui.spacer(8)`. Attribute/style props ALWAYS use string-keyed maps `{"gap": 8, "flex": 1}`.',
  '  * `import "studio/State" as state;` — reactive store: `state.get_or("key", default)`, `state.get_list("tasks")`, `state.set("key", val)`, `state.drop("key")`. Handlers receive event maps `fn on_ev(ev)` with `ev["value"]` or `ev["arg"]`.',
  '  * `import "studio/Storage" as storage;` — `storage.default_store()`, atomic JSON persistence, `storage.migrate(ver, fn)`.',
  '  * `import "studio/Store" as store_mod;` & `import "studio/Cache" as cache_mod;` — `Container()` DI (`c.bind("svc", di => ..., "singleton")`), `MemoryCache(cap, ttlMs)`.',
  '  * Also available: `studio/Router`, `studio/Theme`, `studio/I18n`, `studio/Http`, `studio/Validate`, `studio/Errors`, `studio/Bridge`.',
  '- Embedded client scripts/HTML/CSS inside `.mt`: use raw strings `r#"..."#` or multiline `"..."` without single-space identifier holes.',
  '- CLI workflow: `spid3r run studio.mt gui`, `spid3r run studio.mt new MyApp`, `spid3r run studio.mt check <app> --arch`, `spid3r run studio.mt dev <app> --target web`, `spid3r run studio.mt build <app> --target web|desktop|android|ios --release`, `spid3r run studio.mt test <app>`.',
].join('\n');

export const SPIDRWEB_GUIDE = [
  'SPID3RWEB v2.0 FRAMEWORK GUIDE (needyamin/spid3r_web):',
  '- Purpose: Zero-dependency MVC, REST API, and Microservice framework in `.mt` (controllers, ORM, SpiderBD v3 AST views, sessions/CSRF, JWT/RBAC, OpenAPI 3.1, WebSockets, TestClient).',
  '- Project layout: `app/Controllers/`, `app/Providers/`, `bootstrap/app.mt`, `config/`, `database/migrations/`, `resources/views/*.bd.html`, `routes/web.mt`, `routes/api.mt`, `spider.toml`, `magic`.',
  '- Pay-only-for-what-you-use import barrels:',
  '  * `import "framework/Core";` (`core_app`, Router, Middleware), `import "framework/Api";` (`api_app()`, `app.api("v1", ...)`, `api_ok`, `api_created`, `enable_openapi(...)`), `import "framework/Mvc";` (`mvc_app`), `import "framework/Microservice";` (`service("orders", {...})`, `call_rpc`, `publish`, `listen`), or `import "framework/Web";` (`web()` full-stack barrel).',
  '- Routing & Controllers:',
  '  * `let app = web(); app.get("/users/:id", req => send_json({"id": req.int("id")}));`',
  '  * Middleware & groups: `.middleware(["auth", "role:admin", "throttle:60,60"])`, `app.group({"prefix": "/admin", "middleware": ["auth"]}, fn(admin) { … });`',
  '  * Validation & responses: `let data = req.validate_or_fail({"title": "required|min:3", "priority": "nullable|integer|between:1,9"});`, `send_html(html)`, `send_json(map, status)`, `send_text(s)`, `res.status(201).json(payload)`, `redirect_to("/path")`. Health probe `/health` returns `200 OK`.',
  '- ORM, Schema & Concurrency:',
  '  * Models: `let Task = model("tasks", {"fillable": ["title", "done"], "casts": {"done": "bool"}});` (`Task.create({...})`, `Task.find_or_fail(id, msg)`, `Task.orderBy("priority", "DESC").paginate(req.page(), req.per_page(10))`, `.where(...).cache(60).get()`, `.to_map()`, `.delete()`).',
  '  * Schema & transactions: `schema().create("tasks", t => { t.id(); t.string("title"); t.integer("done").default(0); t.timestamps(); });`, `DB.transaction(fn() { … });`. Protect shared mutable state with `mutex(...)`.',
  '- SpiderBD v3 templates (`resources/views/*.bd.html`): auto-escaped `{{ title }}`, `@if user.role == "admin" ... @endif`, `@foreach items as item ... @endforeach`, `@csrf`, rendered with `views().render("tasks", {"tasks": rows})`.',
  '- Testing & Magic CLI: in-memory `let client = app.test_client();` (`client.post_json(...).assert_created().assert_json_path(...)`); commands `spid3r magic serve|migrate|seed|route:list|make:controller|make:model|make:middleware|test`.',
].join('\n');

const PROJECT_SIGNALS_TTL_MS = 10_000;
let workspaceSignalsCache = { root: null, at: 0, value: null };

/**
 * Detects whether a workspace/file/prompt targets AppStudio, Spid3rWeb, or OOP/types.
 * Uses bounded filesystem existence checks cached per workspace for 10s plus
 * lightweight lexical matching on the open file path, buffer, and instruction.
 */
export async function detectEcosystemSignals(
  workspaceRoot,
  { openPath = '', code = '', instruction = '' } = {},
  fsMod = null
) {
  let wsFlags = { hasAppStudio: false, hasSpid3rWeb: false };
  if (workspaceRoot) {
    const now = Date.now();
    if (
      workspaceSignalsCache.root === workspaceRoot &&
      workspaceSignalsCache.value &&
      now - workspaceSignalsCache.at < PROJECT_SIGNALS_TTL_MS
    ) {
      wsFlags = workspaceSignalsCache.value;
    } else if (fsMod) {
      const exists = async (rel) => {
        try {
          await fsMod.access( `${workspaceRoot}/${rel}`.replace(/\\/g, '/') );
          return true;
        } catch {
          return false;
        }
      };
      const [hasStudioJson, hasAppMt, hasSpiderToml, hasMagic, hasFwDir] = await Promise.all([
        exists('studio.json'),
        exists('app.mt'),
        exists('spider.toml'),
        exists('magic'),
        exists('framework/Web.mt'),
      ]);
      wsFlags = {
        hasAppStudio: hasStudioJson || hasAppMt,
        hasSpid3rWeb: hasSpiderToml || hasMagic || hasFwDir,
      };
      workspaceSignalsCache = { root: workspaceRoot, at: now, value: wsFlags };
    }
  }

  const p = String(openPath ?? '').toLowerCase();
  const c = String(code ?? '');
  const q = String(instruction ?? '').toLowerCase();

  const wantsAppStudio =
    wsFlags.hasAppStudio ||
    /(studio\.json|(?:^|[\\/])app\.mt$)/i.test(p) ||
    /import\s+["']studio\//.test(c) ||
    /studio_app|ui\.page|ui\.navbar|appstudio|spid3r[- ]studio|android|ios|desktop\s+app/i.test(`${c}\n${q}`);

  const wantsSpid3rWeb =
    wsFlags.hasSpid3rWeb ||
    /(\.bd\.html$|spider\.toml|(?:^|[\\/])routes[\\/]|(?:^|[\\/])controllers[\\/])/i.test(p) ||
    /import\s+["']framework\//.test(c) ||
    /\b(spid3rweb|spiderweb|spid3r_web|api_app|mvc_app|web\(\)|validate_or_fail|test_client|spiderbd|spid3r\s+magic)\b/i.test(
      `${c}\n${q}`
    );

  const wantsOopOrTypes =
    /\b(class|abstract|interface|extends|implements|enum|match|vec|option|result|oop|inheritance|polymorphism|generic|nullable|data\s*type|constructor)\b/i.test(
      `${c}\n${q}`
    );

  return {
    appStudio: wantsAppStudio,
    spid3rWeb: wantsSpid3rWeb,
    oopAndTypes: wantsOopOrTypes,
  };
}

/**
 * Formats the supplemental Spid3r OOP, AppStudio, and Spid3rWeb knowledge
 * sections appropriate for the active backend capacity and task context.
 */
export function selectEcosystemSections(
  signals,
  { includeAll = false, includeOop = true, maxChars = 7800 } = {}
) {
  const chosen = [];
  if (includeAll) {
    chosen.push(DEEP_TYPES_AND_OOP_GUIDE, APPSTUDIO_GUIDE, SPIDRWEB_GUIDE);
  } else {
    // Domain frameworks lead when detected so tight local model budgets never
    // crowd out AppStudio/Spid3rWeb rules (the core primer already covers base OOP).
    if (signals.appStudio) chosen.push(APPSTUDIO_GUIDE);
    if (signals.spid3rWeb) chosen.push(SPIDRWEB_GUIDE);
    if (includeOop || signals.oopAndTypes) chosen.push(DEEP_TYPES_AND_OOP_GUIDE);
  }
  if (!chosen.length) return '';

  let out = '';
  for (const section of chosen) {
    const next = out ? `${out}\n\n${section}` : section;
    if (next.length <= maxChars) {
      out = next;
    } else if (!out) {
      // Fit line-by-line rather than cutting mid-line.
      let clipped = '';
      for (const line of section.split('\n')) {
        if ((clipped ? clipped.length + 1 : 0) + line.length > maxChars) break;
        clipped += (clipped ? '\n' : '') + line;
      }
      out = clipped;
      break;
    } else {
      break;
    }
  }
  return out;
}

export function resetEcosystemSignalsCache() {
  workspaceSignalsCache = { root: null, at: 0, value: null };
}
