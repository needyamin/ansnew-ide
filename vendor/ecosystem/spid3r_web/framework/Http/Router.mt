// framework/Http/Router.mt
// Spid3rWeb v2.0 High-Performance Pattern Router & Zero-Exception Dispatcher

import "framework/Http/RouteMatcher";

/// Registered route metadata binding an HTTP method, pre-parsed pattern, handler, middleware, docs, and cached arity.
public class RouteEntry {
    public let method;
    public let path;
    public let handler;
    public let middleware_list;
    public let compiled_mw;
    public let route_name;
    public let segments;
    public let seg_kinds;
    public let seg_names;
    public let is_static;
    public let has_wildcard;
    public let arity;  // 0 = auto-probe once, 1 = fn(req), 2 = fn(req, res)
    public let meta;  // OpenAPI / docs metadata (summary, description, tags, body, responses, version)
    private let router_ref;

    fn new (method: string, path: string, handler, router_ref = null, arity: int = 0) {
        self.method = string(method).upper();
        self.path = path;
        self.handler = handler;
        self.middleware_list = [];
        self.compiled_mw = null;
        self.route_name = "";
        self.router_ref = router_ref;
        self.segments = path.split("/");
        let parsed = parse_route_segments(self.segments);
        self.seg_kinds = parsed["kinds"];
        self.seg_names = parsed["names"];
        self.is_static = parsed["is_static"];
        self.has_wildcard = parsed["has_wildcard"];
        self.arity = arity;
        self.meta = {
        };
    }

    public fn middleware(self, mw: any) -> RouteEntry {
        if type_of(mw) == "list" {
            let i = 0;
            let n = mw.len();
            while i < n {
                self.middleware_list.push(mw[i]);
                i += 1;
            }
        } else {
            self.middleware_list.push(mw);
        }
        self.compiled_mw = null;
        return self;
    }

    public fn name(self, n: string) -> RouteEntry {
        if self.router_ref != null {
            self.router_ref.register_named_route(self, n);
        } else {
            self.route_name = n;
        }
        return self;
    }

    /// Attach OpenAPI / route documentation metadata (`summary`, `description`, `tags`, `body`, `query`, `responses`, `auth`).
    public fn doc(self, info: map) -> RouteEntry {
        if info != null and type_of(info) == "map" {
            for (k, v) in info {
                self.meta[string(k)] = v;
            }
        }
        return self;
    }

    public fn summary(self, text: string) -> RouteEntry {
        self.meta["summary"] = text;
        return self;
    }

    public fn tags(self, tag_list: list) -> RouteEntry {
        self.meta["tags"] = tag_list;
        return self;
    }
}

/// O(1) flat static and pre-parsed prefix-bucketed dynamic router with groups, resources, versioning, and mounting.
public class Router {
    private let routes_list;
    private let static_flat;
    private let dynamic_by_len;
    private let wildcard_routes;
    private let registered_methods;
    private let named_routes;
    private let group_prefix;
    private let group_name_prefix;
    private let group_middleware;
    private let group_meta;
    private let param_binders;
    public let has_binders;
    public let fallback_handler;

    public fn register_named_route(self, entry: RouteEntry, n: string) {
        if self.group_name_prefix != "" {
            entry.route_name = "{self.group_name_prefix}{n}";
        } else {
            entry.route_name = n;
        }
        if entry.route_name != "" {
            self.named_routes[entry.route_name] = entry;
        }
    }

    fn new () {
        self.clear();
    }

    public fn clear(self) -> Router {
        self.routes_list = [];
        self.static_flat = {
        };
        self.dynamic_by_len = {
        };
        self.wildcard_routes = {
        };
        self.registered_methods = {
        };
        self.named_routes = {
        };
        self.group_prefix = "";
        self.group_name_prefix = "";
        self.group_middleware = [];
        self.group_meta = {
        };
        self.param_binders = {
        };
        self.has_binders = false;
        self.fallback_handler = null;
        return self;
    }

    public fn bind(self, param: string, resolver: any) -> Router {
        self.param_binders[string(param)] = resolver;
        self.has_binders = true;
        return self;
    }

    public fn resolve_bindings(self, params: any) -> map {
        let bound = {
        };
        if not self.has_binders or params == null or type_of(params) != "map" {
            return bound;
        }
        for (k, v) in params {
            let pk = string(k);
            if self.param_binders.has(pk) {
                let resolver = self.param_binders[pk];
                bound[pk] = resolver(v);
            }
        }
        return bound;
    }

    public fn fallback(self, handler: any) -> Router {
        self.fallback_handler = handler;
        return self;
    }

