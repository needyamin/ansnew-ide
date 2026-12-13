// studio/Cache.mt
// L1 LRU+TTL MemoryCache and L2 SWR PersistentCache over interface Store.

import "Util" as U;
import "Store" as store_mod;

public interface CacheStore {
    fn get(self, key: string) -> any;
    fn has(self, key: string) -> bool;
    fn set(self, key: string, val, ttl_ms: int = 300000, tags: list = []);
    fn delete(self, key: string) -> bool;
    fn invalidate_tag(self, tag: string) -> int;
    fn clear(self);
    fn stats(self) -> map;
}

fn default_clock_ms() -> int {
    try {
        return int(unix_ms());
    } catch (_e) {
        return 0;
    }
}

fn list_has_str(xs: list, target: string) -> bool {
    if xs == null or type_of(xs) != "list" {
        return false;
    }
    for x in xs {
        if string(x) == target {
            return true;
        }
    }
    return false;
}

fn is_expired_rec(rec: map, now_t: int) -> bool {
    let exp = U.ival(rec, "exp", 0);
    return exp > 0 and now_t >= exp;
}

/// Bounded in-memory LRU + TTL + Tag cache (L1).
public class MemoryCache implements CacheStore {
    private let items;
    private let max_entries;
    private let default_ttl;
    private let seq;
    private let hit_count;
    private let miss_count;
    private let eviction_count;
    private let now_cb;

    fn new (max_entries: int = 128, default_ttl_ms: int = 300000) {
        self.items = {
        };
        self.max_entries = if max_entries > 0 {
            max_entries } else {
            1
        };
        self.default_ttl = if default_ttl_ms >= 0 {
            default_ttl_ms } else {
            0
        };
        self.seq = 0;
        self.hit_count = 0;
        self.miss_count = 0;
        self.eviction_count = 0;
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

    public fn get(self, key: string) -> any {
        let k = string(key);
        if not self.items.has(k) {
            self.miss_count = int(self.miss_count) + 1;
            return null;
        }
        let rec = self.items[k];
        if is_expired_rec(rec, self.now_ms_val()) {
            let _rm = self.items.remove(k);
            self.miss_count = int(self.miss_count) + 1;
            return null;
        }
        self.seq = int(self.seq) + 1;
        rec["seq"] = int(self.seq);
        self.items[k] = rec;
        self.hit_count = int(self.hit_count) + 1;
        return U.deep_copy(rec["v"]);
    }

    public fn has(self, key: string) -> bool {
        let k = string(key);
        if not self.items.has(k) {
            return false;
        }
        let rec = self.items[k];
        if is_expired_rec(rec, self.now_ms_val()) {
            let _rm = self.items.remove(k);
            return false;
        }
        return true;
    }

    private fn evict_lru(self) {
        let oldest_k = "";
        let oldest_seq = -1;
        for (k, rec) in self.items {
            let s = U.ival(rec, "seq", 0);
            if oldest_k == "" or s < oldest_seq {
                oldest_k = string(k);
                oldest_seq = s;
            }
        }
        if oldest_k != "" {
            let _rm = self.items.remove(oldest_k);
            self.eviction_count = int(self.eviction_count) + 1;
        }
    }

    public fn set(self, key: string, val, ttl_ms: int = -1, tags: list = []) {
        let k = string(key);
        let eff_ttl = if ttl_ms >= 0 {
            ttl_ms } else {
            int(self.default_ttl)
        };
        let exp = if eff_ttl > 0 {
            self.now_ms_val() + eff_ttl } else {
            0
        };
        if not self.items.has(k) and self.items.len() >= int(self.max_entries) {
            self.prune();
            while self.items.len() >= int(self.max_entries) {
                self.evict_lru();
            }
        }
        self.seq = int(self.seq) + 1;
        let tag_list = [];
        if tags != null and type_of(tags) == "list" {
            for t in tags {
                tag_list.push(string(t));
            }
        }
        self.items[k] = {
            "v": U.deep_copy(val),
            "exp": exp,
            "tags": tag_list,
            "seq": int(self.seq),
        };
    }

    public fn delete(self, key: string) -> bool {
        let k = string(key);
        if self.items.has(k) {
            let _rm = self.items.remove(k);
            return true;
        }
        return false;
    }

    public fn invalidate_tag(self, tag: string) -> int {
        let tgt = string(tag);
        let to_del = [];
        for (k, rec) in self.items {
            if list_has_str(rec["tags"], tgt) {
                to_del.push(string(k));
            }
        }
        for dk in to_del {
            let _rm = self.items.remove(dk);
        }
        return to_del.len();
    }

    public fn invalidate_prefix(self, prefix: string) -> int {
        let p = string(prefix);
        let to_del = [];
        for (k, _rec) in self.items {
            if string(k).starts_with(p) {
                to_del.push(string(k));
            }
        }
        for dk in to_del {
            let _rm = self.items.remove(dk);
        }
        return to_del.len();
    }

    public fn prune(self) -> int {
        let now_t = self.now_ms_val();
        let to_del = [];
        for (k, rec) in self.items {
            if is_expired_rec(rec, now_t) {
                to_del.push(string(k));
            }
        }
        for dk in to_del {
            let _rm = self.items.remove(dk);
        }
        return to_del.len();
    }

    public fn remember(self, key: string, ttl_ms: int, tags: list, loader) -> any {
        if self.has(key) {
            return self.get(key);
        }
        self.miss_count = int(self.miss_count) + 1;
        let fresh = loader();
        if fresh != null {
            self.set(key, fresh, ttl_ms, tags);
        }
        return U.deep_copy(fresh);
    }

    public fn clear(self) {
        self.items = {
        };
    }

    public fn stats(self) -> map {
        return {
            "hits": int(self.hit_count),
            "misses": int(self.miss_count),
            "evictions": int(self.eviction_count),
            "size": self.items.len(),
            "max_entries": int(self.max_entries),
        };
    }
}

/// Persistent Store-backed cache with Stale-While-Revalidate (SWR) support (L2).
public class PersistentCache implements CacheStore {
    private let backing;
    private let ns;
    private let default_ttl;
    private let stale_ttl;
    private let hit_count;
    private let miss_count;
    private let now_cb;

