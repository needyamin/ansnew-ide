// tests/test_v2_api_toolkit.mt
// Phase 4 Verification: REST API Toolkit, URI + Header API Versioning,
// RBAC / Scopes / API Keys / Policy Gate, OpenAPI 3.1 Generator, and Live HttpClient.

import "http";
import "framework/Api";
import "framework/Http/ApiVersioning";

fn assert_eq(actual: any, expected: any, label: string) {
    if string(actual) != string(expected) {
        throw "FAIL [{label}]: expected '{expected}', got '{actual}'";
    }
}

fn test_rest_verbs_versioning_and_rbac() {
    let app = api_app();
    app.use(new ApiVersionMiddleware("v1"));

    let store = {
        "1": {
            "id": 1, "name": "Alpha"
        }
    };

    app.api("v1", fn(api) {
        api.get("/items", fn(_req) {
            return api_ok({
                "version": "v1", "count": store.len()
            });
        }).doc({
            "summary": "List v1 items",
            "tags": ["Items"]
        });
        api.post("/items", fn(req) {
            let data = req.validate_or_fail({
                "name": "required|min:2"
            });
            store["2"] = {
                "id": 2, "name": data["name"]
            };
            return api_created(store["2"]);
        }).middleware(["auth", "role:admin"]).doc({
            "summary": "Create an item",
            "tags": ["Items"],
            "body": {
                "name": "required|string"
            }
        });
        api.put("/items/:id", fn(req) {
            let id = req.string("id");
            let data = req.validate_or_fail({
                "name": "required"
            });
            store[id] = {
                "id": int(id), "name": data["name"]
            };
            return api_ok(store[id]);
        }).middleware(["auth", "scope:items:write"]);
        api.patch("/items/:id", fn(req) {
            let id = req.string("id");
            let cur = store[id];
            cur["name"] = req.string("name", cur["name"]);
            return api_ok(cur);
        });
        api.delete("/items/:id", fn(_req) {
            return api_no_content();
        }).middleware("api_key:secret-key-999");
    });

    app.api("v2", fn(api) {
        api.get("/items", fn(_req) {
            return api_ok({
                "version": "v2", "count": store.len()
            });
        }).summary("List v2 items");
    });

    enable_openapi(app, "/api/openapi.json", "/api/docs", {
        "title": "Demo REST API", "version": "2.0.0"
    });

    let c = test_client(app);

    // 1. URI versioning & header negotiation
    c.get("/api/v1/items").assert_ok().assert_json_path("version", "v1").assert_header("x-api-version", "v1");
    c.get("/api/items").assert_ok().assert_json_path("version", "v1");
    c.get("/api/items", {
        "X-API-Version": "v2"
    }).assert_ok().assert_json_path("version", "v2").assert_header("x-api-version", "v2");

    // 2. Role authorization (401 guest, 403 non-admin, 201 admin)
    c.post_json("/api/v1/items", {
        "name": "Beta"
    }).assert_unauthorized();
    let user_c = test_client(app).acting_as({
        "id": 7, "role": "viewer"
    });
    user_c.post_json("/api/v1/items", {
        "name": "Beta"
    }).assert_forbidden();
    let admin_c = test_client(app).acting_as({
        "id": 1, "role": "admin", "scopes": ["items:write"]
    });
    admin_c.post_json("/api/v1/items", {
        "name": "Beta"
    }).assert_created().assert_json_path("name", "Beta");

    // 3. PUT (scope check), PATCH, DELETE (API key check)
    admin_c.put_json("/api/v1/items/2", {
        "name": "Beta2"
    }).assert_ok().assert_json_path("name", "Beta2");
    user_c.put_json("/api/v1/items/2", {
        "name": "Blocked"
    }).assert_forbidden();
    c.patch_json("/api/v1/items/2", {
        "name": "Beta3"
    }).assert_ok().assert_json_path("name", "Beta3");
    c.delete("/api/v1/items/2").assert_unauthorized();
    c.delete("/api/v1/items/2", {
        "X-API-Key": "secret-key-999"
    }).assert_no_content();

    // 4. Policy Gate
    let g = gate();
    g.clear();
    g.define("item.edit", fn(user, item) {
        return user["id"] == item["owner_id"];
    });
    assert(g.allows("item.edit", {
        "id": 5
    }, {
        "owner_id": 5
    }), "Gate allows owner");
    assert(g.denies("item.edit", {
        "id": 6
    }, {
        "owner_id": 5
    }), "Gate denies non-owner");

    // 5. Auto-generated OpenAPI 3.1 spec + docs UI
    let spec_res = c.get("/api/openapi.json").assert_ok();
    spec_res.assert_json_path("openapi", "3.1.0");
    spec_res.assert_json_path("info.title", "Demo REST API");
    let spec = spec_res.json();
    assert(spec["paths"].has("/api/v1/items"), "OpenAPI contains /api/v1/items");
    let id_path = "/api/v1/items/" + "{" + "id" + "}";
    assert(spec["paths"].has(id_path), "OpenAPI converted :id to path param");
    assert(
        spec["paths"]["/api/v1/items"]["post"].has("requestBody"),
        "OpenAPI inferred requestBody schema"
    );
    assert(
        spec["paths"]["/api/v1/items"]["post"].has("security"),
        "OpenAPI detected bearerAuth security"
    );

    c.get("/api/docs").assert_ok().assert_see("Demo REST API").assert_see("/api/openapi.json");
    println("  [PASS] test_rest_verbs_versioning_and_rbac");
}