    public fn match_any(self, methods: list, path: string, handler: any) -> RouteEntry {
        let entry = null;
        for m in methods {
            entry = self.add(m, path, handler);
        }
        return entry;
    }

    public fn any(self, path: string, handler: any) -> RouteEntry {
        return self.match_any(
            ["GET",
            "POST",
            "PUT",
            "PATCH",
            "DELETE",
            "OPTIONS"],
            path,
            handler
        );
    }

    public fn add(self, method: string, path: string, handler: any, arity: int = 0) -> RouteEntry {
        let m = string(method).upper();
        let full_path = self.group_prefix + path;
        if full_path.len() > 1 and full_path.ends_with("/") {
            full_path = full_path.slice(0, full_path.len() - 1);
        }
        if not full_path.starts_with("/") {
            full_path = "/{full_path}";
        }
        while full_path.contains("//") {
            full_path = full_path.replace("//", "/");
        }

        let entry = new RouteEntry(m, full_path, handler, self, arity);
        let gmw_len = self.group_middleware.len();
        if gmw_len > 0 {
            let gi = 0;
            while gi < gmw_len {
                entry.middleware(self.group_middleware[gi]);
                gi += 1;
            }
        }
        for (mk, mv) in self.group_meta {
            entry.meta[mk] = mv;
        }
        self.routes_list.push(entry);
        self.registered_methods[m] = true;

        if entry.is_static {
            let key = m + " " + full_path;
            if not self.static_flat.has(key) {
                self.static_flat[key] = entry;
            } elif env("APP_DEBUG").unwrap_or("").trim().lower() == "true" {
                println("[Router] Warning: duplicate static route ignored: {key}");
            }
        } elif entry.has_wildcard {
            if not self.wildcard_routes.has(m) {
                self.wildcard_routes[m] = [];
            }
            self.wildcard_routes[m].push(entry);
        } else {
            index_dynamic_route(self.dynamic_by_len, m, entry);
        }

        return entry;
    }

    public fn get(self, path: string, handler: any) -> RouteEntry {
        return self.add("GET", path, handler);
    }

    public fn post(self, path: string, handler: any) -> RouteEntry {
        return self.add("POST", path, handler);
    }

    public fn put(self, path: string, handler: any) -> RouteEntry {
        return self.add("PUT", path, handler);
    }

    public fn delete(self, path: string, handler: any) -> RouteEntry {
        return self.add("DELETE", path, handler);
    }

    public fn patch(self, path: string, handler: any) -> RouteEntry {
        return self.add("PATCH", path, handler);
    }

    public fn options(self, path: string, handler: any) -> RouteEntry {
        return self.add("OPTIONS", path, handler);
    }

    // Explicit 2-arg `(req, res)` registration — zero arity probe overhead
    public fn get2(self, path: string, handler: any) -> RouteEntry {
        return self.add("GET", path, handler, 2);
    }

    public fn post2(self, path: string, handler: any) -> RouteEntry {
        return self.add("POST", path, handler, 2);
    }

    public fn put2(self, path: string, handler: any) -> RouteEntry {
        return self.add("PUT", path, handler, 2);
    }

    public fn patch2(self, path: string, handler: any) -> RouteEntry {
        return self.add("PATCH", path, handler, 2);
    }

    public fn delete2(self, path: string, handler: any) -> RouteEntry {
        return self.add("DELETE", path, handler, 2);
    }

    // Register standard RESTful controller endpoints under `path`:
    // GET /, POST /, GET /:id, PUT /:id, PATCH /:id, DELETE /:id
    // Optional `opts` supports {"only": [...], "except": [...], "middleware": [...]}.
    public fn resource(self, path: string, controller: any, opts: any = null) -> Router {
        register_resource_routes(self, path, controller, opts);
        return self;
    }

    public fn mount(self, prefix: string, sub_router: Router) -> Router {
        let sub_routes = sub_router.routes();
        let i = 0;
        let n = sub_routes.len();
        while i < n {
            let r = sub_routes[i];
            let entry = self.add(r.method, prefix + r.path, r.handler, r.arity);
            for mw in r.middleware_list {
                entry.middleware(mw);
            }
            if r.route_name != "" {
                entry.name(r.route_name);
            }
            for (mk, mv) in r.meta {
                entry.meta[mk] = mv;
            }
            i += 1;
        }
        return self;
    }

