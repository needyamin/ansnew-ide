// framework/Http/Response.mt
// Spid3rWeb v2.0 Fast HTTP Response Builder & API Helpers

import "http";
import "framework/Foundation/Config";
import "framework/Http/CookieJar";

fn init_hsts_enabled() -> bool {
    let hsts = env("SPID3R_HSTS");
    return hsts.is_some() and string(hsts.unwrap()).trim().lower() == "1";
}

let HSTS_ENABLED = init_hsts_enabled();

// Mutex-guarded security header template snapshot — rebuilt only when Config.version changes!
let _hdr_cache_lock = mutex(true);
let _hdr_cache = {
    "ver": -1,
    "html_base": null,
    "hsts_on": false,
    "hsts_val": ""
};

fn has_header_ctl(value: string) -> bool {
    return value.contains("\r") or value.contains("\n") or value.contains(chr(0));
}

public fn hsts_header_value() -> string {
    let max_age = int(Config.get("security.hsts.max_age", 31_536_000));
    let val = "max-age={max_age}";
    if Config.get("security.hsts.include_subdomains", true) == true {
        val = "{val}; includeSubDomains";
    }
    if Config.get("security.hsts.preload", false) == true {
        val = "{val}; preload";
    }
    return val;
}

fn ensure_hdr_cache() -> map {
    let cur_ver = Config.version;
    // Fast lock-free double-checked hit path: html_base is published before ver.
    if _hdr_cache["ver"] == cur_ver and _hdr_cache["html_base"] != null {
        return _hdr_cache["html_base"];
    }
    let _g = _hdr_cache_lock.lock();
    try {
        if _hdr_cache["ver"] == cur_ver and _hdr_cache["html_base"] != null {
            return _hdr_cache["html_base"];
        }
    } finally {
        _hdr_cache_lock.unlock();
    }

    let headers = {
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
        "x-frame-options": "SAMEORIGIN",
        "referrer-policy": "strict-origin-when-cross-origin",
        "x-permitted-cross-domain-policies": "none",
        "cross-origin-opener-policy": "same-origin",
        "permissions-policy": "camera=(), microphone=(), geolocation=()",
        "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"
    };
    let cfg_headers = Config.get("security.headers", null);
    if cfg_headers != null and type_of(cfg_headers) == "map" {
        for (k, v) in cfg_headers {
            headers[string(k).lower()] = string(v);
        }
    }
    let hsts_on = HSTS_ENABLED or Config.get("security.hsts.enabled", false) == true;
    let hsts_val = "";
    if hsts_on {
        hsts_val = hsts_header_value();
        headers["strict-transport-security"] = hsts_val;
    }
    let _g2 = _hdr_cache_lock.lock();
    try {
        _hdr_cache["html_base"] = headers;
        _hdr_cache["hsts_on"] = hsts_on;
        _hdr_cache["hsts_val"] = hsts_val;
        _hdr_cache["ver"] = cur_ver;
    } finally {
        _hdr_cache_lock.unlock();
    }
    return headers;
}

public fn default_security_headers() -> map {
    let base = ensure_hdr_cache();
    let out = {
    };
    for (k, v) in base {
        out[k] = v;
    }
    return out;
}

// Append a header to a raw HTTP response map without overwriting existing
// headers of the same name (required for multiple Set-Cookie headers).
public fn append_http_header(http_map: map, name: string, value: string) {
    let k = string(name).lower();
    let v = string(value);
    if has_header_ctl(k) or has_header_ctl(v) {
        throw "append_http_header: illegal character (CR/LF/NUL) in header '{k}'";
    }
    if not http_map.has("headers") or http_map["headers"] == null {
        http_map["headers"] = {
            k: v
        };
        return;
    }
    let h = http_map["headers"];
    let ht = type_of(h);
    if ht == "map" {
        if h.has(k) {
            let out = [];
            for (hk, hv) in h {
                out.push({
                    "name": string(hk), "value": string(hv)
                });
            }
            out.push({
                "name": k, "value": v
            });
            http_map["headers"] = out;
        } else {
            h[k] = v;
            http_map["headers"] = h;
        }
        return;
    }
    if ht == "list" {
        h.push({
            "name": k, "value": v
        });
        http_map["headers"] = h;
    }
}

