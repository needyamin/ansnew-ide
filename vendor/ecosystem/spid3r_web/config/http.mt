// config/http.mt
// Spid3rWeb HTTP Server, Proxy Trust & Request Limits Configuration
//
// Consumed by framework/Http/RequestParser.mt and framework/Foundation/Server.mt.

fn _http_env_int(key: string, fallback: int) -> int {
    let v = env(key);
    if v.is_some() {
        let s = string(v.unwrap()).trim();
        if s != "" {
            try {
                return int(s);
            } catch (_e) {
            }
        }
    }
    return fallback;
}

fn _http_env_proxies() {
    let v = env("SPID3R_TRUSTED_PROXIES");
    if v.is_some() {
        let s = string(v.unwrap()).trim();
        if s != "" {
            let out = [];
            for item in s.split(",") {
                let t = item.trim();
                if t != "" {
                    out.push(t);
                }
            }
            return out;
        }
    }
    return [];
}

public let config_http = {
    // Trusted reverse proxies allowed to supply X-Forwarded-For/Proto/Host.
    // Accepts exact IPs, CIDR suffixes (/8, /16, /24), "loopback", or "*".
    "trusted_proxies": _http_env_proxies(),
    // Graceful shutdown request drain window in milliseconds.
    "drain_ms": _http_env_int("SPID3R_TASK_DRAIN_MS", 2_000),
    // Safe fail-closed HTTP server limits (overridable via SPID3R_NET_* env vars).
    "max_body_bytes": _http_env_int("SPID3R_NET_MAX_BODY", 2_097_152),
    "max_headers": _http_env_int("SPID3R_NET_MAX_HEADERS", 64),
    "timeout_ms": _http_env_int("SPID3R_NET_TIMEOUT_MS", 30_000),
    "keepalive_ms": _http_env_int("SPID3R_NET_KEEPALIVE_MS", 5_000),
    // Route prefix treated as JSON API by default (used by ErrorRenderer & Request.wants_json).
    "api_prefix": "/api/"
};
