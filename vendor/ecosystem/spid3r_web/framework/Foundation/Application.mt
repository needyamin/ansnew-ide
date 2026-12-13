// framework/Foundation/Application.mt
// Spid3rWeb v2.0 High-Performance Application Kernel & HTTP Request Coordinator

import "framework/Http/Request";
import "framework/Http/RequestSecurity";
import "framework/Http/Response";
import "framework/Http/Router";
import "framework/Http/Middleware";
import "framework/Http/StaticFiles";
import "framework/Http/Csrf";
import "framework/Http/ErrorRenderer";
import "framework/Http/HttpException";
import "framework/Auth/Auth";
import "framework/Foundation/Container";
import "framework/Foundation/Config";
import "framework/Foundation/RuntimeVersion";
import "framework/Foundation/Server";
import "framework/Foundation/AppKernelHelpers";
import "framework/Events/Event";
import "framework/Testing/TestClient";

/// Core Spid3rWeb HTTP application kernel coordinating routing, pre-compiled middleware,
/// CSRF, static files, and service providers.
///
/// Pass `{"isolated": true}` (or use `core_app()` / `api_app()` / `service()`) for a
/// fully isolated Router instance that never touches the global `Route` facade.
public class Application {
    public let router;
    public let global_middleware;
    public let base_path;
    public let name;
    public let env;
    public let debug;
    public let middleware_registry;
    public let container;
    public let providers;
    public let serve_static_files;
    public let csrf_enabled;
    public let auto_json_cors;
    private let booted;
    // Boot-time config snapshots (avoid env()/Config.get() on every request)
    private let snap_cfg_ver;
    private let snap_is_prod;
    private let snap_session_cookie;
    private let snap_auto_hsts;
    private let snap_hsts_val;

    fn new (base_path: string = ".", opts: any = null) {
        self.base_path = base_path;
        let is_map = opts != null and type_of(opts) == "map";
        let isolated = is_map and opts.has("isolated") and opts["isolated"] == true;
        self.name = if is_map and opts.has("name") {
            string(opts["name"])
        } else {
            "Spid3rWeb"
        };
        self.serve_static_files = not (
            is_map and opts.has("static_files") and opts["static_files"] != true
        );
        self.csrf_enabled = not (is_map and opts.has("csrf") and opts["csrf"] != true);
        self.auto_json_cors = not (is_map and opts.has("cors") and opts["cors"] != true);
        self.router = if isolated {
            new Router()
        } else {
            Route
        };

        if self.auto_json_cors {
            self.global_middleware = [new CorsMiddleware()];
        } else {
            self.global_middleware = [];
        }

        self.env = resolve_app_env();
        self.debug = resolve_app_debug();
        self.container = new ServiceContainer();
        self.providers = [];
        self.booted = false;
        self.snap_cfg_ver = -1;
        self.snap_is_prod = false;
        self.snap_session_cookie = "spid3r_session";
        self.snap_auto_hsts = true;
        self.snap_hsts_val = "";

        let me = self;
        self.container.instance("app", me);
        self.container.singleton("router", fn(_c) {
            return me.router;
        });
        self.container.singleton("events", fn(_c) {
            return Event;
        });
        self.middleware_registry = build_default_middleware_registry();
    }

    /// Detach this Application from the global `Route` singleton and assign a fresh isolated Router.
    public fn isolate(self) -> Application {
        self.router = new Router();
        return self;
    }

    /// Attach a specific Router instance to this Application.
    public fn use_router(self, r: Router) -> Application {
        self.router = r;
        return self;
    }

    /// Toggle static file serving (disable in pure JSON API / microservice apps for zero static overhead).
    public fn serve_static(self, enabled: bool) -> Application {
        self.serve_static_files = enabled;
        return self;
    }

    /// Toggle cookie/origin CSRF checks (safe to disable for purely stateless token/HMAC microservices).
    public fn use_csrf(self, enabled: bool) -> Application {
        self.csrf_enabled = enabled;
        return self;
    }

    private fn refresh_config_snapshot(self) {
        let cur_ver = Config.version;
        if self.snap_cfg_ver == cur_ver {
            return;
        }
        self.snap_cfg_ver = cur_ver;
        self.snap_is_prod = is_production();
        self.snap_session_cookie = string(Config.get("session.cookie", "spid3r_session"));
        self.snap_auto_hsts = Config.get("security.hsts.auto_production_tls", true) == true;
        if self.snap_is_prod and self.snap_auto_hsts {
            self.snap_hsts_val = hsts_header_value();
        }
    }

    // ------------------------------------------------------------------------
    // Express / Fastify-Style Direct Routing Helpers
    // ------------------------------------------------------------------------

    public fn get(self, path: string, handler: any) -> RouteEntry {
        return self.router.get(path, handler);
    }

    public fn post(self, path: string, handler: any) -> RouteEntry {
        return self.router.post(path, handler);
    }

    public fn put(self, path: string, handler: any) -> RouteEntry {
        return self.router.put(path, handler);
    }

