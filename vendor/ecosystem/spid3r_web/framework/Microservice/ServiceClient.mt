// framework/Microservice/ServiceClient.mt
// Spid3rWeb v2.0 Authenticated Service-to-Service HTTP/JSON Client
// Resolves target via ServiceRegistry, signs requests (HMAC or Service JWT),
// forwards X-Request-Id correlation headers, retries transient errors, and supports circuit breaking.

import "framework/Http/Client";
import "framework/Microservice/ServiceAuth";
import "framework/Microservice/ServiceRegistry";

public class ServiceClient {
    public let caller_name;
    public let target_name;
    public let registry;
    public let auth_mode;
    public let secret;
    public let retries;
    public let retry_backoff_ms;
    public let circuit_threshold;
    private let http;

    fn new (
        caller_name: string,
        target_name: string,
        registry: ServiceRegistry,
        opts: any = null
    ) {
        self.caller_name = caller_name;
        self.target_name = target_name;
        self.registry = registry;
        self.auth_mode = "hmac";
        self.secret = "";
        self.retries = 2;
        self.retry_backoff_ms = 75;
        self.circuit_threshold = 5;

        if opts != null and type_of(opts) == "map" {
            if opts.has("auth") {
                self.auth_mode = string(opts["auth"]).lower();
            }
            if opts.has("secret") {
                self.secret = string(opts["secret"]);
            }
            if opts.has("retries") {
                self.retries = int(opts["retries"]);
            }
            if opts.has("retry_backoff_ms") {
                self.retry_backoff_ms = int(opts["retry_backoff_ms"]);
            }
            if opts.has("circuit_threshold") {
                self.circuit_threshold = int(opts["circuit_threshold"]);
            }
        }

        self.http = new HttpClient({
            "retries": self.retries,
            "retry_backoff_ms": self.retry_backoff_ms,
            "circuit_threshold": self.circuit_threshold,
            "follow_redirects": false
        });
    }

    public fn call(
        self,
        method: string,
        path: string,
        payload: any = null,
        incoming_req: any = null,
        extra_headers: any = null
    ) -> ClientResponse {
        let base_url = self.registry.resolve(self.target_name);
        if base_url == "" {
            return new ClientResponse(503, {
            }, "", "ServiceRegistry: could not resolve service '{self.target_name}'");
        }
        let norm_path = string(path);
        if not norm_path.starts_with("/") {
            norm_path = "/" + norm_path;
        }
        let body_str = "";
        if payload != null {
            let pt = type_of(payload);
            if pt == "map" or pt == "list" {
                body_str = json_write(payload);
            } else {
                body_str = string(payload);
            }
        }

        let hdrs = {
            "accept": "application/json",
            "x-caller-service": self.caller_name
        };
        if body_str != "" {
            hdrs["content-type"] = "application/json; charset=utf-8";
        }
        if incoming_req != null {
            let rid = incoming_req.request_id();
            if rid != "" {
                hdrs["x-request-id"] = rid;
                hdrs["x-correlation-id"] = rid;
            }
        }

        if self.auth_mode == "hmac" {
            let sign_target = canonicalize_service_target(norm_path, null);
            let signed = sign_service_headers(
                self.caller_name,
                method,
                sign_target,
                body_str,
                self.secret
            );
            for (sk, sv) in signed {
                hdrs[sk] = sv;
            }
        } elif self.auth_mode == "jwt" {
            let tok = mint_service_jwt(self.caller_name, self.target_name, 120, self.secret);
            hdrs["authorization"] = "Bearer " + tok;
        }

        if extra_headers != null and type_of(extra_headers) == "map" {
            for (ek, ev) in extra_headers {
                hdrs[string(ek).lower()] = string(ev);
            }
        }

        let full_url = base_url + norm_path;
        return self.http.request(method, full_url, if body_str != "" {
            body_str
        } else {
            null
        }, hdrs, null);
    }

    public fn get(self, path: string, incoming_req: any = null) -> ClientResponse {
        return self.call("GET", path, null, incoming_req, null);
    }

    public fn post(self, path: string, payload: any = null, incoming_req: any = null) -> ClientResponse {
        return self.call("POST", path, payload, incoming_req, null);
    }

    public fn put(self, path: string, payload: any = null, incoming_req: any = null) -> ClientResponse {
        return self.call("PUT", path, payload, incoming_req, null);
    }

    public fn patch(self, path: string, payload: any = null, incoming_req: any = null) -> ClientResponse {
        return self.call("PATCH", path, payload, incoming_req, null);
    }

    public fn delete(self, path: string, incoming_req: any = null) -> ClientResponse {
        return self.call("DELETE", path, null, incoming_req, null);
    }

    public fn health(self) -> bool {
        let res = self.call("GET", "/health/live", null, null, null);
        return res.ok();
    }
}