/// Fluent HTTP response builder with cached security headers, lazy CookieJar, and zero-copy serialization.
public class Response {
    public let status_code;
    public let headers;
    public let cookies;
    public let body;
    private let stream_source;
    private let cookie_jar;
    private let is_https_flag;

    fn new (body = "", status_code: int = 200) {
        self.body = string(body);
        self.status_code = status_code;
        self.stream_source = null;
        self.cookie_jar = null;
        self.cookies = [];
        self.is_https_flag = false;
        self.headers = default_security_headers();
    }

    private fn ensure_cookie_jar(self) -> CookieJar {
        if self.cookie_jar == null {
            self.cookie_jar = new CookieJar();
            if self.is_https_flag {
                self.cookie_jar.set_https(true);
            }
        }
        return self.cookie_jar;
    }

    public fn set_https(self, flag: bool) -> Response {
        self.is_https_flag = flag;
        if self.cookie_jar != null {
            self.cookie_jar.set_https(flag);
        }
        return self;
    }

    public fn csp(self, policy: string) -> Response {
        return self.header("content-security-policy", string(policy));
    }

    public fn security_headers(self, overrides: map) -> Response {
        if overrides != null and type_of(overrides) == "map" {
            self.withHeaders(overrides);
        }
        return self;
    }

    private fn is_header_safe(self, value: string) -> bool {
        let _ = self;
        return not has_header_ctl(value);
    }

    public fn header(self, key: string, value: string) -> Response {
        let k = string(key).lower();
        let v = string(value);
        if not self.is_header_safe(v) {
            throw "Response.header: illegal character (CR/LF/NUL) in header value for '{k}'";
        }
        self.headers[k] = v;
        return self;
    }

    public fn withHeaders(self, new_headers: map) -> Response {
        for (k, v) in new_headers {
            self.header(k, string(v));
        }
        return self;
    }

    public fn cookie(
        self,
        name: string,
        value: string,
        path: string = "/",
        max_age: int = 86_400,
        secure: any = null
    ) -> Response {
        let jar = self.ensure_cookie_jar();
        jar.queue(name, value, path, max_age, secure);
        self.cookies = jar.all();
        return self;
    }

    public fn signed_cookie(
        self,
        name: string,
        value: string,
        path: string = "/",
        max_age: int = 86_400,
        secure: any = null
    ) -> Response {
        let jar = self.ensure_cookie_jar();
        jar.queue_signed(name, value, path, max_age, secure);
        self.cookies = jar.all();
        return self;
    }

    public fn clear_cookie(self, name: string, path: string = "/") -> Response {
        let jar = self.ensure_cookie_jar();
        jar.forget(name, path);
        self.cookies = jar.all();
        return self;
    }

    public fn status(self, code: int) -> Response {
        self.status_code = code;
        return self;
    }

    // Fluent response body builders
    public fn json(self, data: any, status: int = 0) -> Response {
        if status > 0 {
            self.status_code = status;
        }
        self.body = json_write(data);
        self.headers["content-type"] = "application/json; charset=utf-8";
        return self;
    }

    public fn html(self, content: string, status: int = 0) -> Response {
        if status > 0 {
            self.status_code = status;
        }
        self.body = string(content);
        self.headers["content-type"] = "text/html; charset=utf-8";
        return self;
    }

    public fn text(self, content: string, status: int = 0) -> Response {
        if status > 0 {
            self.status_code = status;
        }
        self.body = string(content);
        self.headers["content-type"] = "text/plain; charset=utf-8";
        return self;
    }

    public fn send(self, content: any, status: int = 0) -> Response {
        if status > 0 {
            self.status_code = status;
        }
        let t = type_of(content);
        if t == "map" or t == "list" {
            return self.json(content);
        }
        return self.html(string(content));
    }

    public fn redirect(self, url: string, status: int = 302) -> Response {
        self.status_code = status;
        self.body = "";
        self.header("location", url);
        return self;
    }

    public fn stream(
        self,
        source: any,
        content_type: string = "application/octet-stream",
        status: int = 0
    ) -> Response {
        if status > 0 {
            self.status_code = status;
        }
        self.body = "";
        self.stream_source = source;
        self.header("content-type", content_type);
        return self;
    }