    fn new (
        backing_store,
        ns: string = "__cache__",
        default_ttl_ms: int = 300000,
        stale_ttl_ms: int = 3600000
    ) {
        self.backing = backing_store;
        self.ns = string(ns);
        self.default_ttl = if default_ttl_ms >= 0 {
            default_ttl_ms } else {
            0
        };
        self.stale_ttl = if stale_ttl_ms >= 0 {
            stale_ttl_ms } else {
            0
        };
        self.hit_count = 0;
        self.miss_count = 0;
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

    private fn store_key(self, key: string) -> string {
        return string(self.ns) + ":" + string(key);
    }

    private fn index_key(self) -> string {
        return string(self.ns) + ":__keys";
    }

    private fn load_keys(self) -> list {
        let ks = self.backing.get(self.index_key(), []);
        if type_of(ks) == "list" {
            return ks;
        }
        return [];
    }

    private fn track_key(self, key: string) {
        let ks = self.load_keys();
        if not list_has_str(ks, key) {
            ks.push(key);
            self.backing.set(self.index_key(), ks);
        }
    }

    private fn untrack_key(self, key: string) {
        let ks = self.load_keys();
        let next = [];
        let changed = false;
        for k in ks {
            if string(k) == key {
                changed = true;
            } else {
                next.push(string(k));
            }
        }
        if changed {
            self.backing.set(self.index_key(), next);
        }
    }

    public fn get_entry(self, key: string) -> map {
        let raw = self.backing.get(self.store_key(key), null);
        if raw == null or type_of(raw) != "map" {
            return {
                "status": "miss", "value": null
            };
        }
        let now_t = self.now_ms_val();
        let exp = U.ival(raw, "exp", 0);
        let sexp = U.ival(raw, "stale_exp", 0);
        if exp > 0 and now_t >= exp {
            if sexp > 0 and now_t < sexp {
                return {
                    "status": "stale", "value": U.deep_copy(U.prop(raw, "v"))
                };
            }
            self.delete(key);
            return {
                "status": "miss", "value": null
            };
        }
        return {
            "status": "hit", "value": U.deep_copy(U.prop(raw, "v"))
        };
    }

    public fn get(self, key: string) -> any {
        let res = self.get_entry(key);
        if string(res["status"]) == "hit" {
            self.hit_count = int(self.hit_count) + 1;
            return res["value"];
        }
        self.miss_count = int(self.miss_count) + 1;
        return null;
    }

    public fn has(self, key: string) -> bool {
        let res = self.get_entry(key);
        return string(res["status"]) == "hit";
    }

    public fn set(self, key: string, val, ttl_ms: int = -1, tags: list = []) {
        let eff_ttl = if ttl_ms >= 0 {
            ttl_ms } else {
            int(self.default_ttl)
        };
        self.set_swr(key, val, eff_ttl, int(self.stale_ttl), tags);
    }

    public fn set_swr(
        self,
        key: string,
        val,
        ttl_ms: int,
        stale_ttl_ms: int,
        tags: list = []
    ) {
        let now_t = self.now_ms_val();
        let exp = if ttl_ms > 0 {
            now_t + ttl_ms } else {
            0
        };
        let sexp = if exp > 0 and stale_ttl_ms > 0 {
            exp + stale_ttl_ms } else {
            0
        };
        let tag_list = [];
        if tags != null and type_of(tags) == "list" {
            for t in tags {
                tag_list.push(string(t));
            }
        }
        self.backing.set(self.store_key(key), {
            "v": U.deep_copy(val),
            "exp": exp,
            "stale_exp": sexp,
            "tags": tag_list,
        });
        self.track_key(string(key));
    }

    public fn remember_swr(
        self,
        key: string,
        ttl_ms: int,
        stale_ttl_ms: int,
        tags: list,
        loader
    ) -> any {
        let ent = self.get_entry(key);
        let st = string(ent["status"]);
        if st == "hit" {
            self.hit_count = int(self.hit_count) + 1;
            return ent["value"];
        }
        self.miss_count = int(self.miss_count) + 1;
        let loaded = null;
        try {
            loaded = loader();
        } catch (_e) {
            loaded = null;
        }
        if loaded != null {
            self.set_swr(key, loaded, ttl_ms, stale_ttl_ms, tags);
            return U.deep_copy(loaded);
        }
        if st == "stale" {
            return ent["value"];
        }
        return null;
    }

    public fn delete(self, key: string) -> bool {
        let sk = self.store_key(key);
        let existed = self.backing.get(sk, null) != null;
        self.backing.remove(sk);
        self.untrack_key(string(key));
        return existed;
    }

    public fn invalidate_tag(self, tag: string) -> int {
        let tgt = string(tag);
        let ks = self.load_keys();
        let removed = 0;
        for k in ks {
            let raw = self.backing.get(self.store_key(string(k)), null);
            if raw != null and type_of(raw) == "map" and list_has_str(raw["tags"], tgt) {
                self.delete(string(k));
                removed += 1;
            }
        }
        return removed;
    }

    public fn prune(self) -> int {
        let now_t = self.now_ms_val();
        let ks = self.load_keys();
        let removed = 0;
        for k in ks {
            let raw = self.backing.get(self.store_key(string(k)), null);
            if raw == null or type_of(raw) != "map" {
                self.delete(string(k));
                removed += 1;
                continue;
            }
            let exp = U.ival(raw, "exp", 0);
            let sexp = U.ival(raw, "stale_exp", 0);
            let hard_exp = if sexp > exp {
                sexp } else {
                exp
            };
            if hard_exp > 0 and now_t >= hard_exp {
                self.delete(string(k));
                removed += 1;
            }
        }
        return removed;
    }

    public fn clear(self) {
        let ks = self.load_keys();
        for k in ks {
            self.backing.remove(self.store_key(string(k)));
        }
        self.backing.remove(self.index_key());
    }

    public fn stats(self) -> map {
        let ks = self.load_keys();
        return {
            "hits": int(self.hit_count),
            "misses": int(self.miss_count),
            "size": ks.len(),
        };
    }
}

public fn memory_cache(max_entries: int = 128, default_ttl_ms: int = 300000) -> MemoryCache {
    return MemoryCache(max_entries, default_ttl_ms);
}

public fn persistent_cache(
    backing_store,
    ns: string = "__cache__",
    default_ttl_ms: int = 300000,
    stale_ttl_ms: int = 3600000
) -> PersistentCache {
    return PersistentCache(backing_store, ns, default_ttl_ms, stale_ttl_ms);
}

/// Create a PersistentCache backed by an isolated in-memory Store (ideal for tests).
public fn memory_backed_cache(ns: string = "__cache__") -> PersistentCache {
    return PersistentCache(store_mod.MemoryStore(), ns);
}
