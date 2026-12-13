// studio/Cookies.mt
// RFC-6265 compliant cross-platform Cookie Jar with Secure/HttpOnly/Domain/Path/SameSite
// enforcement and split Store + Vault persistence.

import "Util" as U;
import "Errors" as errors;
import "Store" as store_mod;
import "Bridge" as br;

fn default_clock_ms() -> int {
    try {
        return int(unix_ms());
    } catch (_e) {
        return 0;
    }
}

/// Extract normalized scheme, host, and path from an HTTP/HTTPS URL.
public fn parse_url_parts(raw_url: string) -> map {
    let s = string(raw_url).trim();
    let low = s.lower();
    let scheme = "";
    let start = 0;
    if low.starts_with("https://") {
        scheme = "https";
        start = 8;
    } elif low.starts_with("http://") {
        scheme = "http";
        start = 7;
    } else {
        return {
            "scheme": "", "host": "", "path": "/"
        };
    }
    let rest = s.slice(start, s.len());
    let slash = rest.index_of("/");
    let auth = if slash >= 0 {
        rest.slice(0, slash) } else {
        rest
    };
    let path_raw = if slash >= 0 {
        rest.slice(slash, rest.len()) } else {
        "/"
    };
    let q = path_raw.index_of("?");
    if q >= 0 {
        path_raw = path_raw.slice(0, q);
    }
    let hash = path_raw.index_of("#");
    if hash >= 0 {
        path_raw = path_raw.slice(0, hash);
    }
    if path_raw == "" {
        path_raw = "/";
    }
    let at = auth.index_of("@");
    if at >= 0 {
        auth = auth.slice(at + 1, auth.len());
    }
    let host = auth.lower();
    if host.starts_with("[") {
        let rb = host.index_of("]");
        if rb > 0 {
            host = host.slice(0, rb + 1);
        }
    } else {
        let colon = host.index_of(":");
        if colon >= 0 {
            host = host.slice(0, colon);
        }
    }
    while host.ends_with(".") {
        host = host.slice(0, host.len() - 1);
    }
    return {
        "scheme": scheme,
        "host": host,
        "path": path_raw,
    };
}

fn default_cookie_path(req_path: string) -> string {
    let p = string(req_path).trim();
    if p == "" or not p.starts_with("/") {
        return "/";
    }
    if p == "/" {
        return "/";
    }
    let last_slash = -1;
    let i = p.len() - 1;
    while i >= 0 {
        if p[i] == "/" {
            last_slash = i;
            break;
        }
        i -= 1;
    }
    if last_slash <= 0 {
        return "/";
    }
    return p.slice(0, last_slash);
}

fn has_ctrl_or_sep(name: string) -> bool {
    let n = name.len();
    if n == 0 {
        return true;
    }
    let i = 0;
    while i < n {
        let c = name[i];
        if c == " " or c == "\t" or c == "\r" or c == "\n" or c == ";" or c == "=" or c == "," {
            return true;
        }
        i += 1;
    }
    return false;
}

fn has_bad_value_chars(v: string) -> bool {
    return v.contains("\r") or v.contains("\n") or v.contains(";");
}

fn domain_matches(req_host: string, cookie_domain: string, host_only: bool) -> bool {
    let h = req_host.trim().lower();
    let d = cookie_domain.trim().lower();
    while d.starts_with(".") {
        d = d.slice(1, d.len());
    }
    if h == "" or d == "" {
        return false;
    }
    if h == d {
        return true;
    }
    if host_only {
        return false;
    }
    let suffix = "." + d;
    return h.ends_with(suffix) and h.len() > suffix.len();
}

fn path_matches(req_path: string, cookie_path: string) -> bool {
    let rp = if req_path == "" {
        "/" } else {
        req_path
    };
    let cp = if cookie_path == "" {
        "/" } else {
        cookie_path
    };
    if rp == cp {
        return true;
    }
    if rp.starts_with(cp) {
        if cp.ends_with("/") {
            return true;
        }
        if rp.len() > cp.len() and rp[cp.len()] == "/" {
            return true;
        }
    }
    return false;
}

