// studio/Session.mt
// Authenticated user session lifecycle manager with Vault token storage and atomic logout wipe.

import "Util" as U;
import "Errors" as errors;
import "State" as state;
import "Bridge" as br;
import "Cache" as cache_mod;
import "Cookies" as cookies_mod;

fn default_clock_ms() -> int {
    try {
        return int(unix_ms());
    } catch (_e) {
        return 0;
    }
}

fn new_session_id(user_id: string, ts: int) -> string {
    let entropy = string(user_id) + ":" + string(ts);
    try {
        let rb = random_bytes(32);
        if rb.is_ok() {
            entropy += ":" + string(rb.unwrap().to_hex());
        }
    } catch (_e0) {
        let _s = _e0;
    }
    try {
        return string(sha256(entropy));
    } catch (_e1) {
        return U.fnv_hex(entropy) + U.fnv_hex(string(ts));
    }
}

/// Manages session metadata in State while isolating secret tokens in Bridge Vault.
public class SessionManager {
    private let jar;
    private let cache;
    private let idle_timeout;
    private let abs_timeout;
    private let active_token;
    private let now_cb;

    fn new (
        cookie_jar = null,
        cache_store = null,
        idle_timeout_ms: int = 1800000,
        abs_timeout_ms: int = 86400000
    ) {
        self.jar = cookie_jar;
        self.cache = cache_store;
        self.idle_timeout = idle_timeout_ms;
        self.abs_timeout = abs_timeout_ms;
        self.active_token = "";
        self.now_cb = null;
    }

    public fn set_now_fn(self, cb) {
        self.now_cb = cb;
    }

    private fn now_ms_val(self) -> int {
        if self.now_cb != null {
            let f = self.now_cb;
            return int(f());
        }
        return default_clock_ms();
    }

    public fn start(self, user_id: string, roles: list = [], secret_token: string = "", meta: map = {
    }) -> map {
        let uid = string(user_id).trim();
        if uid == "" {
            return errors.err_result(
                errors.make("E_SESSION_INVALID", "user_id cannot be empty")
            );
        }
        let now_t = self.now_ms_val();
        let sid = new_session_id(uid, now_t);
        let role_list = [];
        if roles != null and type_of(roles) == "list" {
            for r in roles {
                role_list.push(string(r));
            }
        }
        let pub_session = {
            "id": sid,
            "user_id": uid,
            "roles": role_list,
            "created_at": now_t,
            "last_active_at": now_t,
            "meta": U.deep_copy(meta),
        };
        state.set("__session", pub_session);
        self.active_token = string(secret_token);
        if string(secret_token) != "" {
            let _ok = br.secure_set("session:token", string(secret_token));
        }
        return errors.ok_result(U.deep_copy(pub_session));
    }

    public fn current(self) -> map {
        let cur = state.get_or("__session", null);
        if cur == null or type_of(cur) != "map" or not cur.has("id") {
            return {
            };
        }
        let now_t = self.now_ms_val();
        let created = U.ival(cur, "created_at", 0);
        let last_act = U.ival(cur, "last_active_at", 0);
        if int(self.abs_timeout) > 0 and (now_t - created) >= int(self.abs_timeout) {
            self.revoke();
            return {
            };
        }
        if int(self.idle_timeout) > 0 and (now_t - last_act) >= int(self.idle_timeout) {
            self.revoke();
            return {
            };
        }
        return U.deep_copy(cur);
    }

    public fn is_active(self) -> bool {
        let cur = self.current();
        return cur.has("id") and string(cur["id"]) != "";
    }

    public fn has_role(self, role: string) -> bool {
        let cur = self.current();
        if not cur.has("roles") or type_of(cur["roles"]) != "list" {
            return false;
        }
        let tgt = string(role);
        for r in cur["roles"] {
            if string(r) == tgt {
                return true;
            }
        }
        return false;
    }

    public fn touch(self) -> bool {
        let cur = self.current();
        if not cur.has("id") {
            return false;
        }
        cur["last_active_at"] = self.now_ms_val();
        state.set("__session", cur);
        return true;
    }

    public fn token(self) -> string {
        if not self.is_active() {
            return "";
        }
        return string(self.active_token);
    }

    public fn revoke(self, cache_tags: list = ["auth", "user"]) {
        self.active_token = "";
        state.drop("__session");
        let _vr = br.secure_remove("session:token");
        if self.jar != null {
            self.jar.clear_all();
        }
        if self.cache != null {
            for tag in cache_tags {
                self.cache.invalidate_tag(string(tag));
            }
        }
    }
}

public fn manager(
    cookie_jar = null,
    cache_store = null,
    idle_timeout_ms: int = 1800000,
    abs_timeout_ms: int = 86400000
) -> SessionManager {
    return SessionManager(cookie_jar, cache_store, idle_timeout_ms, abs_timeout_ms);
}

/// Create a standalone SessionManager wired with a CookieJar and MemoryCache.
public fn default_manager(backing_store = null) -> SessionManager {
    return SessionManager(
        cookies_mod.CookieJar(backing_store),
        cache_mod.MemoryCache()
    );
}
