// framework/Api.mt
// Spid3rWeb v2.0 REST API Barrel
//
// Everything needed for blazing-fast JSON REST APIs in a single import:
// isolated Application, API versioning, Validation, Resources, JWT/RBAC/Scopes/API Keys,
// built-in HttpClient, and automatic OpenAPI 3.1 documentation — zero MVC view/mail/storage bloat.

import "framework/Foundation/Application";
import "framework/Http/Router";
import "framework/Http/Request";
import "framework/Http/Response";
import "framework/Http/Middleware";
import "framework/Http/Validator";
import "framework/Http/Resource";
import "framework/Http/HttpException";
import "framework/Http/Client";
import "framework/Http/Policy";
import "framework/Http/ApiVersioning";
import "framework/Http/OpenApi";
import "framework/Auth/Jwt";
import "framework/Testing/TestClient";

/// Create an isolated, zero-bloat JSON REST API Application with RBAC/Scope/API-Key/Versioning middleware pre-wired.
public fn api_app(opts: any = null) -> Application {
    let cfg = {
        "isolated": true,
        "static_files": false,
        "csrf": false,
        "cors": true
    };
    if opts != null and type_of(opts) == "map" {
        for (k, v) in opts {
            cfg[string(k)] = v;
        }
    }
    let app = new Application(".", cfg);
    app.middleware("role", fn(args) {
        return new RoleMiddleware(args);
    });
    app.middleware("scope", fn(args) {
        return new ScopeMiddleware(args);
    });
    app.middleware("api_key", fn(args) {
        if args.len() > 0 {
            return new ApiKeyMiddleware(args);
        }
        return new ApiKeyMiddleware();
    });
    app.middleware("api_version", fn(args) {
        let def_v = if args.len() > 0 {
            string(args[0])
        } else {
            "v1"
        };
        return new ApiVersionMiddleware(def_v);
    });
    return app;
}

public fn router() -> Router {
    return new Router();
}

public fn abort(status: int, message: string = "", errors: any = null) {
    abort_http(status, message, errors);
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

public fn http_client(opts: any = null) -> HttpClient {
    return new HttpClient(opts);
}

public fn jwt() -> JwtEngine {
    return Jwt;
}

public fn gate() -> PolicyGate {
    return Gate;
}

public fn openapi_spec(app: any, info: any = null) -> map {
    return generate_openapi_spec(app, info);
}

public fn enable_openapi(
    app: any,
    spec_path: string = "/api/openapi.json",
    docs_path: string = "/api/docs",
    info: any = null
) {
    mount_openapi(app, spec_path, docs_path, info);
}

public fn test_client(app: any) -> TestClient {
    return new TestClient(app);
}