/// Parse a raw RFC-6265 Set-Cookie header relative to req_url into a Result map.
public fn parse_set_cookie(raw_header: string, req_url: string = "") -> map {
    let raw = string(raw_header).trim();
    if raw == "" or raw.contains("\r") or raw.contains("\n") {
        return errors.err_result(
            errors.make("E_COOKIE_INVALID", "Set-Cookie contains empty value or CRLF")
        );
    }
    let parts = raw.split(";");
    if parts.len() == 0 {
        return errors.err_result(errors.make("E_COOKIE_INVALID", "empty Set-Cookie"));
    }
    let nv = string(parts[0]).trim();
    let eq = nv.index_of("=");
    if eq <= 0 {
        return errors.err_result(errors.make("E_COOKIE_INVALID", "missing cookie name=value"));
    }
    let cname = nv.slice(0, eq).trim();
    let cval = nv.slice(eq + 1, nv.len()).trim();
    if has_ctrl_or_sep(cname) or has_bad_value_chars(cval) {
        return errors.err_result(
            errors.make("E_COOKIE_INVALID", "invalid cookie name or value characters")
        );
    }

    let u = parse_url_parts(req_url);
    let domain = string(u["host"]);
    let host_only = true;
    let cpath = default_cookie_path(string(u["path"]));
    let secure = false;
    let http_only = false;
    let same_site = "Lax";
    let has_max_age = false;
    let max_age = 0;

    let i = 1;
    while i < parts.len() {
        let attr = string(parts[i]).trim();
        i += 1;
        if attr == "" {
            continue;
        }
        let aeq = attr.index_of("=");
        let ak = if aeq >= 0 {
            attr.slice(0, aeq).trim().lower() } else {
            attr.lower()
        };
        let av = if aeq >= 0 {
            attr.slice(aeq + 1, attr.len()).trim() } else {
            ""
        };

        if ak == "domain" {
            let clean_d = av.lower();
            while clean_d.starts_with(".") {
                clean_d = clean_d.slice(1, clean_d.len());
            }
            if clean_d == "" or clean_d.contains(" ") {
                return errors.err_result(
                    errors.make("E_COOKIE_DOMAIN", "invalid Domain attribute")
                );
            }
            if string(u["host"]) != "" and not domain_matches(string(u["host"]), clean_d, false) {
                return errors.err_result(
                    errors.make("E_COOKIE_DOMAIN", "Domain attribute does not match request host")
                );
            }
            domain = clean_d;
            host_only = false;
        } elif ak == "path" {
            if av.starts_with("/") {
                cpath = av;
            }
        } elif ak == "secure" {
            secure = true;
        } elif ak == "httponly" {
            http_only = true;
        } elif ak == "samesite" {
            let ss_low = av.lower();
            if ss_low == "strict" {
                same_site = "Strict";
            } elif ss_low == "none" {
                same_site = "None";
            } else {
                same_site = "Lax";
            }
        } elif ak == "max-age" {
            has_max_age = true;
            try {
                max_age = int(av);
            } catch (_e) {
                return errors.err_result(errors.make("E_COOKIE_INVALID", "invalid Max-Age"));
            }
        }
    }

    if same_site == "None" and not secure {
        return errors.err_result(
            errors.make("E_COOKIE_SECURITY", "SameSite=None requires Secure flag")
        );
    }
    if cname.starts_with("__Secure-") and not secure {
        return errors.err_result(
            errors.make("E_COOKIE_SECURITY", "__Secure- prefix requires Secure flag")
        );
    }
    if cname.starts_with("__Host-") and (not secure or not host_only or cpath != "/") {
        return errors.err_result(
            errors.make("E_COOKIE_SECURITY", "__Host- prefix requires Secure, host-only, Path=/")
        );
    }

    return errors.ok_result({
        "name": cname,
        "value": cval,
        "domain": domain,
        "host_only": host_only,
        "path": cpath,
        "secure": secure,
        "http_only": http_only,
        "same_site": same_site,
        "has_max_age": has_max_age,
        "max_age": max_age,
    });
}

fn cookie_key(domain: string, path: string, name: string) -> string {
    return string(domain).lower() + "|" + string(path) + "|" + string(name);
}

