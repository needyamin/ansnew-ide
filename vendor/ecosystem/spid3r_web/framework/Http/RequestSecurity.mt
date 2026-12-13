// framework/Http/RequestSecurity.mt
// Version-keyed HTTP config snapshots and request header sanitization helpers
// (keeps Request.mt and RequestParser.mt well under the 500-line CI limit).

import "framework/Foundation/Config";

let _req_cfg_lock = mutex(true);
let _req_cfg_snap = {
    "ver": -1, "api_prefix": "/api/", "max_body_bytes": 2_097_152
};

public fn req_cfg_snapshot() -> map {
    let cur = Config.version;
    if _req_cfg_snap["ver"] == cur {
        return _req_cfg_snap;
    }
    let pfx = string(Config.get("http.api_prefix", "/api/"));
    let max_b = int(Config.get("http.max_body_bytes", 2_097_152));
    let _g = _req_cfg_lock.lock();
    try {
        _req_cfg_snap["api_prefix"] = pfx;
        _req_cfg_snap["max_body_bytes"] = max_b;
        _req_cfg_snap["ver"] = cur;
    } finally {
        _req_cfg_lock.unlock();
    }
    return _req_cfg_snap;
}

public fn resolve_api_prefix() -> string {
    return string(req_cfg_snapshot()["api_prefix"]);
}

/// Validate a client-supplied X-Request-Id / X-Correlation-Id against log-forging.
/// Accepts 1..=128 ASCII chars from [A-Za-z0-9._:-].
public fn is_valid_request_id(val: string) -> bool {
    let n = val.len();
    if n == 0 or n > 128 {
        return false;
    }
    let raw = bytes(val);
    let i = 0;
    let blen = len(raw);
    while i < blen {
        let b = raw.get(i);
        let ok = (b >= 48 and b <= 57)
        or (b >= 65 and b <= 90)
        or (b >= 97 and b <= 122)
        or b == 45 or b == 46 or b == 58 or b == 95;
        if not ok {
            return false;
        }
        i += 1;
    }
    return true;
}
