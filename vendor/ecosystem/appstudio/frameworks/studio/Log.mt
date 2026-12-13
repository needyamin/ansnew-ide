// studio/Log.mt
// Structured ring-buffered logger with automatic secret redaction.

import "Util" as U;

public const LEVEL_DEBUG = 10;
public const LEVEL_INFO = 20;
public const LEVEL_WARN = 30;
public const LEVEL_ERROR = 40;

let min_level = LEVEL_INFO;
let max_entries = 200;
let entries = [];
let seq_id = 0;

let sensitive_keys = [
"authorization",
"cookie",
"set-cookie",
"password",
"passwd",
"secret",
"token",
"access_token",
"refresh_token",
"api_key",
"apikey",
"credential",
"private_key",
"session_token",
];

fn now_ts() -> int {
    try {
        return int(unix_ms());
    } catch (_e) {
        seq_id += 1;
        return seq_id;
    }
}

fn level_label(lvl: int) -> string {
    if lvl >= LEVEL_ERROR {
        return "ERROR";
    }
    if lvl >= LEVEL_WARN {
        return "WARN";
    }
    if lvl >= LEVEL_INFO {
        return "INFO";
    }
    return "DEBUG";
}

fn is_sensitive_key(k: string) -> bool {
    let low = k.trim().lower();
    for sk in sensitive_keys {
        if low == sk or low.contains(sk) {
            return true;
        }
    }
    return false;
}

fn mask_bearer_text(s: string) -> string {
    let low = s.lower();
    let idx = low.index_of("bearer ");
    if idx < 0 {
        return s;
    }
    let out = s.slice(0, idx + 7) + "[REDACTED]";
    let i = idx + 7;
    let n = s.len();
    while i < n and s[i] != " " and s[i] != "\r" and s[i] != "\n" and s[i] != ";" {
        i += 1;
    }
    if i < n {
        return out + mask_bearer_text(s.slice(i, n));
    }
    return out;
}

/// Redact sensitive fields inside strings, maps, and lists recursively.
public fn redact(val) -> any {
    if val == null {
        return null;
    }
    let t = type_of(val);
    if t == "string" {
        return mask_bearer_text(string(val));
    }
    if t == "list" {
        let out = [];
        for item in val {
            out.push(redact(item));
        }
        return out;
    }
    if t == "map" {
        let out = {
        };
        for (k, mv) in val {
            let ks = string(k);
            if is_sensitive_key(ks) {
                out[ks] = "[REDACTED]";
            } else {
                out[ks] = redact(mv);
            }
        }
        return out;
    }
    return val;
}

/// Redact a context map defensively.
public fn redact_map(m: map) -> map {
    if m == null or type_of(m) != "map" {
        return {
        };
    }
    let res = redact(m);
    if type_of(res) == "map" {
        return res;
    }
    return {
    };
}

public fn set_level(level: int) {
    min_level = level;
}

public fn get_level() -> int {
    return min_level;
}

public fn set_max_entries(n: int) {
    if n > 0 {
        max_entries = n;
        while entries.len() > max_entries {
            entries.remove_at(0);
        }
    }
}

public fn write(level: int, tag: string, msg: string, ctx: map = {
}) -> bool {
    if level < min_level {
        return false;
    }
    let rec = {
        "ts": now_ts(),
        "level": level,
        "level_name": level_label(level),
        "tag": string(tag).trim(),
        "msg": mask_bearer_text(string(msg)),
        "ctx": redact_map(ctx),
    };
    entries.push(rec);
    while entries.len() > max_entries {
        entries.remove_at(0);
    }
    return true;
}

public fn debug(tag: string, msg: string, ctx: map = {
}) -> bool {
    return write(LEVEL_DEBUG, tag, msg, ctx);
}

public fn info(tag: string, msg: string, ctx: map = {
}) -> bool {
    return write(LEVEL_INFO, tag, msg, ctx);
}

public fn warn(tag: string, msg: string, ctx: map = {
}) -> bool {
    return write(LEVEL_WARN, tag, msg, ctx);
}

public fn error(tag: string, msg: string, ctx: map = {
}) -> bool {
    return write(LEVEL_ERROR, tag, msg, ctx);
}

public fn recent(limit: int = 50) -> list {
    let n = entries.len();
    if limit <= 0 or limit >= n {
        return U.deep_copy(entries);
    }
    let start = n - limit;
    let out = [];
    let i = start;
    while i < n {
        out.push(U.deep_copy(entries[i]));
        i += 1;
    }
    return out;
}

public fn by_tag(tag: string) -> list {
    let t = string(tag).trim();
    let out = [];
    for item in entries {
        if string(item["tag"]) == t {
            out.push(U.deep_copy(item));
        }
    }
    return out;
}

public fn clear() {
    entries = [];
    seq_id = 0;
}