    public fn patch(self, path: string, handler: any) -> RouteEntry {
        return self.router.patch(path, handler);
    }

    public fn delete(self, path: string, handler: any) -> RouteEntry {
        return self.router.delete(path, handler);
    }

    public fn options(self, path: string, handler: any) -> RouteEntry {
        return self.router.options(path, handler);
    }

    public fn get2(self, path: string, handler: any) -> RouteEntry {
        return self.router.get2(path, handler);
    }

    public fn post2(self, path: string, handler: any) -> RouteEntry {
        return self.router.post2(path, handler);
    }

    public fn put2(self, path: string, handler: any) -> RouteEntry {
        return self.router.put2(path, handler);
    }

    public fn patch2(self, path: string, handler: any) -> RouteEntry {
        return self.router.patch2(path, handler);
    }

    public fn delete2(self, path: string, handler: any) -> RouteEntry {
        return self.router.delete2(path, handler);
    }

    public fn any(self, path: string, handler: any) -> RouteEntry {
        return self.router.any(path, handler);
    }

    public fn match_any(self, methods: list, path: string, handler: any) -> RouteEntry {
        return self.router.match_any(methods, path, handler);
    }

    public fn group(self, options: map, callback: any) -> Router {
        return self.router.group(options, callback);
    }

    /// Define a versioned REST API group (`app.api("v1", fn(api) { ... })`) mounted at `/api/<version>`.
    public fn api(self, version: string, callback: any, extra_opts: any = null) -> Router {
        let v = string(version).trim();
        let pfx = "/api";
        if v != "" {
            if v.starts_with("/") {
                pfx = "/api{v}";
            } else {
                pfx = "/api/{v}";
            }
        }
        let opts = {
            "prefix": pfx, "version": v
        };
        if extra_opts != null and type_of(extra_opts) == "map" {
            for (k, val) in extra_opts {
                opts[string(k)] = val;
            }
        }
        return self.router.group(opts, callback);
    }

    public fn resource(self, path: string, controller: any, opts: any = null) -> Router {
        return self.router.resource(path, controller, opts);
    }

    public fn bind(self, param: string, resolver: any) -> Application {
        self.router.bind(param, resolver);
        return self;
    }

    public fn fallback(self, handler: any) -> Router {
        return self.router.fallback(handler);
    }

    public fn mount(self, prefix: string, sub_router: Router) -> Application {
        self.router.mount(prefix, sub_router);
        return self;
    }

    public fn test_client(self) -> TestClient {
        return new TestClient(self);
    }

    public fn middleware(self, name: string, factory: any) -> Application {
        self.middleware_registry[string(name).trim().lower()] = factory;
        // Invalidate compiled middleware caches on existing routes
        for r in self.router.routes() {
            r.compiled_mw = null;
        }
        return self;
    }

    // ------------------------------------------------------------------------
    // Service Provider Lifecycle & Route Middleware Pre-Compilation
    // ------------------------------------------------------------------------

    public fn register(self, provider: any) -> Application {
        provider.register(self.container);
        self.providers.push(provider);
        return self;
    }

    public fn boot(self) -> Application {
        if self.booted {
            return self;
        }
        // NOTE: `for x in list` iterates over COPIES in Spid3r — boot by index.
        let i = 0;
        let count = self.providers.len();
        while i < count {
            self.providers[i].boot(self.container);
            i += 1;
        }
        self.booted = true;
        self.refresh_config_snapshot();
        Event.dispatch("app.booted", self);
        return self;
    }

    public fn use(self, mw: any) -> Application {
        self.global_middleware.push(mw);
        return self;
    }

    // ------------------------------------------------------------------------
    // HTTP Request Handler (Hot Path)
    // ------------------------------------------------------------------------

    private fn dispatch_matched_route(self, r: Request, match_result: any) -> any {
        if match_result == null {
            if self.serve_static_files and (r.method == "GET" or r.method == "HEAD") and is_root_static_file(r.path) {
                let root_static = try_serve_static(r.path, r, self.debug);
                if root_static != null {
                    return root_static;
                }
            }
            if r.path == "/favicon.ico" {
                let icon = response("", 204);
                icon.headers["content-type"] = "image/x-icon";
                return icon;
            }
            let allowed = self.router.allowed_methods(r.path);
            if allowed.len() > 0 {
                return text_405(allowed.join(", "));
            }
            if self.router.fallback_handler != null {
                let fb_res = self.router.fallback_handler(r);
                return coerce_app_output(fb_res);
            }
            return ErrorRenderer.not_found(r);
        }

        let route_entry = match_result["route"];
        r.params = match_result["params"];
        if self.router.has_binders {
            r.bound_params = self.router.resolve_bindings(r.params);
        }

        // Pre-compile route middleware list once per RouteEntry (zero per-request parsing!)
        let mw_instances = route_entry.compiled_mw;
        if mw_instances == null {
            if route_entry.middleware_list.len() == 0 {
                mw_instances = [];
            } else {
                mw_instances = resolve_app_middleware(
                    self.middleware_registry,
                    route_entry.middleware_list
                );
            }
            route_entry.compiled_mw = mw_instances;
        }

        // Zero-allocation fast path when a route has no route-level middleware
        if mw_instances.len() == 0 {
            try {
                let raw_out = self.router.dispatch_entry(route_entry, r);
                return coerce_app_output(raw_out);
            } catch (e) {
                if is_http_exception(e) {
                    return ErrorRenderer.http_error(r, e);
                }
                return ErrorRenderer.server_error(r, e);
            }
        }

        let route_pipeline = new Pipeline();
        route_pipeline.send(r).through(mw_instances);
        let me = self;
        return route_pipeline.then(fn(inner_req) {
            try {
                let raw_out = me.router.dispatch_entry(route_entry, inner_req);
                return coerce_app_output(raw_out);
            } catch (e) {
                if is_http_exception(e) {
                    return ErrorRenderer.http_error(inner_req, e);
                }
                return ErrorRenderer.server_error(inner_req, e);
            }
        });
    }

