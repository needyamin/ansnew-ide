// tests/test_v2_audit_security.mt
// Regression suite for Waves 2-4 audit remediation:
//   - Fail-closed HTTP DoS limits & timeouts
//   - Constant-time CSRF & SessionStore.regenerate() fixation defense
//   - Strict JWT exp + nbf + verify_result() diagnostics
//   - Model default guarded privilege columns
//   - Auth failed-login throttling & last_activity write throttling
//   - ApiKeyMiddleware per-key scopes
//   - CacheStore LRU session:* protection & increment() TTL preservation
//   - StaticFiles gzip cache & DX helpers (is_response, map_get, request_id)

import "framework/Web";
import "framework/Foundation/Config";
import "framework/Foundation/Server";
import "framework/Http/Request";
import "framework/Http/Csrf";
import "framework/Http/Policy";
import "framework/Http/StaticFiles";
import "framework/Auth/Auth";
import "framework/Auth/Hash";
import "framework/Auth/Jwt";
import "framework/Session/Session";
import "framework/Cache/Cache";
import "framework/Cache/CacheStore";
import "framework/Database/DB";
import "framework/Database/Schema";
import "framework/Database/Model";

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

fn test_http_limits_fail_closed() {
    assert_true(int(Config.get("http.max_body_bytes", 0)) > 0, "http.max_body_bytes > 0");
    assert_true(int(Config.get("http.max_headers", 0)) > 0, "http.max_headers > 0");
    assert_true(int(Config.get("http.timeout_ms", 0)) > 0, "http.timeout_ms > 0");
    assert_true(int(Config.get("http.keepalive_ms", 0)) > 0, "http.keepalive_ms > 0");

    let opts = build_server_opts(null, false);
    assert_true(int(opts["max_body_bytes"]) > 0, "server opts carry max_body_bytes");
    assert_true(int(opts["max_headers"]) > 0, "server opts carry max_headers");
    assert_true(int(opts["timeout_ms"]) > 0, "server opts carry timeout_ms");
    assert_true(int(opts["idle_timeout_ms"]) > 0, "server opts carry idle_timeout_ms");
    println("  [PASS] test_http_limits_fail_closed");
}

fn test_csrf_and_session_regenerate() {
    let req = new Request({
        "method": "POST",
        "path": "/profile",
        "headers": {
            "host": "app.test"
        }
        ,
        "body": "_csrf=wrong_tok"
    });
    req.session_source = "cookie";
    let auth = new AuthManager();
    auth.csrf_token = "csrf_expected_secret";
    req.auth = auth;
    assert_true(not csrf_valid(req), "csrf_valid rejects wrong token");

    let ok_req = new Request({
        "method": "POST",
        "path": "/profile",
        "headers": {
            "host": "app.test"
        }
        ,
        "body": "_csrf=csrf_expected_secret"
    });
    ok_req.session_source = "cookie";
    ok_req.auth = auth;
    assert_true(csrf_valid(ok_req), "csrf_valid accepts exact token");

    // Session fixation defense via regenerate()
    let sess = new SessionStore("");
    sess.put("uid", 42);
    sess.save();
    let old_id = sess.id;
    assert_true(Cache.has("session:" + old_id), "old session persisted in Cache");

    sess.regenerate(true);
    assert_true(sess.id != old_id, "regenerate mints fresh session ID");
    assert_true(not Cache.has("session:" + old_id), "old session destroyed in Cache");
    check_eq(sess.get("uid"), 42, "session data preserved across regenerate");

    let http_out = {
        "status": 200,
        "headers": {
        }
        ,
        "body": "ok"
    };
    sess.commit_to_http(http_out, true);
    assert_true(
        string(http_out["headers"]["set-cookie"]).contains(sess.id),
        "regenerated session emits Set-Cookie with new ID"
    );
    Cache.forget("session:" + sess.id);
    println("  [PASS] test_csrf_and_session_regenerate");
}

