// framework/Microservice/ModuleBus.mt
// Spid3rWeb v2.0 Unified Monolith <-> Microservice Communication Bus
//
// Callers always write ONE line:
//   let user = bus.call("users", "find_user", {"id": 42});
//
// - Monolith Mode (local handler registered & no remote URL configured):
//     Invokes the target handler directly in-process (0 ms network, 0 JSON overhead!).
// - Microservice Mode (remote URL registered in ServiceRegistry or SERVICE_USERS_URL env):
//     Transparently dispatches an authenticated HTTP/JSON RPC call to `POST /_rpc/find_user`!

import "framework/Microservice/ServiceRegistry";
import "framework/Microservice/ServiceClient";
import "framework/Http/HttpException";

public class ModuleBus {
    public let caller_name;
    public let registry;
    public let auth_mode;
    public let secret;
    private let local_handlers;

    fn new (caller_name: string = "app", registry: any = null, opts: any = null) {
        self.caller_name = caller_name;
        self.registry = if registry != null {
            registry
        } else {
            new ServiceRegistry()
        };
        self.auth_mode = "hmac";
        self.secret = "";
        self.local_handlers = {
        };
        if opts != null and type_of(opts) == "map" {
            if opts.has("auth") {
                self.auth_mode = string(opts["auth"]).lower();
            }
            if opts.has("secret") {
                self.secret = string(opts["secret"]);
            }
        }
    }

    /// Register a local in-process module action (`fn(payload, ctx) -> any`).
    public fn register(self, service_name: string, action: string, handler: any) -> ModuleBus {
        let key = string(service_name).lower() + ":" + string(action);
        self.local_handlers[key] = handler;
        return self;
    }

    /// Check if `service_name` will be routed remotely (URL resolved) or locally (in-process).
    public fn is_remote(self, service_name: string) -> bool {
        return self.registry.resolve(service_name) != "";
    }

    /// Invoke `service_name.action(payload)` — automatically in-process or over signed HTTP/JSON RPC.
    public fn call(
        self,
        service_name: string,
        action: string,
        payload: any = null,
        incoming_req: any = null
    ) -> any {
        let svc = string(service_name).trim().lower();
        let act = string(action).trim();

        // Remote service URL takes precedence when configured -> seamless monolith split!
        if self.registry.resolve(svc) != "" {
            let client = new ServiceClient(self.caller_name, svc, self.registry, {
                "auth": self.auth_mode, "secret": self.secret
            });
            let res = client.post("/_rpc/{act}", payload ?? {
            }, incoming_req);
            if res.failed() {
                let err_body = res.json(null);
                let msg = "ModuleBus remote call '{svc}.{act}' failed (status " +string(res.status) + ")";
                if err_body != null and type_of(err_body) == "map" and err_body.has("error") {
                    msg = string(err_body["error"]);
                } elif res.error != "" {
                    msg = res.error;
                }
                let code = if res.status >= 400 {
                    res.status
                } else {
                    502
                };
                throw make_http_exception(code, msg);
            }
            let parsed = res.json(null);
            if parsed != null and type_of(parsed) == "map" and parsed.has("result") {
                return parsed["result"];
            }
            return parsed;
        }

        // Local in-process zero-overhead fast path (Modular Monolith mode)
        let key = svc + ":" + act;
        if self.local_handlers.has(key) {
            let handler = self.local_handlers[key];
            return handler(payload ?? {
            }, incoming_req);
        }

        throw make_http_exception(
            503,
            "ModuleBus: no local handler or remote URL registered for '{svc}.{act}'"
        );
    }
}
