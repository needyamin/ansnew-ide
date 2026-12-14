// tests/test_v2_round2_hardening.mt
// Round-2 Audit Remediation Regression Suite (Waves 1-4)

import "framework/Web";
import "framework/Foundation/Config";
import "framework/Database/DB";
import "framework/Database/DatabaseManager";
import "framework/Database/Schema";
import "framework/Database/Model";
import "framework/Database/ModelRepository";
import "framework/Http/Request";
import "framework/Http/RequestParser";
import "framework/Http/Middleware";
import "framework/Http/Client";
import "framework/Events/Event";
import "framework/WebSocket/WsServer";
import "framework/Microservice/ServiceAuth";
import "framework/Microservice/MessageBus";
import "framework/Microservice/HealthCheck";
import "framework/Filesystem/Storage";

fn check_eq(actual, expected, label: string) {
    let a = string(actual);
    let e = string(expected);
    if a != e {
        throw "FAIL [{label}]: expected '{e}', got '{a}'";
    }
}

fn assert_true(cond: bool, label: string) {
    if not cond {
        throw "FAIL [{label}]: expected true, got false";
    }
}

fn catch_msg(f: any) -> string {
    try {
        f();
        return "";
    } catch (e) {
        return string(e);
    }
}

fn test_model_save_persists_explicit_set_and_guards_mass_assign() {
    Schema.dropIfExists("r2_users");
    Schema.create("r2_users", fn(t) {
        t.id();
        t.string("name");
        t.string("password_hash").nullable();
        t.string("role").default("member");
        t.integer("is_superuser").default(0);
        t.timestamps();
    });
    try {
        // Explicit .set() on guarded columns MUST persist on save() (fixes P1 #1 data loss)
        let u = new Model("r2_users", [], {
        });
        u.set("name", "Bob");
        u.set("password_hash", "argon2id_hash_xyz");
        u.set("role", "admin");
        u.save();
        let row = DB.table("r2_users").where("id", "=", u.get("id")).first();
        check_eq(
            row["password_hash"],
            "argon2id_hash_xyz",
            "explicit set password_hash persisted"
        );
        check_eq(row["role"], "admin", "explicit set role persisted");

        // Update via explicit set() also persists
        u.set("password_hash", "argon2id_hash_v2");
        u.save();
        let row2 = DB.table("r2_users").where("id", "=", u.get("id")).first();
        check_eq(row2["password_hash"], "argon2id_hash_v2", "explicit set update persisted");

        // Mass-assignment via ModelRepository.create() and fill() still blocks guarded columns
        let UserRepo = new ModelRepository("r2_users", {
        });
        let created = UserRepo.create({
            "name": "Eve",
            "role": "superadmin",
            "is_superuser": 1,
            "password_hash": "injected"
        });
        let eve = DB.table("r2_users").where("id", "=", created.get("id")).first();
        check_eq(eve["name"], "Eve", "mass-assigned normal column persisted");
        check_eq(eve["role"], "member", "mass-assigned role blocked");
        check_eq(int(eve["is_superuser"]), 0, "mass-assigned is_superuser blocked");
        assert_true(eve["password_hash"] == null, "mass-assigned password_hash blocked");
    } finally {
        Schema.dropIfExists("r2_users");
    }
    println("  [PASS] test_model_save_persists_explicit_set_and_guards_mass_assign");
}

fn test_db_init_lock_recovery_and_scoped_named() {
    let bad = new DatabaseManager();
    bad.driver = "postgres";
    bad.conn_config = {
        "addr": "127.0.0.1:1", "user": "x", "password": "y", "database": "z"
    };
    assert_true(catch_msg(fn() {
        let _ = bad.connection();
    }) != "", "first bad connection throws");
    assert_true(catch_msg(fn() {
        let _ = bad.connection();
    }) != "", "second bad connection throws without init_lock deadlock");

    let read_mgr = new DatabaseManager();
    DB.register_connection("r2_read", read_mgr);
    let found_named = false;
    DB.transaction(fn(tx) {
        found_named = tx.named("r2_read") != null;
    });
    assert_true(found_named, "tx.named() resolves registered connection inside scoped transaction");
    read_mgr.close();
    println("  [PASS] test_db_init_lock_recovery_and_scoped_named");
}

class R2TwoArgDomainThrowMw {
    public let calls;

