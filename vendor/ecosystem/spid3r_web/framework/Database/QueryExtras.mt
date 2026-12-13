// framework/Database/QueryExtras.mt
// Decoupled in-memory query cache, spec builders, pagination, and eager-loading helpers.

import "Connection";

public fn qb_make_eager_spec(
    as_key: string,
    table: string,
    fk: string,
    kind: string,
    owner: string
) -> map {
    return {
        "as": as_key,
        "table": sql_check_identifier(table),
        "fk": sql_check_identifier(fk),
        "kind": kind,
        "owner": sql_check_identifier(owner)
    };
}

public fn qb_make_join_spec(
    join_type: string,
    table: string,
    first_col: string,
    op: string,
    second_col: any
) -> map {
    sql_check_identifier(table);
    sql_check_identifier(first_col);
    let sec = second_col;
    let oper = op;
    if sec != null {
        sql_check_identifier(sec);
    } else {
        sec = oper;
        oper = "=";
    }
    return {
        "type": join_type, "table": table, "first": first_col, "op": oper, "second": sec
    };
}

let _qcache_lock = mutex(true);
let _qcache_store = {
    "external": null,
    "entries": {
    }
    ,
    "max_entries": 1024,
    "seq": 0
};

public fn qb_set_cache_store(store: any) {
    let _g = _qcache_lock.lock();
    _qcache_store["external"] = store;
    _qcache_lock.unlock();
}

public fn qb_set_cache_max_entries(limit: int) {
    let _g = _qcache_lock.lock();
    _qcache_store["max_entries"] = if limit > 0 {
        limit
    } else {
        1024
    };
    _qcache_lock.unlock();
}

public fn qb_cache_size() -> int {
    let _g = _qcache_lock.lock();
    let n = _qcache_store["entries"].len();
    _qcache_lock.unlock();
    return n;
}

public fn qb_flush_cache(prefix: string = "") {
    let _g = _qcache_lock.lock();
    let ext = _qcache_store["external"];
    if prefix == "" {
        _qcache_store["entries"] = {
        };
    } else {
        let kept = {
        };
        let cur = _qcache_store["entries"];
        for (k, v) in cur {
            if not string(k).starts_with(prefix) {
                kept[k] = v;
            }
        }
        _qcache_store["entries"] = kept;
    }
    _qcache_lock.unlock();
    if ext != null and prefix == "" {
        ext.flush();
    }
}

public fn qb_cache_get(key: string) -> any {
    let _g = _qcache_lock.lock();
    let ext = _qcache_store["external"];
    if ext != null {
        _qcache_lock.unlock();
        return ext.get(key, null);
    }
    let entries = _qcache_store["entries"];
    if entries.has(key) {
        let item = entries[key];
        let exp = int(item["exp"]);
        if exp == 0 or unix_time() <= exp {
            let seq = int(_qcache_store["seq"]) + 1;
            _qcache_store["seq"] = seq;
            item["touched"] = seq;
            let val = item["val"];
            _qcache_lock.unlock();
            return val;
        }
        entries.remove(key);
    }
    _qcache_lock.unlock();
    return null;
}

// O(1) bounded K-candidate approximated LRU eviction under lock (avoids O(n) scans at capacity).
fn _qcache_evict_locked(entries: map, max_entries: int) {
    let now = unix_time();
    let victim = "";
    let oldest_seq = -1;
    let expired = [];
    let checked = 0;
    for (k, v) in entries {
        let exp = int(v["exp"]);
        if exp > 0 and now > exp {
            expired.push(k);
        } else {
            let ts = int(v["touched"]);
            if oldest_seq == -1 or ts < oldest_seq {
                oldest_seq = ts;
                victim = string(k);
            }
        }
        checked += 1;
        if checked >= 16 {
            break;
        }
    }
    for ek in expired {
        entries.remove(ek);
    }
    if entries.len() >= max_entries and victim != "" and entries.has(victim) {
        entries.remove(victim);
    }
}

public fn qb_cache_put(key: string, val: any, ttl_seconds: int) {
    let _g = _qcache_lock.lock();
    let ext = _qcache_store["external"];
    if ext != null {
        _qcache_lock.unlock();
        ext.put(key, val, ttl_seconds);
        return;
    }
    let entries = _qcache_store["entries"];
    let max_entries = int(_qcache_store["max_entries"]);
    if not entries.has(key) and entries.len() >= max_entries {
        _qcache_evict_locked(entries, max_entries);
    }
    let exp = 0;
    if ttl_seconds > 0 {
        exp = unix_time() + ttl_seconds;
    }
    let seq = int(_qcache_store["seq"]) + 1;
    _qcache_store["seq"] = seq;
    entries[key] = {
        "val": val, "exp": exp, "touched": seq
    };
    _qcache_lock.unlock();
}

