// tests/test_v2_microservices.mt
// Phase 5 Verification: Microservice App, Health/Readiness/Metrics Probes,
// HMAC & JWT ServiceAuth (+ Replay Rejection), ServiceRegistry (Static/Env/DNS/Heartbeat),
// ModuleBus (Zero-Rewrite Monolith <-> Remote HTTP RPC), and MessageBus Pub/Sub + Idempotency.

import "http";
import "framework/Microservice";
import "framework/Microservice/ServiceAuth";

fn assert_eq(actual: any, expected: any, label: string) {
    if string(actual) != string(expected) {
        throw "FAIL [{label}]: expected '{expected}', got '{actual}'";
    }
}

fn test_health_readiness_and_metrics_probes() {
    let db_up = {
        "ok": true
    };
    let svc = service("billing", {
        "version": "2.1.0",
        "auth": "hmac",
        "secret": "svc_shared_secret_32bytes_minimum",
        "readiness": {
            "database": fn() {
                return db_up["ok"];
            }
        }
    });
    svc.get("/api/v1/ping", fn(_req) {
        return api_ok({
            "pong": true
        });
    });

    let c = svc.test_client();
    c.get("/health/live").assert_ok().assert_json_path("service", "billing").assert_json_path("status", "alive");
    c.get("/health/ready").assert_ok().assert_json_path("status", "ready").assert_json_path("checks.database.status", "ok");

    // Flip readiness probe to false -> /health/ready returns 503 degraded while /health/live stays 200
    db_up["ok"] = false;
    c.get("/health/ready").assert_status(503).assert_json_path("status", "degraded");
    c.get("/health/live").assert_ok();

    c.get("/api/v1/ping").assert_ok().assert_header("x-service-name", "billing").assert_header("x-request-id");
    let m = c.get("/metrics").assert_ok().json();
    assert(int(m["requests_total"]) >= 4, "telemetry tracked request count");
    println("  [PASS] test_health_readiness_and_metrics_probes");
}

fn test_service_auth_hmac_and_replay_protection() {
    let secret = "svc_hmac_secret_key_for_testing_1234";
    let svc = service("users", {
        "auth": "hmac", "secret": secret
    });
    svc.rpc("whoami", fn(_payload, req) {
        return {
            "caller": req.user()["service"]
        };
    });

    let c = svc.test_client();
    // 1. Unsigned request rejected with 401
    c.post_json("/_rpc/whoami", {
    }).assert_unauthorized();

    // 2. Valid HMAC signature accepted
    let body = "{}";
    let signed = sign_service_headers("orders", "POST", "/_rpc/whoami", body, secret);
    signed["content-type"] = "application/json";
    c.request("POST", "/_rpc/whoami", body, signed).assert_ok().assert_json_path("result.caller", "orders");

    // 3. Tampered body rejected with 401
    c.request("POST", "/_rpc/whoami", "{\"evil\":1}", signed).assert_unauthorized();

    // 4. Stale timestamp (>300s skew) rejected (replay protection)
    let stale_hdrs = sign_service_headers(
        "orders",
        "POST",
        "/_rpc/whoami",
        body,
        secret,
        int(unix_time()) - 900
    );
    stale_hdrs["content-type"] = "application/json";
    c.request("POST", "/_rpc/whoami", body, stale_hdrs).assert_unauthorized();

    println("  [PASS] test_service_auth_hmac_and_replay_protection");
}

fn test_service_registry_backends() {
    let hb_path = "storage/framework/_test_svc_registry.json";
    if file_exists(hb_path) {
        file_delete(hb_path);
    }
    let reg = service_registry({
        "services": {
            "auth": "http://127.0.0.1:9001/"
        }
        ,
        "dns_template": "http://:name.internal:8000",
        "heartbeat_file": hb_path
    });
    assert_eq(reg.resolve("auth"), "http://127.0.0.1:9001", "static registered service");
    assert_eq(
        reg.resolve("inventory"),
        "http://inventory.internal:8000",
        "DNS template fallback"
    );

    // Second registry instance reads persisted heartbeat file
    let reg2 = service_registry({
        "heartbeat_file": hb_path
    });
    assert_eq(reg2.resolve("auth"), "http://127.0.0.1:9001", "heartbeat file discovery");
    file_delete(hb_path);
    println("  [PASS] test_service_registry_backends");
}

