// framework/Auth/Jwt.mt
// Spid3rWeb Stateless JWT (HS256) Token Engine
//
// Zero-DB-lookup stateless authentication for APIs and microservices.
// Uses Spid3r native `hmac_sha256`, `base64_encode`, `base64_decode`,
// and `secure_compare` for constant-time signature verification.

import "framework/Foundation/Config";

fn b64url_encode(input: string) -> string {
    let b64 = base64_encode(input).replace("+", "-").replace("/", "_");
    while b64.ends_with("=") {
        b64 = b64.slice(0, b64.len() - 1);
    }
    return b64;
}

fn b64url_decode(input: string) -> string {
    let b64 = input.replace("-", "+").replace("_", "/");
    let rem = b64.len() % 4;
    if rem == 2 {
        b64 = b64 + "==";
    } elif rem == 3 {
        b64 = b64 + "=";
    }
    let res = base64_decode(b64);
    let raw_bytes = res;
    if type_of(res) == "result" {
        if res.is_err() {
            return "";
        }
        raw_bytes = res.unwrap();
    }
    if type_of(raw_bytes) == "string" {
        return raw_bytes;
    }
    if type_of(raw_bytes) == "bytes" {
        let chars = [];
        let i = 0;
        let n = len(raw_bytes);
        while i < n {
            chars.push(chr(raw_bytes.get(i)));
            i += 1;
        }
        return chars.join("");
    }
    return "";
}

fn resolve_jwt_secret(custom_secret: string = "") -> string {
    if custom_secret != "" {
        return custom_secret;
    }
    let env_jwt = env("JWT_SECRET");
    if env_jwt.is_some() {
        let s = string(env_jwt.unwrap()).trim();
        if s != "" {
            if is_production() and is_insecure_app_key(s) {
                throw "Security error: JWT_SECRET must be at least 16 characters and not a default placeholder in production.";
            }
            return s;
        }
    }
    return resolve_app_key();
}

/// Stateless HS256 JWT signer and constant-time verifier with expiration validation.
public class JwtEngine {
    public fn sign(self, payload: any, ttl: int = 3600, secret: string = "") -> string {
        let _ = self;
        let key = resolve_jwt_secret(secret);
        let header_json = json_write({
            "alg": "HS256", "typ": "JWT"
        });
        let claims = {
        };
        if type_of(payload) == "map" {
            for (k, v) in payload {
                if k != "password" {
                    claims[k] = v;
                }
            }
        }
        let now = unix_time();
        if not claims.has("iat") {
            claims["iat"] = now;
        }
        if ttl > 0 and not claims.has("exp") {
            claims["exp"] = now + ttl;
        }
        let header_b64 = b64url_encode(header_json);
        let payload_b64 = b64url_encode(json_write(claims));
        let signing_input = header_b64 + "." + payload_b64;
        let sig = b64url_encode(hmac_sha256(key, signing_input));
        return signing_input + "." + sig;
    }

    /// Verify an HS256 JWT and return structured diagnostics: `{"ok": bool, "reason": string, "claims": map|null}`.
    /// Enforces `exp` by default (`require_exp = true`) and always checks `nbf` when present.
    public fn verify_result(
        self,
        token: string,
        secret: string = "",
        require_exp: bool = true
    ) -> map {
        let _ = self;
        if token == "" {
            return {
                "ok": false, "reason": "malformed", "claims": null
            };
        }
        let parts = token.split(".");
        if parts.len() != 3 {
            return {
                "ok": false, "reason": "malformed", "claims": null
            };
        }
        let header_b64 = parts[0];
        let payload_b64 = parts[1];
        let provided_sig = parts[2];
        if header_b64 == "" or payload_b64 == "" or provided_sig == "" {
            return {
                "ok": false, "reason": "malformed", "claims": null
            };
        }

        let key = resolve_jwt_secret(secret);
        let signing_input = header_b64 + "." + payload_b64;
        let expected_sig = b64url_encode(hmac_sha256(key, signing_input));
        if not secure_compare(provided_sig, expected_sig) {
            return {
                "ok": false, "reason": "invalid_signature", "claims": null
            };
        }

        let raw_payload = b64url_decode(payload_b64);
        if raw_payload == "" {
            return {
                "ok": false, "reason": "invalid_payload", "claims": null
            };
        }
        let parsed = json_parse(raw_payload);
        if type_of(parsed) == "result" {
            if parsed.is_err() {
                return {
                    "ok": false, "reason": "invalid_payload", "claims": null
                };
            }
            parsed = parsed.unwrap();
        }
        let claims = parsed;
        if type_of(claims) != "map" {
            return {
                "ok": false, "reason": "invalid_payload", "claims": null
            };
        }

        let now = unix_time();
        if claims.has("nbf") and claims["nbf"] != null {
            try {
                let nbf_time = int(claims["nbf"]);
                if now < nbf_time {
                    return {
                        "ok": false, "reason": "not_yet_valid", "claims": null
                    };
                }
            } catch (_e_nbf) {
                return {
                    "ok": false, "reason": "invalid_payload", "claims": null
                };
            }
        }

        if claims.has("exp") and claims["exp"] != null {
            try {
                let exp_time = int(claims["exp"]);
                if now > exp_time {
                    return {
                        "ok": false, "reason": "expired", "claims": null
                    };
                }
            } catch (_e_exp) {
                return {
                    "ok": false, "reason": "invalid_payload", "claims": null
                };
            }
        } elif require_exp {
            return {
                "ok": false, "reason": "missing_exp", "claims": null
            };
        }

        return {
            "ok": true, "reason": "ok", "claims": claims
        };
    }

    public fn verify(self, token: string, secret: string = "", require_exp: bool = true) -> any {
        let res = self.verify_result(token, secret, require_exp);
        if res["ok"] == true {
            return res["claims"];
        }
        return null;
    }

    public fn decode_unverified(self, token: string) -> any {
        let _ = self;
        let parts = token.split(".");
        if parts.len() != 3 {
            return null;
        }
        let raw_payload = b64url_decode(parts[1]);
        if raw_payload == "" {
            return null;
        }
        let parsed = json_parse(raw_payload);
        if type_of(parsed) == "result" {
            if parsed.is_ok() {
                return parsed.unwrap();
            }
            return null;
        }
        return parsed;
    }
}

public let Jwt = new JwtEngine();
