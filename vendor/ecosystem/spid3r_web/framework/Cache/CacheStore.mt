// framework/Cache/CacheStore.mt
// Spid3rWeb Cache Store Drivers (memory, file, database)
//
// All stores implement the same contract:
//   .get(key, default=null)     -> cached value or default (expired = miss)
//   .put(key, value, seconds)   -> store value for `seconds` (0/null = forever)
//   .add(key, value, seconds)   -> store only if key absent/expired (returns bool)
//   .forget(key)                -> remove key
//   .flush()                    -> remove everything
//   .has(key)                   -> bool
//
// Values are serialized with JSON for the file/database drivers, so maps,
// lists, strings, numbers and booleans round-trip. Bytes values are not
// cacheable (documented limitation).

import "framework/Database/DB";
import "framework/Cache/CacheMemory";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

public fn cache_expiration(seconds: any) -> int {
    // null / 0 -> forever (sentinel 0)
    // negative -> already expired (unix_time + negative offset)
    // positive -> unix_time + seconds
    if seconds == null {
        return 0;
    }
    let s = int(seconds);
    if s == 0 {
        return 0;
    }
    return int(unix_time()) + s;
}

public fn cache_is_expired(expires_at: int) -> bool {
    if expires_at == 0 {
        return false;  // forever
    }
    return int(unix_time()) >= expires_at;
}

// json_parse throws on invalid input; this wrapper returns a fallback instead.
// Note: JSON null parses to null — treated as a miss by the stores.
public fn cache_json_parse(text: string, fallback: any) -> any {
    try {
        return json_parse(text);
    } catch (_e) {
        return fallback;
    }
}

// ---------------------------------------------------------------------------
// Memory Cache Store (per-process, thread-safe, bounded LRU/FIFO eviction)
// ---------------------------------------------------------------------------

public class MemoryCacheStore {
    public let items;
    public let max_entries;
    private let store_lock;
    private let access_seq;

    fn new (max_entries: int = 10000) {
        self.items = {
        };
        self.max_entries = max_entries;
        self.store_lock = mutex(true);
        self.access_seq = 0;
    }

    public fn driver_name(self) -> string {
        let _ = self;
        return "memory";
    }

    public fn get(self, key: string, default_val: any = null) -> any {
        let _g = self.store_lock.lock();
        if not self.items.has(key) {
            self.store_lock.unlock();
            return default_val;
        }
        let entry = self.items[key];
        if cache_is_expired(int(entry["expires_at"])) {
            self.items.remove(key);
            self.store_lock.unlock();
            return default_val;
        }
        self.access_seq = self.access_seq + 1;
        entry["touched"] = self.access_seq;
        let val = entry["value"];
        self.store_lock.unlock();
        return val;
    }

    public fn gc(self) -> int {
        let _g = self.store_lock.lock();
        let removed = mem_gc_expired(self.items);
        self.store_lock.unlock();
        return removed;
    }

    public fn put(self, key: string, value: any, seconds: any) -> bool {
        let _g = self.store_lock.lock();
        if not self.items.has(key) {
            mem_evict_lru(self.items, self.max_entries);
        }
        self.access_seq = self.access_seq + 1;
        let ttl_n = if seconds != null and int(seconds) > 0 {
            int(seconds)
        } else {
            0
        };
        self.items[key] = {
            "value": value,
            "expires_at": cache_expiration(seconds),
            "ttl": ttl_n,
            "touched": self.access_seq
        };
        self.store_lock.unlock();
        return true;
    }

    public fn add(self, key: string, value: any, seconds: any) -> bool {
        let _g = self.store_lock.lock();
        if self.items.has(key) {
            if not cache_is_expired(int(self.items[key]["expires_at"])) {
                self.store_lock.unlock();
                return false;
            }
            self.items.remove(key);
        }
        mem_evict_lru(self.items, self.max_entries);
        self.access_seq = self.access_seq + 1;
        let ttl_n = if seconds != null and int(seconds) > 0 {
            int(seconds)
        } else {
            0
        };
        self.items[key] = {
            "value": value,
            "expires_at": cache_expiration(seconds),
            "ttl": ttl_n,
            "touched": self.access_seq
        };
        self.store_lock.unlock();
        return true;
    }