    public fn group(self, options: map, callback: any) -> Router {
        let prev_prefix = self.group_prefix;
        let prev_name_prefix = self.group_name_prefix;
        let prev_mw = [];
        for m in self.group_middleware {
            prev_mw.push(m);
        }
        let prev_meta = {
        };
        for (mk, mv) in self.group_meta {
            prev_meta[mk] = mv;
        }

        if options.has("prefix") {
            let pfx = string(options["prefix"]);
            self.group_prefix = "{self.group_prefix}{pfx}";
        }
        if options.has("name") {
            let npfx = string(options["name"]);
            self.group_name_prefix = "{self.group_name_prefix}{npfx}";
        }
        if options.has("middleware") {
            let mw = options["middleware"];
            if type_of(mw) == "list" {
                for m in mw {
                    self.group_middleware.push(m);
                }
            } else {
                self.group_middleware.push(mw);
            }
        }
        if options.has("tags") {
            self.group_meta["tags"] = options["tags"];
        }
        if options.has("version") {
            self.group_meta["version"] = options["version"];
        }

        // Supports both `fn() { ... }` and `fn(r) { ... }` group callbacks.
        // Restores group prefix/middleware/meta in `finally` even if either throws.
        try {
            try {
                callback();
            } catch (cb_err) {
                let em = string(cb_err).lower();
                let is_arity = em.contains("arity mismatch")
                or (
                    (em.contains("expects ") or em.contains("expected ")) and em.contains("argument") and em.contains("got ")
                );
                if is_arity {
                    callback(self);
                } else {
                    throw cb_err;
                }
            }
        } finally {
            self.group_prefix = prev_prefix;
            self.group_name_prefix = prev_name_prefix;
            self.group_middleware = prev_mw;
            self.group_meta = prev_meta;
        }
        return self;
    }

    public fn url(self, name: string, params: any = null) -> string {
        let entry = null;
        if self.named_routes.has(name) {
            entry = self.named_routes[name];
        } else {
            for r in self.routes_list {
                if r.route_name == name {
                    entry = r;
                    break;
                }
            }
        }
        if entry == null {
            throw "Router: named route '{name}' is not defined";
        }
        return build_route_url(entry, name, params);
    }

    public fn match_route(self, method: string, request_path: string) -> any {
        let m = method;
        if m != "GET" and m != "POST" and m != "PUT" and m != "PATCH" and m != "DELETE" and m != "HEAD" and m != "OPTIONS" {
            m = string(m).upper();
        }
        let target_path = request_path;
        let plen = target_path.len();
        if plen > 1 and target_path.ends_with("/") {
            target_path = target_path.slice(0, plen - 1);
        }

        let matched = self.match_route_exact(m, target_path);
        if matched == null and m == "HEAD" {
            matched = self.match_route_exact("GET", target_path);
        }
        return matched;
    }

    private fn match_route_exact(self, m: string, target_path: string) {
        let skey = m + " " + target_path;
        if self.static_flat.has(skey) {
            return {
                "route": self.static_flat[skey], "params": {
                }
            };
        }

        let a_parts = null;

        if self.dynamic_by_len.has(m) {
            a_parts = target_path.split("/");
            let seg_key = string(a_parts.len());
            let m_dyn = self.dynamic_by_len[m];
            if m_dyn.has(seg_key) {
                let hit = match_dynamic_bucket(m_dyn[seg_key], a_parts);
                if hit != null {
                    return hit;
                }
            }
        }

        if self.wildcard_routes.has(m) {
            if a_parts == null {
                a_parts = target_path.split("/");
            }
            return match_wildcard_list(self.wildcard_routes[m], a_parts);
        }

        return null;
    }

    public fn allowed_methods(self, request_path: string) -> list {
        let target_path = request_path;
        if target_path.len() > 1 and target_path.ends_with("/") {
            target_path = target_path.slice(0, target_path.len() - 1);
        }
        return find_allowed_methods(
            self.registered_methods,
            self.static_flat,
            self.dynamic_by_len,
            self.wildcard_routes,
            target_path
        );
    }

    /// Zero-exception arity-cached dispatch for a `RouteEntry`.
    public fn dispatch_entry(self, entry: RouteEntry, req: any) -> any {
        let _ = self;
        return dispatch_route_entry(entry, req);
    }

    public fn dispatch(self, handler: any, req: any) -> any {
        let _ = self;
        try {
            return handler(req);
        } catch (e) {
            let em = string(e).lower();
            let is_arity = em.contains("arity mismatch")
            or (
                (em.contains("expects ") or em.contains("expected ")) and em.contains("argument") and em.contains("got ")
            );
            if is_arity {
                let res_obj = req.ensure_res();
                let out = handler(req, res_obj);
                if out == null {
                    return res_obj;
                }
                return out;
            }
            throw e;
        }
    }

    public fn routes(self) -> list {
        return self.routes_list;
    }
}

public let Route = new Router();

public fn route_url(name: string, params: any = null) -> string {
    return Route.url(name, params);
}