    fn new () {
        self.calls = 0;
    }

    public fn handle(self, req: any, next: any) -> any {
        self.calls = self.calls + 1;
        if req.path == "/boom" {
            throw "invalid argument: bad parameter value";
        }
        return next(req);
    }
}

fn test_arity_probe_safety_and_router_group_restore() {
    // 1. Domain throw containing "argument"/"parameter" inside DB.transaction(fn(tx)) must run ONCE
    let tx_calls = {
        "n": 0
    };
    let caught_tx = "";
    try {
        DB.transaction(fn(tx) {
            let _ = tx;
            tx_calls["n"] = int(tx_calls["n"]) + 1;
            throw "invalid argument: amount must be positive";
        });
    } catch (e) {
        caught_tx = string(e);
    }
    check_eq(tx_calls["n"], 1, "tx callback executed exactly once (no arity double-execution)");
    assert_true(
        caught_tx.contains("amount must be positive"),
        "original tx domain error preserved"
    );

    // 2. Domain throw containing "argument" on first request must NOT poison 2-arg middleware cache
    let mw = new R2TwoArgDomainThrowMw();
    let req_bad = new Request({
        "method": "GET",
        "path": "/boom",
        "headers": {
        }
        ,
        "body": ""
    });
    let threw_mw = false;
    try {
        let p1 = new Pipeline();
        let _ = p1.send(req_bad).through([mw]).then(fn(_r) {
            return send_text("ok");
        });
    } catch (me) {
        threw_mw = string(me).contains("bad parameter value");
    }
    assert_true(threw_mw, "domain throw propagated from 2-arg middleware");

    let req_ok = new Request({
        "method": "GET",
        "path": "/ok",
        "headers": {
        }
        ,
        "body": ""
    });
    let p2 = new Pipeline();
    let res_ok = p2.send(req_ok).through([mw]).then(fn(_r) {
        return send_text("ok");
    });
    check_eq(res_ok.status_code, 200, "2-arg middleware still works after earlier domain throw");

    // 3. Router.group() restores prefix & middleware even if callback throws
    let r = router();
    let grp_threw = false;
    try {
        r.group({
            "prefix": "/admin", "middleware": ["auth"]
        }, fn(sub) {
            sub.get("/a", fn(_req) {
                return "a";
            });
            throw "group setup failed";
        });
    } catch (_ge) {
        grp_threw = true;
    }
    assert_true(grp_threw, "Router.group propagates callback error");
    r.get("/public", fn(_req) {
        return "pub";
    });
    let hit = r.match_route("GET", "/public");
    assert_true(hit != null, "route registered after failed group does not inherit /admin prefix");
    check_eq(
        hit["route"].middleware_list.len(),
        0,
        "route after failed group does not inherit auth middleware"
    );
    println("  [PASS] test_arity_probe_safety_and_router_group_restore");
}

fn test_event_dispatcher_concurrent_safety() {
    let ev = new EventDispatcher();
    let done = channel(8);
    let w = 0;
    while w < 4 {
        let wid = w;
        let _h = spawn (fn() {
            let err_msg = "";
            try {
                let i = 0;
                while i < 20 {
                    ev.once("ev.{wid}.{i}", fn(p, _n) {
                        return p;
                    });
                    let out = ev.dispatch("ev.{wid}.{i}", i);
                    check_eq(out.len(), 1, "once listener fired");
                    let out2 = ev.dispatch("ev.{wid}.{i}", i);
                    check_eq(out2.len(), 0, "once listener removed");
                    i += 1;
                }
            } catch (e) {
                err_msg = string(e);
            }
            done.send(err_msg);
        });
        w += 1;
    }
    let got = 0;
    while got < 4 {
        let em = string(done.recv());
        if em != "" {
            throw "EventDispatcher concurrent error: " + em;
        }
        got += 1;
    }
    println("  [PASS] test_event_dispatcher_concurrent_safety");
}