public fn apply_qb_eager_loads(db_manager: any, eager_loads: list, rows: list) -> list {
    if eager_loads.len() == 0 or rows.len() == 0 {
        return rows;
    }
    let ei = 0;
    let en = eager_loads.len();
    while ei < en {
        let rel = eager_loads[ei];
        let as_key = rel["as"];
        let rtable = rel["table"];
        let fk = rel["fk"];
        let owner = rel["owner"];
        let kind = rel["kind"];

        if kind == "belongsTo" {
            let ids = [];
            let seen = {
            };
            let ri = 0;
            while ri < rows.len() {
                let r = rows[ri];
                if r.has(fk) and r[fk] != null {
                    let k = string(r[fk]);
                    if not seen.has(k) {
                        seen[k] = true;
                        ids.push(r[fk]);
                    }
                }
                ri += 1;
            }
            let by_id = {
            };
            if ids.len() > 0 {
                let parents = db_manager.table(rtable).whereIn(owner, ids).get();
                for p in parents {
                    if p.has(owner) {
                        by_id[string(p[owner])] = p;
                    }
                }
            }
            let ri2 = 0;
            while ri2 < rows.len() {
                let r = rows[ri2];
                if r.has(fk) and r[fk] != null and by_id.has(string(r[fk])) {
                    r[as_key] = by_id[string(r[fk])];
                } else {
                    r[as_key] = null;
                }
                ri2 += 1;
            }
        } else {
            let ids = [];
            let seen = {
            };
            let ri = 0;
            while ri < rows.len() {
                let r = rows[ri];
                if r.has(owner) and r[owner] != null {
                    let k = string(r[owner]);
                    if not seen.has(k) {
                        seen[k] = true;
                        ids.push(r[owner]);
                    }
                }
                ri += 1;
            }
            let grouped = {
            };
            if ids.len() > 0 {
                let children = db_manager.table(rtable).whereIn(fk, ids).get();
                for ch in children {
                    if ch.has(fk) and ch[fk] != null {
                        let ck = string(ch[fk]);
                        if not grouped.has(ck) {
                            grouped[ck] = [];
                        }
                        grouped[ck].push(ch);
                    }
                }
            }
            let ri2 = 0;
            while ri2 < rows.len() {
                let r = rows[ri2];
                let ok_val = "";
                if r.has(owner) and r[owner] != null {
                    ok_val = string(r[owner]);
                }
                if ok_val != "" and grouped.has(ok_val) {
                    r[as_key] = grouped[ok_val];
                } else {
                    r[as_key] = [];
                }
                ri2 += 1;
            }
        }
        ei += 1;
    }
    return rows;
}

public fn qb_exec_paginate(qb: any, page: int, per_page: int) -> map {
    if page < 1 {
        page = 1;
    }
    if per_page < 1 {
        per_page = 1;
    }
    if per_page > 100 {
        per_page = 100;
    }
    let total = qb.count();
    let last_page = int((total + per_page - 1) / per_page);
    if last_page < 1 {
        last_page = 1;
    }
    let offset = (page - 1) * per_page;
    let rows = qb.exec_window(per_page, offset);
    let from = offset + 1;
    let to = offset + rows.len();
    if rows.len() == 0 {
        from = 0;
        to = 0;
    }
    return {
        "data": rows,
        "total": total,
        "page": page,
        "per_page": per_page,
        "last_page": last_page,
        "from": from,
        "to": to,
        "has_more": page < last_page
    };
}

public fn qb_exec_cursor_paginate(
    qb: any,
    cursor: any,
    per_page: int,
    column: string,
    direction: string
) -> map {
    if per_page < 1 {
        per_page = 1;
    }
    if per_page > 100 {
        per_page = 100;
    }
    let dir = string(direction).upper();
    if dir != "ASC" and dir != "DESC" {
        dir = "DESC";
    }
    if cursor != null and string(cursor).trim() != "" {
        let cmp = if dir == "DESC" {
            "<"
        } else {
            ">"
        };
        qb.where(column, cmp, cursor);
    }
    qb.orderBy(column, dir);
    let rows = qb.exec_window(per_page + 1, 0);
    let has_more = rows.len() > per_page;
    if has_more {
        rows.pop();
    }
    let next_cursor = null;
    if has_more and rows.len() > 0 {
        let last_row = rows[rows.len() - 1];
        if last_row.has(column) {
            next_cursor = last_row[column];
        }
    }
    return {
        "data": rows,
        "per_page": per_page,
        "has_more": has_more,
        "next_cursor": next_cursor
    };
}

public fn qb_exec_insert_many(qb: any, rows: list, chunk_size: int) -> int {
    if rows == null or rows.len() == 0 {
        return 0;
    }
    let batch = if chunk_size > 0 {
        chunk_size
    } else {
        100
    };
    let inserted = 0;
    let i = 0;
    let n = rows.len();
    while i < n {
        let slice_rows = [];
        let end = i + batch;
        if end > n {
            end = n;
        }
        let j = i;
        while j < end {
            slice_rows.push(rows[j]);
            j += 1;
        }
        qb.exec_insert_batch(slice_rows);
        inserted = inserted + slice_rows.len();
        i = end;
    }
    return inserted;
}
