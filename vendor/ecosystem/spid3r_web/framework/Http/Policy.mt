// framework/Http/Policy.mt
// Spid3rWeb v2.0 API Authorization: RBAC Roles, Token Scopes, API Keys & Declarative Policy Gates

import "framework/Http/Response";
import "framework/Http/HttpException";

/// Declarative Policy Gate registry (`Gate.define("post.edit", fn(user, post) { ... })`).
public class PolicyGate {
    private let abilities;

    fn new () {
        self.abilities = {
        };
    }

    public fn define(self, ability: string, check_fn: any) -> PolicyGate {
        self.abilities[string(ability)] = check_fn;
        return self;
    }

    public fn allows(self, ability: string, user: any, resource: any = null) -> bool {
        let key = string(ability);
        if not self.abilities.has(key) {
            return false;
        }
        let check = self.abilities[key];
        return check(user, resource) == true;
    }

    public fn denies(self, ability: string, user: any, resource: any = null) -> bool {
        return not self.allows(ability, user, resource);
    }

    public fn authorize(self, ability: string, user: any, resource: any = null) {
        if not self.allows(ability, user, resource) {
            throw forbidden("Forbidden: missing permission '{ability}'.");
        }
    }

    public fn clear(self) {
        self.abilities = {
        };
    }
}

public let Gate = new PolicyGate();

/// RBAC Role guard middleware (`middleware("role:admin")` or `middleware("role:admin,editor")`).
public class RoleMiddleware {
    public let allowed_roles;

    fn new (roles: list) {
        self.allowed_roles = [];
        for r in roles {
            let clean = string(r).trim().lower();
            if clean != "" {
                self.allowed_roles.push(clean);
            }
        }
    }

    public fn handle(self, req: any, next: any = null) -> any {
        let user = req.user();
        if user == null or type_of(user) != "map" {
            return json({
                "error": "Unauthorized", "message": "Authentication required."
            }, 401);
        }
        let matched = false;
        if user.has("role") and user["role"] != null {
            let ur = string(user["role"]).trim().lower();
            if self.allowed_roles.contains(ur) {
                matched = true;
            }
        }
        if not matched and user.has("roles") and type_of(user["roles"]) == "list" {
            for r in user["roles"] {
                if self.allowed_roles.contains(string(r).trim().lower()) {
                    matched = true;
                    break;
                }
            }
        }
        if not matched {
            return json({
                "error": "Forbidden",
                "message": "Insufficient role privileges."
            }, 403);
        }
        if next != null {
            return next(req);
        }
        return null;
    }
}

/// Token Scope guard middleware (`middleware("scope:orders:write")`).
public class ScopeMiddleware {
    public let required_scopes;

    fn new (scopes: list) {
        self.required_scopes = [];
        for s in scopes {
            let clean = string(s).trim();
            if clean != "" {
                self.required_scopes.push(clean);
            }
        }
    }

    public fn handle(self, req: any, next: any = null) -> any {
        let user = req.user();
        if user == null or type_of(user) != "map" {
            return json({
                "error": "Unauthorized", "message": "Authentication required."
            }, 401);
        }
        let granted = {
        };
        if user.has("scopes") and type_of(user["scopes"]) == "list" {
            for sc in user["scopes"] {
                granted[string(sc).trim()] = true;
            }
        } elif user.has("scope") and user["scope"] != null {
            for sc in string(user["scope"]).split(" ") {
                let t = sc.trim();
                if t != "" {
                    granted[t] = true;
                }
            }
        }
        if not granted.has("*") {
            for req_sc in self.required_scopes {
                if not granted.has(req_sc) {
                    return json({
                        "error": "Forbidden",
                        "message": "Missing required scope '{req_sc}'."
                    }, 403);
                }
            }
        }
        if next != null {
            return next(req);
        }
        return null;
    }
}

/// Constant-time API Key middleware (`X-API-Key` header) supporting per-key scope maps or flat key lists.
public class ApiKeyMiddleware {
    public let keys;
    public let key_scopes;
    public let header_name;

    fn new (
        keys_spec: any = null,
        header_name: string = "x-api-key",
        default_scopes: any = null
    ) {
        self.header_name = string(header_name).lower();
        self.keys = [];
        self.key_scopes = {
        };
        let fallback_scopes = if default_scopes != null and type_of(default_scopes) == "list" {
            default_scopes
        } else {
            []
        };
        if keys_spec != null and type_of(keys_spec) == "map" {
            for (k, sc) in keys_spec {
                let s = string(k).trim();
                if s != "" {
                    self.keys.push(s);
                    self.key_scopes[s] = if type_of(sc) == "list" {
                        sc
                    } else {
                        [string(sc)]
                    };
                }
            }
        } elif keys_spec != null and type_of(keys_spec) == "list" {
            for k in keys_spec {
                let s = string(k).trim();
                if s != "" {
                    self.keys.push(s);
                    self.key_scopes[s] = fallback_scopes;
                }
            }
        } elif keys_spec != null and string(keys_spec).trim() != "" {
            let s = string(keys_spec).trim();
            self.keys.push(s);
            self.key_scopes[s] = fallback_scopes;
        } else {
            let env_keys = env("SPID3R_API_KEYS").unwrap_or("").trim();
            if env_keys != "" {
                for ek in env_keys.split(",") {
                    let t = ek.trim();
                    if t != "" {
                        self.keys.push(t);
                        self.key_scopes[t] = fallback_scopes;
                    }
                }
            }
        }
    }

    public fn handle(self, req: any, next: any = null) -> any {
        let provided = string(req.header(self.header_name, "")).trim();
        if provided == "" {
            return json({
                "error": "Unauthorized", "message": "Missing API key."
            }, 401);
        }
        let matched_key = "";
        for k in self.keys {
            if secure_compare(provided, k) {
                matched_key = k;
                break;
            }
        }
        if matched_key == "" {
            return json({
                "error": "Unauthorized", "message": "Invalid API key."
            }, 401);
        }
        let scopes = if self.key_scopes.has(matched_key) {
            self.key_scopes[matched_key]
        } else {
            []
        };
        if req.user_data == null {
            req.user_data = {
                "auth_type": "api_key", "scopes": scopes
            };
        }
        if next != null {
            return next(req);
        }
        return null;
    }
}