fn test_service_hmac_covers_query_string() {
    let secret = "r2_service_hmac_secret_1234567890";
    let target = canonicalize_service_target("/rpc/users?b=2&a=1", null);
    check_eq(target, "/rpc/users?a=1&b=2", "canonicalize sorts query params");

    let hdrs = sign_service_headers("orders", "GET", target, "", secret);
    let ok_req = new Request({
        "method": "GET",
        "path": "/rpc/users?a=1&b=2",
        "headers": hdrs,
        "body": ""
    });
    let v_ok = verify_service_request(ok_req, secret);
    check_eq(v_ok["ok"], true, "HMAC verifies matching query string");

    let tampered_req = new Request({
        "method": "GET",
        "path": "/rpc/users?a=1&b=999",
        "headers": hdrs,
        "body": ""
    });
    let v_bad = verify_service_request(tampered_req, secret);
    check_eq(v_bad["ok"], false, "HMAC rejects tampered query parameter");
    println("  [PASS] test_service_hmac_covers_query_string");
}

fn test_ws_first_message_auth_gate() {
    let ws = new WsServer();
    ws.opts["watch_signals"] = false;
    ws.opts["auth_timeout_ms"] = 2_000;
    let handler_hits = {
        "n": 0
    };
    ws.on_auth(fn(first_msg, _h) {
        if string(first_msg) == "token:good" {
            return {
                "uid": 7
            };
        }
        return false;
    });
    ws.on_connection(fn(h, ctx) {
        handler_hits["n"] = int(handler_hits["n"]) + 1;
        let uid = ctx["uid"];
        let _ = ws_send(h, "welcome:{uid}");
    });
    let addr = ws.bind("127.0.0.1:0");
    let srv_done = channel(1);
    let _srv = spawn (fn() {
        ws.serve(2);
        srv_done.send(true);
    });

    // 1. Bad token rejected before handler runs
    let c1 = ws_connect("ws://{addr}").unwrap();
    let _ = ws_send(c1, "token:bad");
    let r1 = ws_recv(c1);
    assert_true(r1.is_err() or r1.unwrap() == null, "unauthenticated WS client closed");
    ws_close(c1);

    // 2. Valid token reaches handler with auth_ctx
    let c2 = ws_connect("ws://{addr}").unwrap();
    let _ = ws_send(c2, "token:good");
    let r2 = ws_recv(c2);
    assert_true(r2.is_ok(), "authenticated WS client received welcome");
    check_eq(r2.unwrap(), "welcome:7", "WS handler received auth_ctx");
    ws_close(c2);

    let _ = srv_done.recv();
    check_eq(handler_hits["n"], 1, "on_connection ran only for authenticated client");
    println("  [PASS] test_ws_first_message_auth_gate");
}

fn test_http_client_timeout_and_redirect_defaults() {
    let c_default = new HttpClient({
        "api_key": "secret"
    });
    check_eq(c_default.timeout_ms, 10_000, "HttpClient defaults to 10s timeout");
    check_eq(
        c_default.fetch_opts["follow_redirects"],
        false,
        "API-key HttpClient disables follow_redirects by default"
    );

    // Silent loopback peer must time out cleanly at 150ms instead of hanging
    let lr = tcp_listen("127.0.0.1:0").unwrap();
    let addr = tcp_local_addr(lr).unwrap();
    let _peer = spawn (fn() {
        let a = tcp_accept_timeout(lr, 2_000);
        if a != null and a.is_ok() {
            let conn = a.unwrap();
            sleep_ms(600);
            tcp_close(conn);
        }
        tcp_close(lr);
    });
    let fast_client = new HttpClient({
        "base_url": "http://{addr}", "timeout_ms": 150
    });
    let t0 = now_ms();
    let res = fast_client.get("/slow");
    let elapsed = now_ms() - t0;
    check_eq(res.status, 0, "timed-out client returns status 0");
    assert_true(res.error.contains("timeout"), "error reports timeout");
    assert_true(elapsed < 1_500, "timeout aborted promptly ({elapsed}ms)");
    println("  [PASS] test_http_client_timeout_and_redirect_defaults");
}

