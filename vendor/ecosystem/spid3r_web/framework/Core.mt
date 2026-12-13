// framework/Core.mt
// Spid3rWeb v2.0 Lightweight Micro-Kernel Barrel
//
// Zero-bloat entry point for ultra-fast services, gateways, and minimal apps.
// Does NOT import Mail, Queue, Storage, Views, ORM, or Schema.

import "framework/Foundation/Application";
import "framework/Http/Router";
import "framework/Http/Request";
import "framework/Http/Response";
import "framework/Http/Middleware";
import "framework/Http/HttpException";
import "framework/Testing/TestClient";

/// Create a fast, isolated micro-kernel Application (own Router, static files & CSRF off by default).
public fn core_app(opts: any = null) -> Application {
    let cfg = {
        "isolated": true,
        "static_files": false,
        "csrf": false,
        "cors": false
    };
    if opts != null and type_of(opts) == "map" {
        for (k, v) in opts {
            cfg[string(k)] = v;
        }
    }
    return new Application(".", cfg);
}

/// Create an isolated Router instance.
public fn router() -> Router {
    return new Router();
}

/// Abort the current request with a typed HTTP status code and optional errors.
public fn abort(status: int, message: string = "", errors: any = null) {
    abort_http(status, message, errors);
}

/// Create an in-memory TestClient for `app`.
public fn test_client(app: any) -> TestClient {
    return new TestClient(app);
}

public fn send_json(data: any, status: int = 200) -> Response {
    return json(data, status);
}

public fn send_html(content: string, status: int = 200) -> Response {
    return html(content, status);
}

public fn send_text(content: string, status: int = 200) -> Response {
    return text(content, status);
}

public fn redirect_to(url: string, status: int = 302) -> Response {
    return redirect(url, status);
}

public fn api_ok(data: any, meta: any = null) -> Response {
    return make_api_ok(data, meta);
}

public fn api_created(data: any) -> Response {
    return make_api_created(data);
}

public fn api_no_content() -> Response {
    return make_api_no_content();
}

public fn api_error(message: string, status: int = 400, errors: any = null, code: string = "") -> Response {
    return make_api_error(message, status, errors, code);
}

/// Check whether `val` is a `Response` instance (Spid3r v1.5.6 `type_of` safe).
public fn is_response(val: any) -> bool {
    return is_response_value(val);
}

/// Safe map lookup with fallback value.
public fn map_get(m: any, key: string, default_val: any = null) -> any {
    return safe_map_get(m, key, default_val);
}