fn test_module_bus_monolith_to_microservice_toggle() {
    let secret = "shared_bus_secret_key_32bytes_long";

    // --- Mode A: Modular Monolith (in-process zero-network call) ---
    let mono_bus = module_bus("orders", service_registry(), {
        "auth": "hmac", "secret": secret
    });
    mono_bus.register("users", "find", fn(payload, _ctx) {
        return {
            "id": int(payload["id"]), "name": "Ada (Local)", "mode": "in-process"
        };
    });
    assert(not mono_bus.is_remote("users"), "monolith mode resolves locally");
    let local_res = mono_bus.call("users", "find", {
        "id": 42
    });
    assert_eq(local_res["name"], "Ada (Local)", "local ModuleBus call returned result");
    assert_eq(local_res["mode"], "in-process", "ran in-process");

    // --- Mode B: Split Microservice (same caller code, remote URL configured!) ---
    let users_svc = service("users", {
        "auth": "hmac", "secret": secret
    });
    users_svc.rpc("find", fn(payload, _req) {
        return {
            "id": int(payload["id"]), "name": "Ada (Remote)", "mode": "http-rpc"
        };
    });

    let lr = tcp_listen("127.0.0.1:0");
    assert(lr.is_ok(), "users microservice listener bound");
    let listener = lr.unwrap();
    let addr = tcp_local_addr(listener).unwrap();
    let users_app = users_svc.app;

    let srv = spawn fn() {
        return serve_listener(listener, fn(raw_req) {
            return users_app.handle_request(raw_req);
        }, {
            "access_log": false, "keep_alive": false, "watch_signals": false
        }, 1);
    };

    // Flip ONE config entry: register remote URL for `users` -> exact same `mono_bus.call(...)` goes over signed HTTP!
    mono_bus.registry.register("users", "http://{addr}");
    assert(mono_bus.is_remote("users"), "remote URL flips bus to microservice mode");
    let remote_res = mono_bus.call("users", "find", {
        "id": 42
    });
    assert_eq(remote_res["name"], "Ada (Remote)", "remote HTTP RPC returned result");
    assert_eq(remote_res["mode"], "http-rpc", "ran over signed HTTP RPC");

    let _ = srv.join();
    tcp_close(listener);
    println("  [PASS] test_module_bus_monolith_to_microservice_toggle");
}

fn test_message_bus_pubsub_and_idempotency() {
    let mb = message_bus({
        "service_name": "orders"
    });
    let received = [];
    mb.on("order.created", fn(payload, env_map) {
        received.push(string(payload["id"]) + ":" + string(env_map["source"]));
    });

    let r1 = mb.publish("order.created", {
        "id": 101
    }, "idem-key-1");
    assert_eq(r1["delivered"], 1, "first delivery ran subscriber");
    // Re-publish with same idempotency key -> deduplicated!
    let r2 = mb.publish("order.created", {
        "id": 101
    }, "idem-key-1");
    assert_eq(r2["delivered"], 0, "duplicate idempotency key skipped");
    assert_eq(received.len(), 1, "subscriber invoked exactly once");
    assert_eq(received[0], "101:orders", "payload and source delivered");
    println("  [PASS] test_message_bus_pubsub_and_idempotency");
}

fn main() -> int {
    env_set("APP_ENV", "testing");
    env_set("APP_KEY", "test_v2_microservices_secret_key_32b");
    println("\n=== Running v2.0 Phase 5 Microservice Suite ===");
    test_health_readiness_and_metrics_probes();
    test_service_auth_hmac_and_replay_protection();
    test_service_registry_backends();
    test_module_bus_monolith_to_microservice_toggle();
    test_message_bus_pubsub_and_idempotency();
    println("=== All Phase 5 Microservice Tests Passed! ===\n");
    return 0;
}
