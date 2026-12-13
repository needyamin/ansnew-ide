// framework/Mvc.mt
// Spid3rWeb v2.0 Clean MVC Barrel (Models + Views + Controllers + Sessions + CSRF)

import "framework/Foundation/Application";
import "framework/Http/Router";
import "framework/Http/Request";
import "framework/Http/Response";
import "framework/Http/Controller";
import "framework/Http/Middleware";
import "framework/Http/Validator";
import "framework/Http/HttpException";
import "framework/Database/DB";
import "framework/Database/Schema";
import "framework/Database/Model";
import "framework/Database/ModelRepository";
import "framework/View/BD";
import "framework/Auth/Auth";
import "framework/Auth/Hash";
import "framework/Cache/Cache";
import "framework/Foundation/Config";
import "framework/Testing/TestClient";

/// Create an isolated full MVC Application (static files + CSRF + Views + ORM enabled).
public fn mvc_app(base_path: string = ".", opts: any = null) -> Application {
    let cfg = {
        "isolated": true,
        "static_files": true,
        "csrf": true,
        "cors": true
    };
    if opts != null and type_of(opts) == "map" {
        for (k, v) in opts {
            cfg[string(k)] = v;
        }
    }
    return new Application(base_path, cfg);
}

public fn model(table_name: string, opts: map = {
}) -> ModelRepository {
    return new ModelRepository(table_name, opts);
}

public fn abort(status: int, message: string = "", errors: any = null) {
    abort_http(status, message, errors);
}

public fn render_view(view_name: string, data: any = null) -> Response {
    return view(view_name, data);
}

public fn views() -> BD {
    return global_bd;
}

public fn db(table: string = "") -> any {
    if table != "" {
        return DB.table(table);
    }
    return DB;
}
