// framework/Microservice/ServiceApp.mt
// Spid3rWeb v2.0 Minimal-Boilerplate Microservice Application Wrapper
//
// Create a production-ready microservice in a few lines:
//   let svc = service("orders", {"port": 8002, "auth": "hmac"});
//   svc.get("/api/v1/orders", fn(req) { ... });
//   svc.rpc("get_order", fn(payload, ctx) { ... });
//   svc.listen();

import "framework/Api";
import "framework/Http/Response";
import "framework/Http/OpenApi";
import "framework/Microservice/ServiceAuth";
import "framework/Microservice/ServiceRegistry";
import "framework/Microservice/ServiceClient";
import "framework/Microservice/ModuleBus";
import "framework/Microservice/MessageBus";
import "framework/Microservice/HealthCheck";

public class ServiceApp {
    public let name;
    public let version;
    public let port;
    public let host;
    public let auth_mode;
    public let secret;
    public let app;
    public let registry;
    public let bus;
    public let messages;
    public let telemetry;
    public let json_logs;

    fn new (name: string, opts: any = null) {
        self.name = string(name).trim();
        self.version = "1.0.0";
        self.port = 8000;
        self.host = "";
        self.auth_mode = "hmac";
        self.secret = "";
        self.json_logs = false;
        let discovery_opts = {
        };
        let msg_opts = {
            "service_name": self.name
        };

        if opts != null and type_of(opts) == "map" {
            if opts.has("version") {
                self.version = string(opts["version"]);
            }
            if opts.has("port") {
                self.port = int(opts["port"]);
            }
            if opts.has("host") {
                self.host = string(opts["host"]);
            }
            if opts.has("auth") {
                self.auth_mode = string(opts["auth"]).lower();
            }
            if opts.has("secret") {
                self.secret = string(opts["secret"]);
                msg_opts["secret"] = self.secret;
            }
            if opts.has("json_logs") {
                self.json_logs = opts["json_logs"] == true;
            }
            if opts.has("discovery") and type_of(opts["discovery"]) == "map" {
                discovery_opts["services"] = opts["discovery"];
            }
            if opts.has("dns_template") {
                discovery_opts["dns_template"] = string(opts["dns_template"]);
            }
            if opts.has("heartbeat_file") {
                discovery_opts["heartbeat_file"] = string(opts["heartbeat_file"]);
            }
            if opts.has("queue") {
                msg_opts["driver"] = "queue";
                msg_opts["queue"] = opts["queue"];
            }
        }

        self.app = api_app({
            "name": self.name,
            "isolated": true,
            "static_files": false,
            "csrf": false,
            "cors": true
        });
        self.registry = new ServiceRegistry(discovery_opts);
        self.bus = new ModuleBus(self.name, self.registry, {
            "auth": self.auth_mode, "secret": self.secret
        });
        self.messages = new MessageBus(msg_opts);
        self.telemetry = new ServiceTelemetry(self.name, self.version);

        // Register `service_auth` middleware alias
        let am = self.auth_mode;
        let sec = self.secret;
        let my_name = self.name;
        self.app.middleware("service_auth", fn(_args) {
            return new ServiceAuthMiddleware({
                "mode": am, "secret": sec, "audience": my_name
            });
        });

        // Global telemetry + X-Request-Id + optional structured JSON access log
        let tel = self.telemetry;
        let log_json = self.json_logs;
        let svc_label = self.name;
        self.app.use(fn(req, next) {
            let rid = req.request_id();
            if rid == "" {
                rid = "req_" + hex_encode(random_bytes(8).unwrap());
                req.headers["x-request-id"] = rid;
            }
            let t0 = now_ms();
            let res = next(req);
            let dur = now_ms() - t0;
            let st = 200;
            if res != null and (type_of(res) == "Response" or type_of(res) == "instance") {
                st = res.status_code;
                res.header("x-request-id", rid);
                res.header("x-service-name", svc_label);
            }
            tel.record_request(st, dur);
            if log_json {
                println(json_write({
                    "ts": int(unix_time()),
                    "service": svc_label,
                    "method": req.method,
                    "path": req.path,
                    "status": st,
                    "duration_ms": dur,
                    "request_id": rid
                }));
            }
            return res;
        });

        // Built-in Kubernetes / orchestrator health, readiness, and metrics endpoints
        self.app.get("/health/live", fn(_req) {
            return tel.liveness_response();
        }).doc({
            "summary": "Liveness probe", "tags": ["Health"]
        });
        self.app.get("/health/ready", fn(_req) {
            return tel.readiness_response();
        }).doc({
            "summary": "Readiness probe", "tags": ["Health"]
        });
        self.app.get("/health", fn(_req) {
            return tel.liveness_response();
        }).doc({
            "hidden": true
        });
        self.app.get("/metrics", fn(_req) {
            return tel.metrics_response();
        }).doc({
            "summary": "Service telemetry metrics", "tags": ["Health"]
        });

        // Register readiness probes passed in opts
        if opts != null and type_of(opts) == "map" and opts.has("readiness") {
            let rlist = opts["readiness"];
            if type_of(rlist) == "map" {
                for (pn, pfn) in rlist {
                    self.telemetry.add_probe(string(pn), pfn);
                }
            } elif type_of(rlist) == "list" {
                let pi = 0;
                while pi < rlist.len() {
                    self.telemetry.add_probe("probe_" + string(pi + 1), rlist[pi]);
                    pi += 1;
                }
            }
        }
    }

