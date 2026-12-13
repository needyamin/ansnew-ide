// framework/Cache/CacheMemory.mt
// Extracted LRU eviction, session-key protection, and TTL-safe increment helpers
// for MemoryCacheStore (keeps CacheStore.mt well below the 500-line CI limit).

public fn mem_is_expired(expires_at: int) -> bool {
    if expires_at == 0 {
        return false;
    }
    return int(unix_time()) >= expires_at;
}

public fn mem_expiration(seconds: any) -> int {
    if seconds == null {
        return 0;
    }
    let s = int(seconds);
    if s == 0 {
        return 0;
    }
    return int(unix_time()) + s;
}

/// O(1) bounded K-candidate approximated LRU eviction: sweeps expired candidates first,
/// then evicts the least-recently-used non-`session:` key before ever touching live sessions.
public fn mem_evict_lru(items: map, max_entries: int) {
    if max_entries <= 0 or items.len() < max_entries {
        return;
    }
    let rounds = 0;
    while items.len() >= max_entries and rounds < 4 {
        rounds += 1;
        let victim = "";
        let oldest_seq = -1;
        let sess_victim = "";
        let sess_oldest = -1;
        let expired = [];
        let checked = 0;
        for (k, entry) in items {
            let ks = string(k);
            if mem_is_expired(int(entry["expires_at"])) {
                expired.push(ks);
            } else {
                let seq = if entry.has("touched") {
                    int(entry["touched"])
                } else {
                    0
                };
                if ks.starts_with("session:") {
                    if sess_oldest == -1 or seq < sess_oldest {
                        sess_oldest = seq;
                        sess_victim = ks;
                    }
                } else {
                    if oldest_seq == -1 or seq < oldest_seq {
                        oldest_seq = seq;
                        victim = ks;
                    }
                }
            }
            checked += 1;
            if checked >= 16 and (victim != "" or expired.len() > 0) {
                break;
            }
        }
        for ek in expired {
            if items.has(ek) {
                items.remove(ek);
            }
        }
        if items.len() < max_entries {
            break;
        }
        if victim != "" and items.has(victim) {
            items.remove(victim);
        } elif sess_victim != "" and items.has(sess_victim) {
            items.remove(sess_victim);
        } else {
            break;
        }
    }
}

public fn mem_gc_expired(items: map) -> int {
    let removed = 0;
    let keys = items.keys();
    for k in keys {
        if items.has(k) and mem_is_expired(int(items[k]["expires_at"])) {
            items.remove(k);
            removed = removed + 1;
        }
    }
    return removed;
}

/// Increment a counter entry without silently turning an expired TTL entry into a forever key.
public fn mem_increment_entry(
    items: map,
    max_entries: int,
    key: string,
    by: int,
    ttl_seconds: int,
    seq: int
) -> int {
    let current = 0;
    let exp = 0;
    let ttl_val = if ttl_seconds > 0 {
        ttl_seconds
    } else {
        0
    };
    if items.has(key) {
        let entry = items[key];
        let prev_exp = int(entry["expires_at"]);
        if not mem_is_expired(prev_exp) {
            current = int(entry["value"]);
            exp = prev_exp;
            if entry.has("ttl") {
                ttl_val = int(entry["ttl"]);
            }
        } else {
            let prev_ttl = if entry.has("ttl") {
                int(entry["ttl"])
            } else {
                0
            };
            items.remove(key);
            if ttl_val <= 0 and prev_ttl > 0 {
                ttl_val = prev_ttl;
            }
            if ttl_val > 0 {
                exp = mem_expiration(ttl_val);
            }
        }
    } else {
        mem_evict_lru(items, max_entries);
        if ttl_val > 0 {
            exp = mem_expiration(ttl_val);
        }
    }
    let next = current + by;
    items[key] = {
        "value": next,
        "expires_at": exp,
        "ttl": ttl_val,
        "touched": seq
    };
    return next;
}