fn test_jwt_strict_exp_nbf_and_verify_result() {
    let secret = "audit_test_jwt_secret_0123456789";

    // Valid token with exp
    let tok_ok = Jwt.sign({
        "sub": 7
    }, 300, secret);
    let r_ok = Jwt.verify_result(tok_ok, secret);
    check_eq(r_ok["ok"], true, "valid JWT passes verify_result");
    check_eq(r_ok["reason"], "ok", "valid JWT reason is ok");
    check_eq(r_ok["claims"]["sub"], 7, "valid JWT returns claims");

    // Missing exp (ttl = 0) rejected by default, allowed with require_exp=false
    let tok_noexp = Jwt.sign({
        "sub": 8
    }, 0, secret);
    let r_noexp = Jwt.verify_result(tok_noexp, secret);
    check_eq(r_noexp["ok"], false, "JWT without exp rejected by default");
    check_eq(r_noexp["reason"], "missing_exp", "missing_exp reason reported");
    check_eq(Jwt.verify(tok_noexp, secret), null, "Jwt.verify rejects missing exp");
    let r_opt = Jwt.verify_result(tok_noexp, secret, false);
    check_eq(r_opt["ok"], true, "require_exp=false permits legacy non-expiring JWT");

    // Future nbf rejected
    let tok_nbf = Jwt.sign({
        "sub": 9, "nbf": unix_time() + 300
    }, 600, secret);
    let r_nbf = Jwt.verify_result(tok_nbf, secret);
    check_eq(r_nbf["ok"], false, "future nbf rejected");
    check_eq(r_nbf["reason"], "not_yet_valid", "not_yet_valid reason reported");

    // Expired token rejected
    let tok_exp = Jwt.sign({
        "sub": 10, "exp": unix_time() - 10
    }, 0, secret);
    let r_exp = Jwt.verify_result(tok_exp, secret);
    check_eq(r_exp["ok"], false, "expired token rejected");
    check_eq(r_exp["reason"], "expired", "expired reason reported");

    // Bad signature rejected
    let r_sig = Jwt.verify_result(tok_ok, "wrong_secret_value_0123456789");
    check_eq(r_sig["ok"], false, "bad signature rejected");
    check_eq(r_sig["reason"], "invalid_signature", "invalid_signature reason reported");
    println("  [PASS] test_jwt_strict_exp_nbf_and_verify_result");
}

fn test_model_guarded_privilege_columns() {
    Schema.dropIfExists("v2_sec_users");
    Schema.create("v2_sec_users", fn(t) {
        t.id();
        t.string("name");
        t.string("role").default("member");
        t.integer("is_admin").default(0);
        t.timestamps();
    });
    try {
        let m = new Model("v2_sec_users", [], {
        });
        m.fill({
            "name": "Alice", "role": "superadmin", "is_admin": 1
        });
        m.save();
        let row = DB.table("v2_sec_users").where("id", "=", m.get("id")).first();
        check_eq(row["name"], "Alice", "normal column mass-assigned");
        check_eq(row["role"], "member", "guarded role column blocked from mass assignment");
        check_eq(
            int(row["is_admin"]),
            0,
            "guarded is_admin column blocked from mass assignment"
        );
    } finally {
        Schema.dropIfExists("v2_sec_users");
    }
    println("  [PASS] test_model_guarded_privilege_columns");
}

