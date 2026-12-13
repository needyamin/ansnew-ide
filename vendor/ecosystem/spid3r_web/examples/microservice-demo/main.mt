// examples/microservice-demo/main.mt
// Spid3rWeb v2.0 Microservice & Modular-Monolith Zero-Rewrite Demo
//
// Demonstrates starting with an in-process Modular Monolith (`ModuleBus` direct call,
// zero network/JSON overhead) and flipping a single ServiceRegistry entry to route the
// exact same call to a live standalone `users` microservice over HMAC-signed HTTP/JSON!
//
// Run it:
//   SPID3R_PATH=. spid3r run examples/microservice-demo/main.mt

import "http";
import "framework/Microservice";

fn main() -> int {
    env_set("APP_ENV", "testing");
    env_set("APP_KEY", "demo_microservice_shared_secret_32b");
    let secret = "demo_microservice_shared_secret_32b";

    println("=== Spid3rWeb v2.0 Monolith <-> Microservice Demo ===\n");

    // 1. Orders service with a local in-process `users` module handler
    let orders = service("orders", {
        "version": "2.0.0",
        "auth": "hmac",
        "secret": secret,
        "readiness": {
            "orders_store": fn() {
                return true;
            }
        }
    });

    orders.bus.register("users", "get_profile", fn(payload, _ctx) {
        return {
            "id": int(payload["id"]),
            "name": "Ada Lovelace",
            "transport": "in-process-monolith"
        };
    });

    orders.post("/api/v1/orders", fn(req) {
        let user = orders.call_rpc("users", "get_profile", {
            "id": req.int("user_id")
        }, req);
        orders.publish("order.created", {
            "user_id": user["id"], "amount": req.int("amount")
        });
        return api_created({
            "order_id": 5001,
            "customer": user["name"],
            "transport": user["transport"],
            "amount": req.int("amount")
        });
    });

    let events_seen = [];
    orders.on("order.created", fn(payload, _env) {
        events_seen.push(payload);
    });

    let c = orders.test_client();

    // Mode A: Modular Monolith (zero network overhead)
    let r_mono = c.post_json("/api/v1/orders", {
        "user_id": 42, "amount": 99
    })
    .assert_created()
    .assert_json_path("transport", "in-process-monolith");
    println("[Mode A: Modular Monolith] POST /api/v1/orders -> " + r_mono.body);

    // Mode B: Split `users` into an independent microservice on a live TCP port
    let users_svc = service("users", {
        "version": "2.0.0", "auth": "hmac", "secret": secret
    });
    users_svc.rpc("get_profile", fn(payload, _req) {
        return {
            "id": int(payload["id"]),
            "name": "Ada Lovelace",
            "transport": "signed-http-microservice"
        };
    });

    let listener = tcp_listen("127.0.0.1:0").unwrap();
    let addr = tcp_local_addr(listener).unwrap();
    let users_app = users_svc.app;
    let task = spawn fn() {
        return serve_listener(listener, fn(raw_req) {
            return users_app.handle_request(raw_req);
        }, {
            "access_log": false, "keep_alive": false, "watch_signals": false
        }, 1);
    };

    // Flip ONE config entry: ZERO changes to Orders route/controller code!
    orders.registry.register("users", "http://{addr}");

    let r_micro = c.post_json("/api/v1/orders", {
        "user_id": 42, "amount": 149
    })
    .assert_created()
    .assert_json_path("transport", "signed-http-microservice");
    println("[Mode B: Split Microservice] POST /api/v1/orders -> " + r_micro.body);

    let _ = task.join();
    tcp_close(listener);

    let ready = c.get("/health/ready").assert_ok();
    println("[Health Probe] GET /health/ready -> " + ready.body);
    println("[MessageBus] order.created events delivered: " + string(events_seen.len()));
    println("\n=== Demo finished cleanly ===");
    return 0;
}
