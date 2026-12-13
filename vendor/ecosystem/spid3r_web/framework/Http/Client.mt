// framework/Http/Client.mt
// Spid3rWeb v2.0 Lightweight Built-in HTTP Client
// Wraps Spid3r's native `http_fetch` with base URLs, automatic JSON encode/decode,
// Bearer/API-key/Basic auth, correlation ID forwarding, retries, and opt-in circuit breaker.

import "http";

/// Normalized HTTP client response wrapper returned by `Http` / `HttpClient`.
public class ClientResponse {
    public let status;
    public let headers;
    public let body;
    public let error;

    fn new (status: int, headers: any, body: string, error: string = "") {
        self.status = status;
        self.headers = {
        };
        if headers != null and type_of(headers) == "map" {
            for (k, v) in headers {
                self.headers[string(k).lower()] = string(v);
            }
        }
        self.body = body;
        self.error = error;
    }

    public fn ok(self) -> bool {
        return self.error == "" and self.status >= 200 and self.status < 300;
    }

    public fn failed(self) -> bool {
        return not self.ok();
    }

    public fn header(self, name: string, default_val: string = "") -> string {
        let lk = string(name).lower();
        if self.headers.has(lk) {
            return string(self.headers[lk]);
        }
        return default_val;
    }

    public fn json(self, default_val: any = null) -> any {
        if self.body == "" {
            return default_val;
        }
        let parsed = json_parse(self.body);
        if type_of(parsed) == "result" {
            if parsed.is_ok() {
                return parsed.unwrap();
            }
            return default_val;
        }
        return parsed;
    }
}

fn encode_query_map(query: any) -> string {
    if query == null or type_of(query) != "map" or query.len() == 0 {
        return "";
    }
    let parts = [];
    for (k, v) in query {
        if v != null {
            let ek = url_encode(string(k));
            let ev = url_encode(string(v));
            parts.push("{ek}={ev}");
        }
    }
    if parts.len() == 0 {
        return "";
    }
    return "?" + parts.join("&");
}

fn should_retry_status(status: int) -> bool {
    return status == 0 or status == 429 or status == 502 or status == 503 or status == 504;
}

// Enforce a client-side deadline around native `http_fetch` (Spid3r's http_fetch
// opts map rejects unknown keys like `timeout_ms`, so we bound wait cleanly here).
fn fetch_with_deadline(
    method: string,
    url: string,
    hdrs: map,
    body_str: any,
    opts_arg: any,
    timeout_ms: int
) -> any {
    if timeout_ms <= 0 {
        return http_fetch(method, url, hdrs, body_str, opts_arg);
    }
    let state = {
        "done": false, "res": null
    };
    let lock = mutex(true);
    let _h = spawn (fn() {
        let r = null;
        try {
            r = http_fetch(method, url, hdrs, body_str, opts_arg);
        } catch (fe) {
            r = err(string(fe));
        }
        let _g = lock.lock();
        try {
            state["res"] = r;
            state["done"] = true;
        } finally {
            lock.unlock();
        }
        return 0;
    });
    let deadline = now_ms() + timeout_ms;
    while true {
        let finished = false;
        let out = null;
        let _g2 = lock.lock();
        try {
            if state["done"] {
                finished = true;
                out = state["res"];
            }
        } finally {
            lock.unlock();
        }
        if finished {
            return out;
        }
        if now_ms() >= deadline {
            return err("http client timeout after {timeout_ms}ms");
        }
        sleep_ms(5);
    }
}

/// Configurable HTTP/JSON client with default 10s timeout, retries, backoff, auth, and opt-in circuit breaker.
public class HttpClient {
    public let base_url;
    public let default_headers;
    public let retries;
    public let retry_backoff_ms;
    public let timeout_ms;
    public let fetch_opts;
    public let circuit_threshold;
    public let circuit_reset_ms;
    private let circuit_state;
    private let circuit_lock;