fn test_live_http_client_against_loopback_server() {
    let app = api_app();
    app.get("/api/v1/echo/:name", fn(req) {
        return api_ok({
            "hello": req.param("name"),
            "q": req.query("lang", "en"),
            "auth": req.header("authorization", "")
        });
    });
    app.post("/api/v1/sum", fn(req) {
        return api_created({
            "sum": req.int("a") + req.int("b")
        });
    });

    let lr = tcp_listen("127.0.0.1:0");
    assert(lr.is_ok(), "loopback tcp_listen succeeded");
    let listener = lr.unwrap();
    let addr = tcp_local_addr(listener).unwrap();
    let app_ref = app;

    let server_task = spawn fn() {
        return serve_listener(listener, fn(raw_req) {
            return app_ref.handle_request(raw_req);
        }, {
            "access_log": false, "keep_alive": false, "watch_signals": false
        }, 2);
    };

    let cli = http_client({
        "base_url": "http://{addr}",
        "bearer": "tok_xyz",
        "retries": 1
    });

    let r1 = cli.get("/api/v1/echo/spid3r", {
        "lang": "mt"
    });
    assert(r1.ok(), "HttpClient GET returned 2xx");
    let j1 = r1.json();
    assert_eq(j1["hello"], "spid3r", "HttpClient path param echoed");
    assert_eq(j1["q"], "mt", "HttpClient query param encoded");
    assert_eq(j1["auth"], "Bearer tok_xyz", "HttpClient bearer header sent");

    let r2 = cli.post("/api/v1/sum", {
        "a": 17, "b": 25
    });
    assert_eq(r2.status, 201, "HttpClient POST returned 201");
    assert_eq(r2.json()["sum"], 42, "HttpClient JSON POST parsed");

    let _ = server_task.join();
    tcp_close(listener);
    println("  [PASS] test_live_http_client_against_loopback_server");
}

fn main() -> int {
    env_set("APP_ENV", "testing");
    env_set("APP_KEY", "test_v2_api_toolkit_secret_key_32bytes");
    println("\n=== Running v2.0 Phase 4 REST API & HTTP Client Suite ===");
    test_rest_verbs_versioning_and_rbac();
    test_live_http_client_against_loopback_server();
    println("=== All Phase 4 API Toolkit Tests Passed! ===\n");
    return 0;
}