fn test_p3_xff_reqid_bus_health_storage_and_413() {
    // 1. XFF rightmost-untrusted + X-Request-Id log-forging guard
    let prev_tp = env("SPID3R_TRUSTED_PROXIES").unwrap_or("");
    try {
        env_set("SPID3R_TRUSTED_PROXIES", "10.0.0.0/8");
        let req = new Request({
            "method": "GET",
            "path": "/",
            "remote": "10.0.0.5:9000",
            "headers": {
                "x-forwarded-for": "1.2.3.4, 203.0.113.50, 10.0.0.2",
                "x-request-id": "bad\r\ninjected"
            }
            ,
            "body": ""
        });
        check_eq(
            req.ip(),
            "203.0.113.50",
            "XFF picks rightmost untrusted IP, ignoring spoofed prefix"
        );
        let rid = req.request_id();
        assert_true(
            rid.starts_with("req_"),
            "CRLF X-Request-Id rejected and replaced with safe req_"
        );
    } finally {
        env_set("SPID3R_TRUSTED_PROXIES", prev_tp);
    }

    // 2. MessageBus topic-scoped idempotency + retry after throw
    let bus = new MessageBus();
    let hits = {
        "a": 0, "b": 0, "flaky": 0
    };
    bus.on("topic.a", fn(_p, _e) {
        hits["a"] = int(hits["a"]) + 1;
    });
    bus.on("topic.b", fn(_p, _e) {
        hits["b"] = int(hits["b"]) + 1;
    });
    bus.publish("topic.a", {
    }, "same-key-1");
    bus.publish("topic.b", {
    }, "same-key-1");
    check_eq(hits["a"], 1, "topic.a delivered");
    check_eq(hits["b"], 1, "topic.b not suppressed by topic.a idempotency key");

    bus.on("topic.flaky", fn(_p, _e) {
        hits["flaky"] = int(hits["flaky"]) + 1;
        if int(hits["flaky"]) == 1 {
            throw "transient failure";
        }
    });
    let bus_err = catch_msg(fn() {
        bus.publish("topic.flaky", {
        }, "retry-key");
    });
    assert_true(bus_err != "", "first flaky delivery throws");
    bus.publish("topic.flaky", {
    }, "retry-key");
    check_eq(hits["flaky"], 2, "failed delivery unmarked idempotency key so retry succeeded");

    // 3. HealthCheck production detail suppression
    let prev_env = env("APP_ENV").unwrap_or("");
    try {
        env_set("APP_ENV", "production");
        let hc = new ServiceTelemetry("svc", "2.0.0");
        hc.add_probe("db", fn() {
            throw "secret_sql_path=/var/lib/secret.db";
        });
        let r = hc.readiness_response();
        check_eq(r.status_code, 503, "unhealthy readiness returns 503");
        assert_true(
            not string(r.body).contains("secret_sql_path"),
            "prod hides probe detail"
        );
    } finally {
        env_set("APP_ENV", prev_env);
    }

    // 4. Storage.append() enforces max_bytes quota
    let disk = new LocalDisk("r2_quota", "storage/app/__r2_quota_test", "private", "", 16);
    let qerr = catch_msg(fn() {
        disk.append("log.txt", "1234567890");
        disk.append("log.txt", "1234567890");
    });
    disk.delete("log.txt");
    assert_true(qerr.contains("quota"), "Storage.append enforces disk max_bytes quota");

    // 5. Framework 413 Payload Too Large defense-in-depth
    let prev_max = Config.get("http.max_body_bytes", 2_097_152);
    try {
        Config.set("http.max_body_bytes", 16);
        let app = web(".", {
            "isolated": true, "csrf": false
        });
        app.post("/api/echo", fn(_req) {
            return {
                "ok": true
            };
        });
        let big_res = app.test_client().post_json("/api/echo", {
            "msg": "this body is way larger than sixteen bytes"
        });
        big_res.assert_status(413);
    } finally {
        Config.set("http.max_body_bytes", prev_max);
    }
    println("  [PASS] test_p3_xff_reqid_bus_health_storage_and_413");
}

fn main() {
    let app_env = env("APP_ENV").unwrap_or("").trim();
    if app_env == "" {
        env_set("APP_ENV", "testing");
    }
    println("\n=== Running v2.0 Round-2 Audit Hardening Suite ===");
    try {
        test_model_save_persists_explicit_set_and_guards_mass_assign();
        test_db_init_lock_recovery_and_scoped_named();
        test_arity_probe_safety_and_router_group_restore();
        test_event_dispatcher_concurrent_safety();
        test_service_hmac_covers_query_string();
        test_ws_first_message_auth_gate();
        test_http_client_timeout_and_redirect_defaults();
        test_p3_xff_reqid_bus_health_storage_and_413();
    } finally {
        DB.close();
    }
    println("=== All Round-2 Audit Hardening Tests Passed! ===\n");
}