fn test_auth_throttling_and_session_touch_throttle() {
    let email = "__audit_throttle@example.test";
    let tkey = "auth:fail:" + email;
    Cache.forget(tkey);
    DB.statement("DELETE FROM users WHERE email = ?", [email]);
    let pw_hash = Hash.make("RightPass123!");
    DB.statement(
        "INSERT INTO users (name, email, password) VALUES (?, ?, ?)",
        ["Audit User",
        email,
        pw_hash]
    );
    try {
        let i = 0;
        while i < 5 {
            assert_true(not Auth.attempt(email, "WrongPass"), "wrong password fails");
            i += 1;
        }
        // 6th attempt with the RIGHT password must be throttled!
        assert_true(
            not Auth.attempt(email, "RightPass123!"),
            "account throttled after 5 failed attempts"
        );
        Cache.forget(tkey);
        assert_true(
            Auth.attempt(email, "RightPass123!"),
            "login succeeds once throttle clears"
        );

        // Verify authenticate_token throttles last_activity UPDATE within touch_interval
        let tok = Auth.current_token;
        let orig_ts = unix_time() - 10;
        DB.statement("UPDATE sessions SET last_activity = ? WHERE token = ?", [orig_ts, tok]);
        let checker = new AuthManager();
        assert_true(checker.authenticate_token(tok), "session token authenticates");
        let after_rows = DB.select("SELECT last_activity FROM sessions WHERE token = ?", [tok]);
        check_eq(
            int(after_rows[0]["last_activity"]),
            orig_ts,
            "last_activity UPDATE skipped inside 60s touch_interval"
        );
        Auth.logout();
    } finally {
        Cache.forget(tkey);
        DB.statement("DELETE FROM users WHERE email = ?", [email]);
    }
    println("  [PASS] test_auth_throttling_and_session_touch_throttle");
}

fn test_api_key_per_key_scopes() {
    let mw = new ApiKeyMiddleware({
        "k_read_only": ["orders:read"],
        "k_admin": ["orders:read", "orders:write"]
    });
    let req_ro = new Request({
        "method": "GET",
        "path": "/orders",
        "headers": {
            "x-api-key": "k_read_only"
        }
        ,
        "body": ""
    });
    let passed = false;
    mw.handle(req_ro, fn(r) {
        passed = true;
        check_eq(r.user_data["scopes"].len(), 1, "ro key gets 1 scope");
        check_eq(r.user_data["scopes"][0], "orders:read", "ro key gets orders:read");
        return null;
    });
    assert_true(passed, "per-key ApiKeyMiddleware invoked next");

    // Flat list / unconfigured key must fail closed with empty scopes (403 on ScopeMiddleware)
    let mw_flat = new ApiKeyMiddleware(["k_unscoped"]);
    let scope_mw = new ScopeMiddleware(["orders:write"]);
    let req_flat = new Request({
        "method": "POST",
        "path": "/orders",
        "headers": {
            "x-api-key": "k_unscoped"
        }
        ,
        "body": ""
    });
    let blocked_res = mw_flat.handle(req_flat, fn(r) {
        check_eq(
            r.user_data["scopes"].len(),
            0,
            "unscoped flat key gets empty scopes (fail-closed)"
        );
        return scope_mw.handle(r, fn(_r2) {
            return send_text("should not run");
        });
    });
    check_eq(
        blocked_res.status_code,
        403,
        "unscoped API key blocked with 403 by ScopeMiddleware"
    );
    println("  [PASS] test_api_key_per_key_scopes");
}

fn test_router_o1_allowed_methods() {
    let r = router();
    let i = 0;
    while i < 200 {
        r.get("/bulk/item/{i}", fn(_req) {
            return "ok";
        });
        i += 1;
    }
    r.get("/orders", fn(_req) {
        return "list";
    });
    r.post("/orders", fn(_req) {
        return "create";
    });
    r.put("/orders/:id", fn(_req) {
        return "update";
    });
    r.delete("/orders/:id", fn(_req) {
        return "del";
    });
    r.get("/files/*rest", fn(_req) {
        return "file";
    });

    let m_static = r.allowed_methods("/orders");
    assert_true(
        m_static.contains("GET") and m_static.contains("POST") and m_static.len() == 2,
        "O(1) allowed_methods finds static GET+POST"
    );
    let m_dyn = r.allowed_methods("/orders/42");
    assert_true(
        m_dyn.contains("PUT") and m_dyn.contains("DELETE") and m_dyn.len() == 2,
        "O(1) allowed_methods finds dynamic PUT+DELETE"
    );
    let m_wc = r.allowed_methods("/files/a/b/c.txt");
    assert_true(
        m_wc.contains("GET") and m_wc.len() == 1,
        "O(1) allowed_methods finds wildcard GET"
    );
    let m_miss = r.allowed_methods("/does/not/exist");
    check_eq(m_miss.len(), 0, "O(1) allowed_methods returns empty list on 404");
    println("  [PASS] test_router_o1_allowed_methods");
}