/// Cross-platform RFC-6265 Cookie Jar with domain/path/secure/http_only enforcement.
public class CookieJar {
    private let store;
    private let vault_prefix;
    private let cookies;
    private let vault_cache;
    private let now_cb;

    fn new (backing_store = null, vault_prefix: string = "cookie:") {
        self.store = backing_store;
        self.vault_prefix = string(vault_prefix);
        self.cookies = {
        };
        self.vault_cache = {
        };
        self.now_cb = null;
        if self.store != null {
            self.hydrate();
        }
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

    private fn vault_key_for(self, k: string) -> string {
        return string(self.vault_prefix) + string(k);
    }

    public fn set(self, cookie: map) -> map {
        if cookie == null or type_of(cookie) != "map" {
            return errors.err_result(errors.make("E_COOKIE_INVALID", "cookie must be a map"));
        }
        let cname = U.s(cookie, "name").trim();
        let cval = U.s(cookie, "value");
        if has_ctrl_or_sep(cname) or has_bad_value_chars(cval) {
            return errors.err_result(
                errors.make("E_COOKIE_INVALID", "invalid cookie name or value")
            );
        }
        let dom = U.s(cookie, "domain").trim().lower();
        while dom.starts_with(".") {
            dom = dom.slice(1, dom.len());
        }
        let cpath = U.s(cookie, "path").trim();
        if cpath == "" {
            cpath = "/";
        }
        let secure = U.prop(cookie, "secure") == true;
        let http_only = U.prop(cookie, "http_only") == true;
        let host_only = if cookie.has("host_only") {
            cookie["host_only"] == true } else {
            dom == ""
        };
        let same_site = U.s(cookie, "same_site").trim();
        if same_site == "" {
            same_site = "Lax";
        }
        if same_site == "None" and not secure {
            return errors.err_result(
                errors.make("E_COOKIE_SECURITY", "SameSite=None requires Secure")
            );
        }

        let k = cookie_key(dom, cpath, cname);
        let has_max = if cookie.has("has_max_age") {
            cookie["has_max_age"] == true
        } else {
            cookie.has("max_age")
        };
        let max_age = U.ival(cookie, "max_age", 0);
        if has_max and max_age <= 0 {
            self.delete(cname, dom, cpath);
            return errors.ok_result(null);
        }

        let exp_ms = U.ival(cookie, "expires_at", 0);
        if has_max and max_age > 0 {
            exp_ms = self.now_ms_val() + (max_age * 1000);
        }

        let rec = {
            "name": cname,
            "value": cval,
            "domain": dom,
            "host_only": host_only,
            "path": cpath,
            "secure": secure,
            "http_only": http_only,
            "same_site": same_site,
            "expires_at": exp_ms,
        };
        self.cookies[k] = rec;
        if http_only or secure {
            self.vault_cache[self.vault_key_for(k)] = cval;
            let _vb = br.secure_set(self.vault_key_for(k), cval);
        }
        self.persist();
        return errors.ok_result(U.deep_copy(rec));
    }

    public fn ingest_set_cookie(self, raw_header: string, req_url: string) -> map {
        let parsed = parse_set_cookie(raw_header, req_url);
        if not errors.is_ok_result(parsed) {
            return parsed;
        }
        return self.set(parsed["value"]);
    }

    public fn ingest_headers(self, headers: map, req_url: string) -> int {
        if headers == null or type_of(headers) != "map" {
            return 0;
        }
        let count = 0;
        for (hk, hv) in headers {
            if string(hk).trim().lower() == "set-cookie" {
                if type_of(hv) == "list" {
                    for line in hv {
                        if errors.is_ok_result(
                            self.ingest_set_cookie(string(line), req_url)
                        ) {
                            count += 1;
                        }
                    }
                } else {
                    if errors.is_ok_result(self.ingest_set_cookie(string(hv), req_url)) {
                        count += 1;
                    }
                }
            }
        }
        return count;
    }

    public fn for_url(self, req_url: string, include_http_only: bool = true) -> list {
        let u = parse_url_parts(req_url);
        let scheme = string(u["scheme"]);
        let host = string(u["host"]);
        let path = string(u["path"]);
        if scheme == "" or host == "" {
            return [];
        }
        self.clear_expired();
        let matched = [];
        for (_k, c) in self.cookies {
            if c["secure"] == true and scheme != "https" {
                continue;
            }
            if not include_http_only and c["http_only"] == true {
                continue;
            }
            let dom = string(c["domain"]);
            if dom != "" and not domain_matches(host, dom, c["host_only"] == true) {
                continue;
            }
            if not path_matches(path, string(c["path"])) {
                continue;
            }
            matched.push(U.deep_copy(c));
        }
        return matched;
    }

    public fn cookie_header(self, req_url: string) -> string {
        let matched = self.for_url(req_url, true);
        let pairs = [];
        for c in matched {
            pairs.push(string(c["name"]) + "=" + string(c["value"]));
        }
        return pairs.join("; ");
    }

    public fn get(self, name: string, domain: string = "", path: string = "/") -> any {
        self.clear_expired();
        let dom = string(domain).trim().lower();
        let k = cookie_key(dom, path, name);
        if self.cookies.has(k) {
            return U.deep_copy(self.cookies[k]);
        }
        for (_ck, c) in self.cookies {
            if string(c["name"]) == name and (dom == "" or string(c["domain"]) == dom) {
                return U.deep_copy(c);
            }
        }
        return null;
    }

    public fn delete(self, name: string, domain: string = "", path: string = "/") -> bool {
        let dom = string(domain).trim().lower();
        let k = cookie_key(dom, path, name);
        if self.cookies.has(k) {
            let _rm = self.cookies.remove(k);
            let vk = self.vault_key_for(k);
            if self.vault_cache.has(vk) {
                let _rmv = self.vault_cache.remove(vk);
            }
            let _vr = br.secure_remove(vk);
            self.persist();
            return true;
        }
        return false;
    }

    public fn clear_expired(self) -> int {
        let now_t = self.now_ms_val();
        let dead = [];
        for (k, c) in self.cookies {
            let exp = U.ival(c, "expires_at", 0);
            if exp > 0 and now_t >= exp {
                dead.push(string(k));
            }
        }
        for k in dead {
            let _rm = self.cookies.remove(k);
            let _vr = br.secure_remove(self.vault_key_for(k));
        }
        if dead.len() > 0 {
            self.persist();
        }
        return dead.len();
    }

    public fn clear_all(self) {
        for (k, _c) in self.cookies {
            let _vr = br.secure_remove(self.vault_key_for(string(k)));
        }
        self.cookies = {
        };
        self.vault_cache = {
        };
        self.persist();
    }

    public fn all(self) -> list {
        self.clear_expired();
        let out = [];
        for (_k, c) in self.cookies {
            out.push(U.deep_copy(c));
        }
        return out;
    }

    public fn persist(self) {
        if self.store == null {
            return;
        }
        let rows = [];
        for (k, c) in self.cookies {
            let copy_c = U.deep_copy(c);
            if copy_c["http_only"] == true or copy_c["secure"] == true {
                self.vault_cache[self.vault_key_for(string(k))] = copy_c["value"];
                copy_c["value"] = "[VAULT]";
                copy_c["vault_key"] = self.vault_key_for(string(k));
            }
            rows.push(copy_c);
        }
        self.store.set("__cookies__", rows);
    }

    public fn hydrate(self) {
        if self.store == null {
            return;
        }
        let rows = self.store.get("__cookies__", []);
        if type_of(rows) != "list" {
            return;
        }
        self.cookies = {
        };
        for r in rows {
            if type_of(r) != "map" {
                continue;
            }
            let item = U.deep_copy(r);
            if string(item["value"]) == "[VAULT]" and item.has("vault_key") {
                let vk = string(item["vault_key"]);
                if self.vault_cache.has(vk) {
                    item["value"] = self.vault_cache[vk];
                }
            }
            let k = cookie_key(
                U.s(item, "domain"),
                U.s(item, "path"),
                U.s(item, "name")
            );
            self.cookies[k] = item;
        }
    }
}

public fn jar(backing_store = null, vault_prefix: string = "cookie:") -> CookieJar {
    return CookieJar(backing_store, vault_prefix);
}

/// Create a CookieJar backed by an in-memory Store.
public fn memory_jar() -> CookieJar {
    return CookieJar(store_mod.MemoryStore());
}