    public fn increment(self, key: string, by: int = 1, ttl_seconds: int = 0) -> int {
        let _g = self.store_lock.lock();
        self.access_seq = self.access_seq + 1;
        let next = mem_increment_entry(
            self.items,
            self.max_entries,
            key,
            by,
            ttl_seconds,
            self.access_seq
        );
        self.store_lock.unlock();
        return next;
    }

    public fn forget(self, key: string) -> bool {
        let _g = self.store_lock.lock();
        if self.items.has(key) {
            self.items.remove(key);
        }
        self.store_lock.unlock();
        return true;
    }

    public fn flush(self) -> bool {
        let _g = self.store_lock.lock();
        self.items = {
        };
        self.store_lock.unlock();
        return true;
    }

    public fn has(self, key: string) -> bool {
        let _g = self.store_lock.lock();
        if not self.items.has(key) {
            self.store_lock.unlock();
            return false;
        }
        let expired = cache_is_expired(int(self.items[key]["expires_at"]));
        if expired {
            self.items.remove(key);
        }
        self.store_lock.unlock();
        return not expired;
    }
}

// ---------------------------------------------------------------------------
// File Cache Store (survives restarts)
// ---------------------------------------------------------------------------
// Entries live in `dir` as sha256(key).json files containing
// {"expires_at": <unix>, "value": <json value>}.

public class FileCacheStore {
    public let dir;

    fn new (path: string = "storage/framework/cache") {
        self.dir = path;
        // Create each path level (dir_create makes one level)
        if not file_exists("storage") {
            dir_create("storage");
        }
        if not file_exists("storage/framework") {
            dir_create("storage/framework");
        }
        if not file_exists(self.dir) {
            dir_create(self.dir);
        }
    }

    public fn driver_name(self) -> string {
        let _ = self;
        return "file";
    }

    fn path_for(self, key: string) -> string {
        return self.dir + "/" + sha256(key) + ".json";
    }

    public fn get(self, key: string, default_val: any = null) -> any {
        let p = self.path_for(key);
        if not file_exists(p) {
            return default_val;
        }
        let res = read_file(p);
        if res.is_err() {
            return default_val;
        }
        let entry = cache_json_parse(res.unwrap(), null);
        if entry == null {
            // Corrupt entry — treat as a miss and clean up
            file_delete(p);
            return default_val;
        }
        if cache_is_expired(int(entry["expires_at"])) {
            file_delete(p);
            return default_val;
        }
        return entry["value"];
    }

    public fn put(self, key: string, value: any, seconds: any) -> bool {
        let entry = {
            "expires_at": cache_expiration(seconds),
            "value": value
        };
        let res = write_file_atomic(self.path_for(key), json_write(entry));
        return res.is_ok();
    }

    public fn gc(self) -> int {
        let res = list_dir(self.dir);
        if res.is_err() {
            return 0;
        }
        let removed = 0;
        for name in res.unwrap() {
            let n = string(name);
            if not n.ends_with(".json") {
                continue;
            }
            let p = "{self.dir}/{n}";
            let r = read_file(p);
            if r.is_err() {
                continue;
            }
            let entry = cache_json_parse(r.unwrap(), null);
            if entry == null or cache_is_expired(int(entry["expires_at"])) {
                if file_delete(p).is_ok() {
                    removed = removed + 1;
                }
            }
        }
        return removed;
    }

    public fn forget(self, key: string) -> bool {
        let p = self.path_for(key);
        if file_exists(p) {
            file_delete(p);
        }
        return true;
    }

    public fn flush(self) -> bool {
        let res = list_dir(self.dir);
        if res.is_err() {
            return false;
        }
        for name in res.unwrap() {
            let n = string(name);
            if n.ends_with(".json") {
                file_delete(self.dir + "/" + n);
            }
        }
        return true;
    }

    public fn has(self, key: string) -> bool {
        let p = self.path_for(key);
        if not file_exists(p) {
            return false;
        }
        let res = read_file(p);
        if res.is_err() {
            return false;
        }
        let entry = cache_json_parse(res.unwrap(), null);
        if entry == null {
            return false;
        }
        return not cache_is_expired(int(entry["expires_at"]));
    }