    public fn sse(self, source: any, status: int = 0) -> Response {
        if status > 0 {
            self.status_code = status;
        }
        self.body = "";
        self.stream_source = source;
        self.headers["content-type"] = "text/event-stream; charset=utf-8";
        self.headers["cache-control"] = "no-cache";
        self.headers["connection"] = "keep-alive";
        return self;
    }

    private fn build_http_headers(self) {
        let clen = self.cookies.len();
        if clen == 0 {
            return self.headers;
        }
        let cookie_count = clen;
        if self.headers.has("set-cookie") {
            cookie_count = cookie_count + 1;
        }
        if cookie_count <= 1 {
            self.headers["set-cookie"] = self.cookies[0];
            return self.headers;
        }
        let out = [];
        for (k, v) in self.headers {
            out.push({
                "name": k, "value": string(v)
            });
        }
        let i = 0;
        while i < clen {
            out.push({
                "name": "set-cookie", "value": self.cookies[i]
            });
            i += 1;
        }
        return out;
    }

    public fn to_http(self) -> map {
        let hdrs = self.build_http_headers();
        if self.stream_source != null {
            return http_stream(self.status_code, hdrs, self.stream_source);
        }
        return http_response(self.status_code, hdrs, self.body);
    }
}

// ----------------------------------------------------------------------------
// Global Fluent Response & REST API Helpers
// ----------------------------------------------------------------------------

public fn response(content: any = "", status: int = 200) -> Response {
    return new Response(content, status);
}

public fn json(data: any, status: int = 200) -> Response {
    let res = new Response(json_write(data), status);
    res.headers["content-type"] = "application/json; charset=utf-8";
    return res;
}

public fn html(content: string, status: int = 200) -> Response {
    let res = new Response(content, status);
    res.headers["content-type"] = "text/html; charset=utf-8";
    return res;
}

public fn text(content: string, status: int = 200) -> Response {
    let res = new Response(content, status);
    res.headers["content-type"] = "text/plain; charset=utf-8";
    return res;
}

public fn text_405(allow: string) -> Response {
    let res = new Response("405 Method Not Allowed", 405);
    res.headers["content-type"] = "text/plain; charset=utf-8";
    res.headers["allow"] = allow;
    return res;
}

public fn redirect(url: string, status: int = 302) -> Response {
    let res = new Response("", status);
    res.header("location", url);
    return res;
}

public fn stream(
    source: any,
    content_type: string = "application/octet-stream",
    status: int = 200
) -> Response {
    let res = new Response("", status);
    return res.stream(source, content_type);
}

public fn sse(source: any, status: int = 200) -> Response {
    let res = new Response("", status);
    return res.sse(source);
}

// Concise v2.0 REST API Response Builders (re-exported as api_ok/api_created/etc. by barrels)
public fn make_api_ok(data: any, meta: any = null) -> Response {
    if meta != null {
        return json({
            "data": data, "meta": meta
        }, 200);
    }
    return json(data, 200);
}

public fn make_api_created(data: any) -> Response {
    return json(data, 201);
}

public fn make_api_no_content() -> Response {
    let res = new Response("", 204);
    res.headers["content-type"] = "application/json; charset=utf-8";
    return res;
}

public fn make_api_error(
    message: string,
    status: int = 400,
    errors: any = null,
    code: string = ""
) -> Response {
    let payload = {
        "error": message, "status": status
    };
    if code != "" {
        payload["code"] = code;
    }
    if errors != null {
        payload["errors"] = errors;
    }
    return json(payload, status);
}

/// Safe Spid3r v1.5.6 Response instance check (`type_of` returns `"Response"` or `"instance"`).
public fn is_response_value(val: any) -> bool {
    if val == null {
        return false;
    }
    let t = type_of(val);
    return t == "Response" or t == "instance";
}

/// Safe map lookup returning `default_val` when `m` is not a map or `key` is absent.
public fn safe_map_get(m: any, key: string, default_val: any = null) -> any {
    if m != null and type_of(m) == "map" and m.has(key) {
        return m[key];
    }
    return default_val;
}