    fn new (opts: any = null) {
        self.base_url = "";
        self.default_headers = {
            "accept": "application/json"
        };
        self.retries = 0;
        self.retry_backoff_ms = 100;
        self.timeout_ms = 10_000;
        self.fetch_opts = {
        };
        self.circuit_threshold = 0;
        self.circuit_reset_ms = 15_000;
        self.circuit_state = {
            "failures": 0, "opened_at": 0
        };
        self.circuit_lock = mutex(true);
        let explicit_follow = false;
        let has_api_key = false;

        if opts != null and type_of(opts) == "map" {
            if opts.has("base_url") {
                let b = string(opts["base_url"]).trim();
                while b.ends_with("/") and b.len() > 1 {
                    b = b.slice(0, b.len() - 1);
                }
                self.base_url = b;
            }
            if opts.has("headers") and type_of(opts["headers"]) == "map" {
                for (k, v) in opts["headers"] {
                    self.default_headers[string(k).lower()] = string(v);
                }
            }
            if opts.has("bearer") and string(opts["bearer"]) != "" {
                self.default_headers["authorization"] = "Bearer " + string(opts["bearer"]);
            }
            if opts.has("api_key") and string(opts["api_key"]) != "" {
                let hdr_name = "x-api-key";
                if opts.has("api_key_header") {
                    hdr_name = string(opts["api_key_header"]).lower();
                }
                self.default_headers[hdr_name] = string(opts["api_key"]);
                has_api_key = true;
            }
            if opts.has("retries") {
                self.retries = int(opts["retries"]);
            }
            if opts.has("retry_backoff_ms") {
                self.retry_backoff_ms = int(opts["retry_backoff_ms"]);
            }
            if opts.has("timeout_ms") {
                self.timeout_ms = int(opts["timeout_ms"]);
            }
            if opts.has("follow_redirects") {
                self.fetch_opts["follow_redirects"] = opts["follow_redirects"] == true;
                explicit_follow = true;
            }
            if opts.has("max_redirects") {
                self.fetch_opts["max_redirects"] = int(opts["max_redirects"]);
            }
            if opts.has("ca_cert") {
                self.fetch_opts["ca_cert"] = string(opts["ca_cert"]);
            }
            if opts.has("circuit_threshold") {
                self.circuit_threshold = int(opts["circuit_threshold"]);
            }
            if opts.has("circuit_reset_ms") {
                self.circuit_reset_ms = int(opts["circuit_reset_ms"]);
            }
        }
        // Prevent custom X-API-Key headers from leaking across cross-host redirects by default.
        if has_api_key and not explicit_follow {
            self.fetch_opts["follow_redirects"] = false;
        }
    }

    public fn with_timeout(self, ms: int) -> HttpClient {
        self.timeout_ms = ms;
        return self;
    }

    public fn with_header(self, key: string, value: string) -> HttpClient {
        self.default_headers[string(key).lower()] = string(value);
        return self;
    }

    public fn with_bearer(self, token: string) -> HttpClient {
        self.default_headers["authorization"] = "Bearer " + string(token);
        return self;
    }

    public fn with_retries(self, count: int, backoff_ms: int = 100) -> HttpClient {
        self.retries = count;
        self.retry_backoff_ms = backoff_ms;
        return self;
    }

    private fn resolve_url(self, path_or_url: string, query: any = null) -> string {
        let target = string(path_or_url).trim();
        if self.base_url != "" and not target.starts_with("http://") and not target.starts_with("https://") {
            if not target.starts_with("/") {
                target = "/" + target;
            }
            target = self.base_url + target;
        }
        let qs = encode_query_map(query);
        if qs != "" {
            if target.contains("?") {
                target = target + "&" + qs.slice(1, qs.len());
            } else {
                target = target + qs;
            }
        }
        return target;
    }

    private fn circuit_is_open(self) -> bool {
        if self.circuit_threshold <= 0 {
            return false;
        }
        let _g = self.circuit_lock.lock();
        let fails = int(self.circuit_state["failures"]);
        let opened = int(self.circuit_state["opened_at"]);
        let is_open = false;
        if fails >= self.circuit_threshold and opened > 0 {
            if (now_ms() - opened) < self.circuit_reset_ms {
                is_open = true;
            } else {
                // Half-open probe allowed
                self.circuit_state["opened_at"] = 0;
            }
        }
        self.circuit_lock.unlock();
        return is_open;
    }

    private fn record_success(self) {
        if self.circuit_threshold <= 0 {
            return;
        }
        let _g = self.circuit_lock.lock();
        self.circuit_state["failures"] = 0;
        self.circuit_state["opened_at"] = 0;
        self.circuit_lock.unlock();
    }

    private fn record_failure(self) {
        if self.circuit_threshold <= 0 {
            return;
        }
        let _g = self.circuit_lock.lock();
        let fails = int(self.circuit_state["failures"]) + 1;
        self.circuit_state["failures"] = fails;
        if fails >= self.circuit_threshold {
            self.circuit_state["opened_at"] = now_ms();
        }
        self.circuit_lock.unlock();
    }