    // Remaining TTL (seconds); 0 when missing/expired/forever — lets facade
    // increment() preserve windows seeded by Cache.add instead of freezing them.
    public fn seconds_left(self, key: string) -> int {
        let p = self.path_for(key);
        if not file_exists(p) {
            return 0;
        }
        let res = read_file(p);
        if res.is_err() {
            return 0;
        }
        let entry = cache_json_parse(res.unwrap(), null);
        if entry == null {
            return 0;
        }
        let exp = int(entry["expires_at"]);
        if exp <= 0 {
            return 0;  // stored forever — rewrites keep forever
        }
        let left = exp - int(unix_time());
        if left < 1 {
            return 0;  // already expired — callers re-seed via Cache.missing
        }
        return left;
    }
}

// ---------------------------------------------------------------------------
// Database Cache Store (shared across processes; all 4 SQL engines)
// ---------------------------------------------------------------------------

public class DatabaseCacheStore {
    private let table_ready;

    fn new () {
        self.table_ready = false;
    }

    public fn driver_name(self) -> string {
        let _ = self;
        return "database";
    }

    fn ensure_table(self) {
        if self.table_ready {
            return;
        }
        // Portable DDL. SQLite and PostgreSQL accept TEXT PRIMARY KEY;
        // MySQL/MariaDB require a key length, so the key column must be
        // VARCHAR(255) there (255*4 bytes = under the 3072-byte InnoDB
        // index limit with utf8mb4).
        let key_column = "TEXT";
        let d = DB.driver_name();
        if d == "mysql" or d == "mariadb" {
            key_column = "VARCHAR(255)";
        }
        DB.statement(
            "CREATE TABLE IF NOT EXISTS cache (" +
            "cache_key " + key_column + " NOT NULL PRIMARY KEY, " +
            "cache_value TEXT NOT NULL, " +
            "expiration INTEGER NOT NULL)"
        );
        self.table_ready = true;
    }

    public fn get(self, key: string, default_val: any = null) -> any {
        self.ensure_table();
        let rows = DB.table("cache").where("cache_key", "=", key).limit(1).get();
        if rows.len() == 0 {
            return default_val;
        }
        let row = rows[0];
        if cache_is_expired(int(row["expiration"])) {
            self.forget(key);
            return default_val;
        }
        let parsed = cache_json_parse(string(row["cache_value"]), null);
        if parsed == null {
            self.forget(key);
            return default_val;
        }
        return parsed;
    }

    public fn put(self, key: string, value: any, seconds: any) -> bool {
        self.ensure_table();
        let exp = cache_expiration(seconds);
        // Portable upsert: delete-then-insert
        DB.table("cache").where("cache_key", "=", key).delete();
        DB.table("cache").insert({
            "cache_key": key,
            "cache_value": json_write(value),
            "expiration": exp
        });
        return true;
    }

    public fn add(self, key: string, value: any, seconds: any) -> bool {
        self.ensure_table();
        if self.has(key) {
            return false;
        }
        return self.put(key, value, seconds);
    }

    public fn forget(self, key: string) -> bool {
        self.ensure_table();
        DB.table("cache").where("cache_key", "=", key).delete();
        return true;
    }

    public fn flush(self) -> bool {
        self.ensure_table();
        DB.statement("DELETE FROM cache");
        return true;
    }

    public fn has(self, key: string) -> bool {
        self.ensure_table();
        let rows = DB.table("cache").where("cache_key", "=", key).limit(1).get();
        if rows.len() == 0 {
            return false;
        }
        if cache_is_expired(int(rows[0]["expiration"])) {
            self.forget(key);
            return false;
        }
        return true;
    }

    public fn gc(self) -> int {
        self.ensure_table();
        let now = int(unix_time());
        let res = DB.connection().run(
            "DELETE FROM cache WHERE expiration > 0 AND expiration <= ?",
            [now]
        );
        return int(res["changes"]);
    }

    // Remaining TTL (seconds); 0 when missing/expired/forever. See FileCacheStore.seconds_left.
    public fn seconds_left(self, key: string) -> int {
        self.ensure_table();
        let rows = DB.table("cache").where("cache_key", "=", key).limit(1).get();
        if rows.len() == 0 {
            return 0;
        }
        let exp = int(rows[0]["expiration"]);
        if exp <= 0 {
            return 0;
        }
        let left = exp - int(unix_time());
        if left < 1 {
            return 0;
        }
        return left;
    }
}