    public fn handle_request(self, raw_req: any) -> map {
        if not self.booted {
            self.boot();
        }
        if self.snap_cfg_ver != Config.version {
            self.refresh_config_snapshot();
        }

        let req = new Request();
        req.app = self;
        try {
            if raw_req != null {
                req.init_from_raw(raw_req, self.snap_session_cookie);
            }
        } catch (parse_err) {
            if is_http_exception(parse_err) {
                return self.finalize_http_response(
                    req,
                    ErrorRenderer.http_error(req, parse_err)
                );
            }
            return ErrorRenderer.server_error(req, parse_err);
        }

        let max_b = int(req_cfg_snapshot()["max_body_bytes"]);
        if max_b > 0 and len(req.body) > max_b {
            return self.finalize_http_response(
                req,
                ErrorRenderer.http_error(req, make_http_exception(413, "Payload Too Large"))
            );
        }

        let m = req.method;
        if self.serve_static_files and (m == "GET" or m == "HEAD") and is_static_prefix(req.path) {
            let static_res = try_serve_static(req.path, req, self.debug);
            if static_res != null {
                return static_res.to_http();
            }
            if is_unsafe_path(req.path) {
                return ErrorRenderer.not_found(req);
            }
        }

        let is_mut = m == "POST" or m == "PUT" or m == "PATCH" or m == "DELETE";
        if self.csrf_enabled and is_mut {
            let origin = req.header("origin", "");
            if origin != "" and not is_same_origin(req, origin) {
                let plain = response("403 Forbidden — cross-origin request rejected", 403);
                plain.headers["content-type"] = "text/plain";
                return plain.to_http();
            }
        }

        let has_global_mw = self.global_middleware.len() > 0;
        let fast_match = if has_global_mw {
            null
        } else {
            self.router.match_route(m, req.path)
        };
        if not has_global_mw and fast_match == null and self.router.fallback_handler == null {
            return self.finalize_http_response(
                req,
                normalize_app_response(
                    self.dispatch_matched_route(req, null),
                    self.auto_json_cors
                )
            );
        }

        let auth = new AuthManager();
        req.auth = auth;
        if req.session_id != "" {
            auth.authenticate_token(req.session_id);
            if auth.check() {
                req.user_data = auth.user();
            }
        }
        if self.csrf_enabled and is_mut and not csrf_valid(req) {
            return ErrorRenderer.csrf_timeout(req);
        }

        let final_response = null;
        try {
            if not has_global_mw {
                final_response = self.dispatch_matched_route(req, fast_match);
            } else {
                let global_pipeline = new Pipeline();
                let me = self;
                final_response = global_pipeline.send(req).through(self.global_middleware).then(fn(r) {
                    let match_result = me.router.match_route(r.method, r.path);
                    return me.dispatch_matched_route(r, match_result);
                });
            }
        } catch (e) {
            if is_http_exception(e) {
                return ErrorRenderer.http_error(req, e);
            }
            return ErrorRenderer.server_error(req, e);
        }

        if final_response == null {
            let empty = response("", 200);
            empty.headers["content-type"] = "text/plain";
            return self.finalize_http_response(req, empty.to_http());
        }

        return self.finalize_http_response(
            req,
            normalize_app_response(final_response, self.auto_json_cors)
        );
    }

    fn finalize_http_response(self, req: Request, http_map: map) -> map {
        return finalize_app_http_response(
            req,
            http_map,
            self.snap_is_prod,
            self.snap_auto_hsts,
            self.snap_hsts_val
        );
    }

    public fn check_production_ready(self) {
        let _ = self;
        assert_app_key_configured();
        assert_min_runtime_version();
    }

    public fn listen(self, port: int = 8000, host: string = "", server_opts: any = null) {
        listen_http(self, port, host, server_opts);
    }

    public fn listen_tls(
        self,
        port: int,
        cert_path: string,
        key_path: string,
        host: string = "",
        server_opts: any = null
    ) {
        listen_https(self, port, cert_path, key_path, host, server_opts);
    }
}