    public fn request(
        self,
        method: string,
        path_or_url: string,
        payload: any = null,
        extra_headers: any = null,
        query: any = null
    ) -> ClientResponse {
        if self.circuit_is_open() {
            return new ClientResponse(503, {
            }, "", "circuit breaker open for " + self.base_url);
        }

        let url = self.resolve_url(path_or_url, query);
        let hdrs = {
        };
        for (dk, dv) in self.default_headers {
            hdrs[dk] = dv;
        }
        let body_str = null;
        if payload != null {
            let pt = type_of(payload);
            if pt == "map" or pt == "list" {
                body_str = json_write(payload);
                if not hdrs.has("content-type") {
                    hdrs["content-type"] = "application/json; charset=utf-8";
                }
            } else {
                body_str = string(payload);
            }
        }
        if extra_headers != null and type_of(extra_headers) == "map" {
            for (ek, ev) in extra_headers {
                hdrs[string(ek).lower()] = string(ev);
            }
        }

        let opts_arg = if self.fetch_opts.len() > 0 {
            self.fetch_opts
        } else {
            null
        };
        let attempt = 0;
        let max_attempts = 1 + self.retries;
        let last_res = null;

        while attempt < max_attempts {
            let r = fetch_with_deadline(
                string(method).upper(),
                url,
                hdrs,
                body_str,
                opts_arg,
                self.timeout_ms
            );
            if r.is_ok() {
                let raw = r.unwrap();
                let st = int(raw["status"]);
                let resp_hdrs = if raw.has("headers") {
                    raw["headers"]
                } else {
                    {
                    }
                };
                let resp_body = if raw.has("body") and raw["body"] != null {
                    string(raw["body"])
                } else {
                    ""
                };
                last_res = new ClientResponse(st, resp_hdrs, resp_body, "");
                if not should_retry_status(st) or attempt + 1 >= max_attempts {
                    if st >= 500 {
                        self.record_failure();
                    } else {
                        self.record_success();
                    }
                    return last_res;
                }
            } else {
                let emsg = string(r.unwrap_err());
                last_res = new ClientResponse(0, {
                }, "", emsg);
                if attempt + 1 >= max_attempts {
                    self.record_failure();
                    return last_res;
                }
            }
            attempt += 1;
            let delay = self.retry_backoff_ms * attempt;
            if delay > 0 {
                sleep_ms(delay);
            }
        }

        self.record_failure();
        return last_res;
    }

    public fn get(self, path_or_url: string, query: any = null, headers: any = null) -> ClientResponse {
        return self.request("GET", path_or_url, null, headers, query);
    }

    public fn post(self, path_or_url: string, payload: any = null, headers: any = null) -> ClientResponse {
        return self.request("POST", path_or_url, payload, headers, null);
    }

    public fn put(self, path_or_url: string, payload: any = null, headers: any = null) -> ClientResponse {
        return self.request("PUT", path_or_url, payload, headers, null);
    }

    public fn patch(self, path_or_url: string, payload: any = null, headers: any = null) -> ClientResponse {
        return self.request("PATCH", path_or_url, payload, headers, null);
    }

    public fn delete(self, path_or_url: string, headers: any = null) -> ClientResponse {
        return self.request("DELETE", path_or_url, null, headers, null);
    }
}

public class HttpFacade {
    private let shared;

    fn new () {
        self.shared = new HttpClient();
    }

    public fn client(self, opts: any = null) -> HttpClient {
        let _ = self;
        return new HttpClient(opts);
    }

    public fn get(self, url: string, query: any = null, headers: any = null) -> ClientResponse {
        return self.shared.get(url, query, headers);
    }

    public fn post(self, url: string, payload: any = null, headers: any = null) -> ClientResponse {
        return self.shared.post(url, payload, headers);
    }

    public fn put(self, url: string, payload: any = null, headers: any = null) -> ClientResponse {
        return self.shared.put(url, payload, headers);
    }

    public fn patch(self, url: string, payload: any = null, headers: any = null) -> ClientResponse {
        return self.shared.patch(url, payload, headers);
    }

    public fn delete(self, url: string, headers: any = null) -> ClientResponse {
        return self.shared.delete(url, headers);
    }
}

public let Http = new HttpFacade();
