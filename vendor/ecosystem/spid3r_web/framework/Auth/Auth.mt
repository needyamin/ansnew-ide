// framework/Auth/Auth.mt
// Spid3rWeb Authentication State Manager & Facade

import "framework/Database/DB";
import "framework/Auth/Hash";
import "framework/Auth/Jwt";
import "framework/Foundation/Config";
import "framework/Cache/Cache";
import "framework/Log/Log";

// Version-keyed auth/session config snapshot — eliminates per-request cfg_lock hits.
let _auth_cfg_lock = mutex(true);
let _auth_cfg_snap = {
    "ver": -1,
    "sessions_table": "sessions",
    "session_lifetime": 86_400,
    "touch_interval": 60
};

fn auth_cfg_snapshot() -> map {
    let cur = Config.version;
    if _auth_cfg_snap["ver"] == cur {
        return _auth_cfg_snap;
    }
    let tbl = string(Config.get("session.table", "sessions"));
    let life = int(Config.get("session.lifetime", 86_400));
    let touch = int(Config.get("session.touch_interval", 60));
    let _g = _auth_cfg_lock.lock();
    try {
        _auth_cfg_snap["sessions_table"] = tbl;
        _auth_cfg_snap["session_lifetime"] = life;
        _auth_cfg_snap["touch_interval"] = touch;
        _auth_cfg_snap["ver"] = cur;
    } finally {
        _auth_cfg_lock.unlock();
    }
    return _auth_cfg_snap;
}

/// Request-scoped authentication and CSRF manager supporting DB sessions and stateless Bearer JWTs.
public class AuthManager {
    public let current_user;
    public let current_token;
    // Per-session CSRF token (stored in the sessions.payload column). Only
    // meaningful for cookie-based sessions â€” Bearer-token API clients are
    // not CSRF-attackable, so they never need it.
    public let csrf_token;

    fn new () {
        self.current_user = null;
        self.current_token = "";
        self.csrf_token = "";
    }

    private fn record_login_failure(self, clean: string, reason: string, decay: int) {
        let _ = self;
        let tkey = "auth:fail:" + clean;
        try {
            let cur = int(Cache.get(tkey, 0));
            Cache.put(tkey, cur + 1, decay);
        } catch (_ce) {
        }
        try {
            Log.warn("[auth] failed login attempt", {
                "account": clean, "reason": reason
            });
        } catch (_le) {
        }
    }

    public fn attempt(self, email: string, password: string) -> bool {
        let clean = string(email).trim().lower();
        let throttle_on = Config.get("auth.throttle.enabled", true) == true;
        let max_attempts = int(Config.get("auth.throttle.max_attempts", 5));
        let decay = int(Config.get("auth.throttle.decay_seconds", 300));
        let tkey = "auth:fail:" + clean;
        if throttle_on and max_attempts > 0 {
            let fails = int(Cache.get(tkey, 0));
            if fails >= max_attempts {
                try {
                    Log.warn("[auth] login throttled", {
                        "account": clean, "attempts": fails
                    });
                } catch (_le0) {
                }
                return false;
            }
        }

        let table = string(Config.get("auth.guards.session.table", "users"));
        let username_col = string(Config.get("auth.guards.session.username_column", "email"));
        let password_col = string(
            Config.get("auth.guards.session.password_column", "password")
        );
        let users = DB.table(table).where(username_col, "=", clean).limit(1).get();
        if users.len() == 0 {
            self.record_login_failure(clean, "unknown_account", decay);
            return false;
        }

        let user = users[0];
        if not user.has(password_col) or user[password_col] == null {
            self.record_login_failure(clean, "missing_password_hash", decay);
            return false;
        }
        let hash_val = string(user[password_col]);

        if Hash.check(password, hash_val) {
            if throttle_on {
                try {
                    Cache.forget(tkey);
                } catch (_ce2) {
                }
            }
            if Hash.needs_rehash(hash_val) {
                try {
                    let upgraded = Hash.make(password);
                    DB.table(table).where(username_col, "=", clean).update({
                        password_col: upgraded
                    });
                } catch (_e) {
                }
            }
            self.login(user);
            return true;
        }
        self.record_login_failure(clean, "invalid_password", decay);
        return false;
    }

    private fn sanitize_user(self, row: map) -> map {
        let _ = self;
        let safe = {
        };
        for (k, v) in row {
            if k != "password" and k != "session_payload" and k != "session_last_activity" {
                safe[k] = v;
            }
        }
        return safe;
    }

    // Mint a stateless JWT for a user map and mark the current AuthManager as logged in.
    public fn jwt(self, user: map, ttl: int = 3600) -> string {
        let safe_user = self.sanitize_user(user);
        let token = Jwt.sign(safe_user, ttl);
        self.current_user = safe_user;
        self.current_token = token;
        return token;
    }

