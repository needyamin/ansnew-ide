// framework/Session/Session.mt
// Spid3rWeb General-Purpose Session & Flash Store
//
// Provides key-value session storage and one-request flash messages:
//   req.session().put("cart_count", 3);
//   req.session().flash("status", "Profile updated!");
//   let msg = req.session().get_flash("status", "");

import "framework/Cache/Cache";
import "framework/Foundation/Config";
import "framework/Http/CookieJar";
import "framework/Http/Response";

let _sess_cfg_lock = mutex(true);
let _sess_cfg_snap = {
    "ver": -1,
    "store_cookie_env": "SPID3R_SID_COOKIE",
    "store_cookie": "spid3r_sid",
    "lifetime": 86_400
};

fn sess_cfg_snapshot() -> map {
    let cur = Config.version;
    if _sess_cfg_snap["ver"] == cur {
        return _sess_cfg_snap;
    }
    let env_key = string(Config.get("session.store_cookie_env", "SPID3R_SID_COOKIE")).trim();
    let cfg_c = string(Config.get("session.store_cookie", "spid3r_sid")).trim();
    let ttl = int(Config.get("session.lifetime", 86_400));
    let _g = _sess_cfg_lock.lock();
    try {
        _sess_cfg_snap["store_cookie_env"] = env_key;
        _sess_cfg_snap["store_cookie"] = if cfg_c != "" {
            cfg_c
        } else {
            "spid3r_sid"
        };
        _sess_cfg_snap["lifetime"] = ttl;
        _sess_cfg_snap["ver"] = cur;
    } finally {
        _sess_cfg_lock.unlock();
    }
    return _sess_cfg_snap;
}

/// Resolve the configured cookie name for the cache-backed SessionStore.
public fn resolve_session_store_cookie() -> string {
    let snap = sess_cfg_snapshot();
    let env_key = string(snap["store_cookie_env"]);
    if env_key != "" {
        let ev = env(env_key).unwrap_or("").trim();
        if ev != "" {
            return ev;
        }
    }
    return string(snap["store_cookie"]);
}

/// General-purpose key-value session and one-time flash store backed by Cache and HttpOnly cookies.
public class SessionStore {
    public let id;
    public let data;
    private let dirty;
    private let new_cookie;

    fn new (existing_id: string = "") {
        self.id = existing_id;
        self.data = {
        };
        self.dirty = false;
        self.new_cookie = false;

        if self.id != "" {
            let stored = Cache.get("session:" + self.id, null);
            if stored != null and type_of(stored) == "map" {
                self.data = stored;
            }
        }
    }

    fn ensure_id(self) {
        if self.id == "" {
            self.id = "sid_" + hex_encode(random_bytes(16).unwrap());
            self.new_cookie = true;
        }
    }

    /// Mint a fresh CSPRNG session ID (session fixation defense after privilege/auth transitions).
    public fn regenerate(self, destroy_old: bool = true) -> SessionStore {
        let old_id = self.id;
        if destroy_old and old_id != "" {
            Cache.forget("session:" + old_id);
        }
        self.id = "sid_" + hex_encode(random_bytes(16).unwrap());
        self.new_cookie = true;
        self.dirty = true;
        return self;
    }

    public fn is_dirty(self) -> bool {
        return self.dirty;
    }

    public fn get(self, key: string, default_val: any = null) -> any {
        if self.data.has(key) {
            return self.data[key];
        }
        return default_val;
    }

    public fn put(self, key: string, value: any) -> SessionStore {
        self.ensure_id();
        self.data[key] = value;
        self.dirty = true;
        return self;
    }

    public fn has(self, key: string) -> bool {
        return self.data.has(key) and self.data[key] != null;
    }

    public fn forget(self, key: string) -> SessionStore {
        if self.data.has(key) {
            self.data.remove(key);
            self.dirty = true;
        }
        return self;
    }

    public fn all(self) -> map {
        return self.data;
    }

    public fn flush(self) -> SessionStore {
        self.data = {
        };
        if self.id != "" {
            Cache.forget("session:" + self.id);
        }
        self.dirty = true;
        return self;
    }

    // Store a flash value for the next request.
    public fn flash(self, key: string, value: any) -> SessionStore {
        self.ensure_id();
        let flash_bag = {
        };
        if self.data.has("__flash__") and type_of(self.data["__flash__"]) == "map" {
            flash_bag = self.data["__flash__"];
        }
        flash_bag[key] = value;
        self.data["__flash__"] = flash_bag;
        self.dirty = true;
        return self;
    }

    // Retrieve and consume a flash value (one-time read).
    public fn get_flash(self, key: string, default_val: any = null) -> any {
        if self.data.has("__flash__") and type_of(self.data["__flash__"]) == "map" {
            let flash_bag = self.data["__flash__"];
            if flash_bag.has(key) {
                let val = flash_bag[key];
                flash_bag.remove(key);
                self.data["__flash__"] = flash_bag;
                self.dirty = true;
                return val;
            }
        }
        return default_val;
    }

    public fn has_flash(self, key: string) -> bool {
        if self.data.has("__flash__") and type_of(self.data["__flash__"]) == "map" {
            return self.data["__flash__"].has(key);
        }
        return false;
    }

    public fn save(self) {
        if self.id != "" and self.dirty {
            let ttl = int(sess_cfg_snapshot()["lifetime"]);
            Cache.put("session:" + self.id, self.data, ttl);
            self.dirty = false;
        }
    }

    public fn commit_to_http(self, http_map: map, is_https: bool = false) {
        if not self.dirty {
            return;
        }
        self.save();
        if self.new_cookie and type_of(http_map) == "map" and http_map.has("headers") {
            let ttl = int(sess_cfg_snapshot()["lifetime"]);
            let cookie_str = format_cookie_header(
                resolve_session_store_cookie(),
                self.id,
                "/",
                ttl,
                null,
                is_https
            );
            append_http_header(http_map, "set-cookie", cookie_str);
            self.new_cookie = false;
        }
    }
}