fn test_cache_lru_session_protection_and_increment_ttl() {
    let store = new MemoryCacheStore(3);
    store.put("session:alice", {
        "uid": 1
    }, 600);
    store.put("k1", "v1", 600);
    store.put("k2", "v2", 600);
    // Touch k2 so k1 becomes LRU non-session key
    let _hit = store.get("k2");
    // Adding k3 must evict k1 (LRU non-session), NOT session:alice!
    store.put("k3", "v3", 600);
    assert_true(
        store.has("session:alice"),
        "session:* key protected from non-session LRU eviction"
    );
    assert_true(not store.has("k1"), "LRU non-session key evicted first");
    assert_true(store.has("k2") and store.has("k3"), "hot keys retained");

    // increment() on expired entry preserves its TTL window instead of leaking forever (expires_at=0)
    store.put("rl:ip", 5, -2);
    store.items["rl:ip"]["ttl"] = 120;
    let next_val = store.increment("rl:ip", 1);
    check_eq(next_val, 1, "expired counter resets to 1");
    assert_true(
        int(store.items["rl:ip"]["expires_at"]) > 0,
        "expired counter incremented with non-zero expiration"
    );

    // Explicit ttl_seconds on new counter
    let fresh_val = store.increment("rl:fresh", 1, 90);
    check_eq(fresh_val, 1, "fresh counter starts at 1");
    assert_true(
        int(store.items["rl:fresh"]["expires_at"]) > 0,
        "fresh counter honors ttl_seconds"
    );
    println("  [PASS] test_cache_lru_session_protection_and_increment_ttl");
}

fn test_static_gzip_cache_and_dx_helpers() {
    static_gzip_cache_clear();
    static_gzip_cache_put("app.js|2048|100", "gz_payload");
    check_eq(static_gzip_cache_get("app.js|2048|100"), "gz_payload", "gzip cache hit");
    static_gzip_cache_clear();
    check_eq(static_gzip_cache_get("app.js|2048|100"), null, "gzip cache cleared");

    assert_true(is_response(send_text("ok")), "is_response detects Response");
    assert_true(not is_response({
        "a": 1
    }), "is_response rejects plain map");
    check_eq(map_get({
        "k": "v"
    }, "k", "d"), "v", "map_get returns existing key");
    check_eq(map_get({
        "k": "v"
    }, "missing", "d"), "d", "map_get returns fallback");

    let req = new Request({
        "method": "GET",
        "path": "/custom-v2/missing",
        "headers": {
            "accept": "application/json"
        }
        ,
        "body": ""
    });
    let rid1 = req.request_id();
    let rid2 = req.request_id();
    assert_true(rid1.starts_with("req_"), "request_id lazily generates req_<hex>");
    check_eq(rid1, rid2, "request_id is stable across calls on same request");
    println("  [PASS] test_static_gzip_cache_and_dx_helpers");
}

fn main() {
    let app_env = env("APP_ENV").unwrap_or("").trim();
    if app_env == "" {
        env_set("APP_ENV", "testing");
    }
    println("\n=== Running v2.0 Audit Security & Hardening Suite ===");
    try {
        test_http_limits_fail_closed();
        test_csrf_and_session_regenerate();
        test_jwt_strict_exp_nbf_and_verify_result();
        test_model_guarded_privilege_columns();
        test_auth_throttling_and_session_touch_throttle();
        test_api_key_per_key_scopes();
        test_router_o1_allowed_methods();
        test_cache_lru_session_protection_and_increment_ttl();
        test_static_gzip_cache_and_dx_helpers();
    } finally {
        DB.close();
    }
    println("=== All Audit Security & Hardening Tests Passed! ===\n");
}