    public fn login(self, user: map) {
        // Password hashes must never linger in auth state â€” views and API
        // responses render from this map.
        let safe_user = self.sanitize_user(user);
        self.current_user = safe_user;
        // Unpredictable CSPRNG session token (192 bits)
        self.current_token = "sess_" + hex_encode(random_bytes(24).unwrap());
        // Unpredictable per-session CSRF token (128 bits)
        self.csrf_token = "csrf_" + hex_encode(random_bytes(16).unwrap());

        // Store active session in sessions table if exists. The payload
        // column carries the CSRF token so authenticate_token() can verify
        // form submissions against it.
        try {
            let tbl = self.sessions_table();
            DB.statement(
                "INSERT INTO {tbl} (token, user_id, payload, last_activity) VALUES (?, ?, ?, ?)",
                [self.current_token,
                user["id"],
                self.csrf_token,
                unix_time()]
            );
        } catch (_e) {
            // sessions table optional
        }
    }

    public fn authenticate_token(self, token: string) -> bool {
        if token == "" {
            return false;
        }

        // Stateless JWT fast-path: if token has 3 dot-separated segments, verify HS256 JWT without DB hit
        if token.contains(".") and token.split(".").len() == 3 {
            let claims = Jwt.verify(token);
            if claims != null {
                self.current_user = claims;
                self.current_token = token;
                return true;
            }
            return false;
        }

        try {
            // Server-side session TTL: session.lifetime seconds of inactivity
            // expires a session (config/session.mt).
            let now = unix_time();
            let cutoff = now - self.session_lifetime();
            let tbl = self.sessions_table();
            let rows = DB.select(
                "SELECT u.*, s.payload AS session_payload, s.last_activity AS session_last_activity FROM users u JOIN {tbl} s ON u.id = s.user_id WHERE s.token = ? AND s.last_activity >= ?",
                [token,
                cutoff]
            );
            if rows.len() > 0 {
                let user_row = rows[0];
                let session_payload = "";
                if user_row.has("session_payload") and user_row["session_payload"] != null {
                    session_payload = string(user_row["session_payload"]);
                }
                let last_act = 0;
                if user_row.has("session_last_activity") and user_row["session_last_activity"] != null {
                    last_act = int(user_row["session_last_activity"]);
                }
                // Never expose the password hash through auth state.
                self.current_user = self.sanitize_user(user_row);
                self.current_token = token;
                if session_payload != "" {
                    self.csrf_token = session_payload;
                }
                // Sliding expiration: throttle DB writes to touch_interval seconds (default 60s)
                let touch_interval = int(auth_cfg_snapshot()["touch_interval"]);
                if touch_interval <= 0 or (now - last_act) >= touch_interval {
                    try {
                        DB.statement(
                            "UPDATE {tbl} SET last_activity = ? WHERE token = ?",
                            [now,
                            token]
                        );
                    } catch (_e2) {
                    }
                }
                return true;
            }
            // Expired or unknown token â€” clean it up so dead sessions
            // don't accumulate forever.
            try {
                DB.statement(
                    "DELETE FROM {tbl} WHERE token = ?",
                    [token]
                );
            } catch (_e3) {
            }
        } catch (_e) {
            // fallback
        }
        return false;
    }

    public fn logout(self) {
        if self.current_token != "" and not self.current_token.contains(".") {
            try {
                let tbl = self.sessions_table();
                DB.statement(
                    "DELETE FROM {tbl} WHERE token = ?",
                    [self.current_token]
                );
            } catch (_e) {
            }
        }
        self.current_user = null;
        self.current_token = "";
        self.csrf_token = "";
    }

    // Config-driven knobs (config/auth.mt + config/session.mt)
    // SQL-identifier safety: config-sourced table names are interpolated
    // into raw SQL, so they are validated against [A-Za-z0-9_] before use.
    private fn safe_identifier(self, name: string, fallback: string) -> string {
        let _ = self;
        let allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_";
        let s = string(name).trim();
        if s.len() == 0 {
            return fallback;
        }
        let i = 0;
        while i < s.len() {
            if not allowed.contains(s.slice(i, i + 1)) {
                throw "auth: invalid identifier '{s}' (allowed: A-Z a-z 0-9 _)";
            }
            i = i + 1;
        }
        return s;
    }

    private fn sessions_table(self) -> string {
        return self.safe_identifier(
            string(auth_cfg_snapshot()["sessions_table"]),
            "sessions"
        );
    }

    private fn session_lifetime(self) -> int {
        let _ = self;
        return int(auth_cfg_snapshot()["session_lifetime"]);
    }

    public fn clear(self) {
        self.current_user = null;
        self.current_token = "";
        self.csrf_token = "";
    }

    public fn check(self) -> bool {
        return self.current_user != null;
    }

    public fn guest(self) -> bool {
        return self.current_user == null;
    }

    public fn user(self) -> any {
        return self.current_user;
    }

    public fn id(self) -> any {
        if self.current_user != null and self.current_user.has("id") {
            return self.current_user["id"];
        }
        return null;
    }

    public fn token(self) -> string {
        return self.current_token;
    }

    // CSRF token for this session ("" for guests and Bearer sessions)
    public fn csrf(self) -> string {
        return self.csrf_token;
    }
}

public let Auth = new AuthManager();