    public fn probe(self, name: string, check_fn: any) -> ServiceApp {
        self.telemetry.add_probe(name, check_fn);
        return self;
    }

    // Standard HTTP route delegation
    public fn get(self, path: string, handler: any) -> RouteEntry {
        return self.app.get(path, handler);
    }

    public fn post(self, path: string, handler: any) -> RouteEntry {
        return self.app.post(path, handler);
    }

    public fn put(self, path: string, handler: any) -> RouteEntry {
        return self.app.put(path, handler);
    }

    public fn patch(self, path: string, handler: any) -> RouteEntry {
        return self.app.patch(path, handler);
    }

    public fn delete(self, path: string, handler: any) -> RouteEntry {
        return self.app.delete(path, handler);
    }

    public fn api(self, version: string, callback: any, extra_opts: any = null) -> Router {
        return self.app.api(version, callback, extra_opts);
    }

    public fn group(self, options: map, callback: any) -> Router {
        return self.app.group(options, callback);
    }

    public fn use(self, mw: any) -> ServiceApp {
        self.app.use(mw);
        return self;
    }

    /// Expose a signed JSON RPC action at `POST /_rpc/<action>` AND register it on the local ModuleBus.
    public fn rpc(self, action: string, handler: any) -> RouteEntry {
        let act = string(action).trim();
        self.bus.register(self.name, act, handler);
        let h = handler;
        let route = self.app.post("/_rpc/{act}", fn(req) {
            let payload = req.json(req.all());
            let out = h(payload, req);
            return json({
                "ok": true, "result": out
            }, 200);
        });
        if self.auth_mode != "none" {
            route.middleware("service_auth");
        }
        route.doc({
            "hidden": true
        });
        return route;
    }

    /// Expose an authenticated webhook event receiver at `POST /_events/<topic>` and subscribe locally.
    public fn on(self, topic: string, handler: any) -> ServiceApp {
        let t = string(topic).trim();
        self.messages.on(t, handler);
        let mb = self.messages;
        let route = self.app.post("/_events/{t}", fn(req) {
            let env_map = req.json({
            });
            let payload = if type_of(env_map) == "map" and env_map.has("payload") {
                env_map["payload"]
            } else {
                env_map
            };
            let count = mb.deliver_local(t, payload, env_map);
            return json({
                "ok": true, "delivered": count
            }, 200);
        });
        if self.auth_mode != "none" {
            route.middleware("service_auth");
        }
        route.doc({
            "hidden": true
        });
        return self;
    }

    public fn publish(self, topic: string, payload: any, idempotency_key: string = "") -> map {
        return self.messages.publish(topic, payload, idempotency_key);
    }

    /// Build a configured ServiceClient targeting `target_service`.
    public fn client(self, target_service: string) -> ServiceClient {
        return new ServiceClient(self.name, target_service, self.registry, {
            "auth": self.auth_mode, "secret": self.secret
        });
    }

    /// Convenience HTTP call to another registered service (auto-discovered & auto-signed).
    public fn call(
        self,
        target_service: string,
        method: string,
        path: string,
        payload: any = null,
        incoming_req: any = null
    ) -> ClientResponse {
        return self.client(target_service).call(method, path, payload, incoming_req, null);
    }

    /// Invoke an action via ModuleBus (in-process when local, signed HTTP RPC when remote!).
    public fn call_rpc(
        self,
        target_service: string,
        action: string,
        payload: any = null,
        incoming_req: any = null
    ) -> any {
        return self.bus.call(target_service, action, payload, incoming_req);
    }

    public fn enable_openapi(
        self,
        spec_path: string = "/api/openapi.json",
        docs_path: string = "/api/docs"
    ) -> ServiceApp {
        mount_openapi(self.app, spec_path, docs_path, {
            "title": self.name + " service",
            "version": self.version
        });
        return self;
    }

    public fn test_client(self) -> TestClient {
        return self.app.test_client();
    }

    public fn listen(self, port_override: int = 0, host_override: string = "") {
        let p = if port_override > 0 {
            port_override
        } else {
            self.port
        };
        let h = if host_override != "" {
            host_override
        } else {
            self.host
        };
        self.app.listen(p, h);
    }
}
