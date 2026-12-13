// framework/Microservice/ServiceAuth.mt
// Spid3rWeb v2.0 Inter-Service Authentication (HMAC-SHA256 Signing + Scoped Service JWTs)
// Uses Spid3r native `hmac_sha256` and constant-time `secure_compare` with replay-window defense.

import "framework/Foundation/Config";
import "framework/Auth/Jwt";
import "framework/Http/Response";

public fn resolve_service_secret(custom_secret: string = "") -> string {
    if custom_secret != "" {
        return custom_secret;
    }
    let env_s = env("SPID3R_SERVICE_SECRET").unwrap_or("").trim();
    if env_s != "" {
        return env_s;
    }
    return resolve_app_key();
}

fn sort_string_list(items: list) -> list {
    let out = [];
    for it in items {
        out.push(string(it));
    }
    let i = 1;
    let n = out.len();
    while i < n {
        let key = out[i];
        let j = i - 1;
        while j >= 0 and out[j] > key {
            out[j + 1] = out[j];
            j -= 1;
        }
        out[j + 1] = key;
        i += 1;
    }
    return out;
}

/// Build a canonical path + sorted query string so inter-service HMAC signatures
/// cover query parameters identically on both client and server sides.
public fn canonicalize_service_target(path_or_full: string, query_params: any = null) -> string {
    let raw = string(path_or_full);
    let base_path = raw;
    let pairs = [];
    if raw.contains("?") {
        let q_idx = raw.index_of("?");
        base_path = raw.slice(0, q_idx);
        let qs = raw.slice(q_idx + 1, raw.len());
        if qs != "" {
            for seg in qs.split("&") {
                if seg != "" {
                    pairs.push(seg);
                }
            }
        }
    } elif query_params != null and type_of(query_params) == "map" and query_params.len() > 0 {
        for (qk, qv) in query_params {
            let ks = string(qk);
            let vs = string(qv);
            pairs.push("{ks}={vs}");
        }
    }
    if pairs.len() == 0 {
        return base_path;
    }
    let sorted = sort_string_list(pairs);
    return base_path + "?" + sorted.join("&");
}

/// Sign an outgoing inter-service HTTP request using HMAC-SHA256 over
/// `service_name + "\n" + timestamp + "\n" + method + "\n" + canonical_target + "\n" + body`.
public fn sign_service_headers(
    service_name: string,
    method: string,
    path: string,
    body: string = "",
    secret: string = "",
    timestamp: int = 0
) -> map {
    let ts = if timestamp > 0 {
        timestamp
    } else {
        int(unix_time())
    };
    let m = string(method).upper();
    let payload = "{service_name}\n{ts}\n{m}\n{path}\n{body}";
    let key = resolve_service_secret(secret);
    let sig = hmac_sha256(key, payload);
    return {
        "x-service-name": service_name,
        "x-service-timestamp": string(ts),
        "x-service-signature": sig
    };
}

/// Verify an incoming inter-service HMAC signature and replay timestamp window (default 300s).
public fn verify_service_request(
    req: any,
    secret: string = "",
    max_skew_seconds: int = 300,
    allowed_services: any = null
) -> map {
    let svc_name = string(req.header("x-service-name", "")).trim();
    let ts_str = string(req.header("x-service-timestamp", "")).trim();
    let sig = string(req.header("x-service-signature", "")).trim();
    if svc_name == "" or ts_str == "" or sig == "" {
        return {
            "ok": false, "reason": "missing service auth headers"
        };
    }
    if allowed_services != null and type_of(allowed_services) == "list" and allowed_services.len() > 0 {
        if not allowed_services.contains(svc_name) {
            return {
                "ok": false, "reason": "service '{svc_name}' is not authorized"
            };
        }
    }
    let ts = 0;
    try {
        ts = int(ts_str);
    } catch (_e) {
        return {
            "ok": false, "reason": "invalid service timestamp"
        };
    }
    let now = int(unix_time());
    let skew = now - ts;
    if skew < 0 {
        skew = 0 - skew;
    }
    if max_skew_seconds > 0 and skew > max_skew_seconds {
        return {
            "ok": false, "reason": "service request timestamp expired (replay protection)"
        };
    }
    let body = if req.body != null {
        string(req.body)
    } else {
        ""
    };
    let signed_target = canonicalize_service_target(req.path, req.query_params);
    let expected_hdrs = sign_service_headers(
        svc_name,
        req.method,
        signed_target,
        body,
        secret,
        ts
    );
    if not secure_compare(sig, expected_hdrs["x-service-signature"]) {
        return {
            "ok": false, "reason": "invalid service HMAC signature"
        };
    }
    return {
        "ok": true, "service": svc_name
    };
}

/// Mint a short-lived scoped Service JWT (`iss`, `aud`, `sub`, `svc: true`).
public fn mint_service_jwt(
    issuer: string,
    audience: string,
    ttl: int = 120,
    secret: string = ""
) -> string {
    return Jwt.sign({
        "iss": issuer,
        "aud": audience,
        "sub": "service:" + issuer,
        "svc": true
    }, ttl, resolve_service_secret(secret));
}

/// Middleware enforcing inter-service HMAC or scoped Service JWT authentication.
public class ServiceAuthMiddleware {
    public let mode;
    public let secret;
    public let max_skew;
    public let allowed_services;
    public let audience;

    fn new (opts: any = null) {
        self.mode = "hmac";
        self.secret = "";
        self.max_skew = 300;
        self.allowed_services = null;
        self.audience = "";
        if opts != null and type_of(opts) == "map" {
            if opts.has("mode") {
                self.mode = string(opts["mode"]).lower();
            }
            if opts.has("secret") {
                self.secret = string(opts["secret"]);
            }
            if opts.has("max_skew") {
                self.max_skew = int(opts["max_skew"]);
            }
            if opts.has("allowed_services") {
                self.allowed_services = opts["allowed_services"];
            }
            if opts.has("audience") {
                self.audience = string(opts["audience"]);
            }
        }
    }

    public fn handle(self, req: any, next: any = null) -> any {
        if self.mode == "jwt" {
            let tok = req.bearer();
            let claims = Jwt.verify(tok, resolve_service_secret(self.secret));
            if claims == null or not claims.has("svc") or claims["svc"] != true {
                return json({
                    "error": "Unauthorized", "message": "Invalid service JWT."
                }, 401);
            }
            if self.audience != "" and (
                not claims.has("aud") or string(claims["aud"]) != self.audience
            ) {
                return json({
                    "error": "Forbidden", "message": "Service JWT audience mismatch."
                }, 403);
            }
            req.user_data = claims;
        } else {
            let check = verify_service_request(
                req,
                self.secret,
                self.max_skew,
                self.allowed_services
            );
            if not check["ok"] {
                return json({
                    "error": "Unauthorized", "message": check["reason"]
                }, 401);
            }
            req.user_data = {
                "auth_type": "service_hmac", "service": check["service"]
            };
        }
        if next != null {
            return next(req);
        }
        return null;
    }
}
