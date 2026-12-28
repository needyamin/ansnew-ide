// tests/test_v2_kernel_isolation.mt
// Phase 1 Verification: Multi-App Isolation, Zero-Exception Arity Dispatch,
// Pre-Compiled Middleware, Lazy Request/Response, Flat Config Cache, and Core Barrel.

import "framework/Core";
import "framework/Foundation/Config";

fn assert_eq(actual: any, expected: any, label: string) {
    if string(actual) != string(expected) {
        throw "FAIL [{label}]: expected '{expected}', got '{actual}'";
    }
}

fn test_multi_app_isolation() {
    let app_a = core_app({
        "name": "ServiceA"
    });
    let app_b = core_app({
        "name": "ServiceB"
    });

    app_a.get("/ping", fn(_req) {
        return api_ok({
            "service": "A"
        });
    });
    app_b.get("/ping", fn(_req) {
        return api_ok({
            "service": "B"
        });
    });
    app_a.get("/only-a", fn(_req) {
        return {
            "ok": true
        };
    });

    let ca = test_client(app_a);
    let cb = test_client(app_b);

    ca.get("/ping").assert_ok().assert_json_path("service", "A");
    cb.get("/ping").assert_ok().assert_json_path("service", "B");
    ca.get("/only-a").assert_ok();
    cb.get("/only-a").assert_not_found();
    println("  [PASS] test_multi_app_isolation");
}

fn test_arity_cached_and_explicit_2arg_dispatch() {
    let app = core_app();
    app.get("/one/:id", fn(req) {
        return {
            "id": req.int("id")
        };
    });
    app.post("/two", fn(req, res) {
        return res.status(201).json({
            "created": req.string("name")
        });
    });
    app.post2("/two-fast", fn(req, res) {
        return res.status(201).json({
            "fast": req.string("name")
        });
    });

    let c = test_client(app);
    // Repeated hits verify cached arity path
    let i = 0;
    while i < 5 {
        c.get("/one/42").assert_ok().assert_json_path("id", 42);
        c.post_json("/two", {
            "name": "alpha"
        }).assert_created().assert_json_path("created", "alpha");
        c.post_json("/two-fast", {
            "name": "beta"
        }).assert_created().assert_json_path("fast", "beta");
        i += 1;
    }
    println("  [PASS] test_arity_cached_and_explicit_2arg_dispatch");
}

fn test_precompiled_middleware_only_instantiated_once() {
    let app = core_app();
    let factory_calls = {
        "n": 0
    };
    app.middleware("counter", fn(args) {
        factory_calls["n"] = factory_calls["n"] + 1;
        let tag = "default";
        if args.len() > 0 {
            tag = string(args[0]);
        }
        return fn(req, next) {
            let res = next(req);
            res.header("x-mw-tag", tag);
            return res;
        };
    });
    app.get("/mw-test", fn(_req) {
        return api_ok({
            "ok": true
        });
    }).middleware("counter:fast");

    let c = test_client(app);
    c.get("/mw-test").assert_ok().assert_header("x-mw-tag", "fast");
    c.get("/mw-test").assert_ok().assert_header("x-mw-tag", "fast");
    c.get("/mw-test").assert_ok().assert_header("x-mw-tag", "fast");
    assert_eq(factory_calls["n"], 1, "middleware factory called once across 3 requests");
    println("  [PASS] test_precompiled_middleware_only_instantiated_once");
}

fn test_config_flat_cache_invalidation() {
    let before = Config.get("app.name", "");
    assert(string(before) != "", "config app.name present");
    Config.set("v2_test.nested.flag", 123);
    assert_eq(Config.get("v2_test.nested.flag", 0), 123, "cached get returns 123");
    Config.set("v2_test.nested.flag", 456);
    assert_eq(Config.get("v2_test.nested.flag", 0), 456, "cache invalidated on set");
    assert_eq(Config.get("v2_test.missing.key", "fb"), "fb", "missing key returns fallback");
    println("  [PASS] test_config_flat_cache_invalidation");
}

fn test_versioned_api_group_and_resource_options() {
    let app = core_app();
    app.api("v1", fn(api) {
        api.get("/items", fn(_req) {
            return api_ok({
                "items": [1, 2]
            });
        }).summary("List items").tags(["Items"]);
    });

    let c = test_client(app);
    c.get("/api/v1/items").assert_ok().assert_json_path("items.1", 2);

    let routes = app.router.routes();
    assert_eq(routes[0].meta["summary"], "List items", "route doc summary stored");
    assert_eq(routes[0].meta["version"], "v1", "route version meta stored");
    println("  [PASS] test_versioned_api_group_and_resource_options");
}

fn main() -> int {
    println("\n=== Running v2.0 Phase 1 Kernel & Isolation Suite ===");
    test_multi_app_isolation();
    test_arity_cached_and_explicit_2arg_dispatch();
    test_precompiled_middleware_only_instantiated_once();
    test_config_flat_cache_invalidation();
    test_versioned_api_group_and_resource_options();
    println("=== All Phase 1 Kernel Tests Passed! ===\n");
    return 0;
}
