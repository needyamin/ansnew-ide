// framework/Microservice/HealthCheck.mt
// Spid3rWeb v2.0 Microservice Liveness, Readiness & Lightweight Metrics Probes

import "framework/Http/Response";
import "framework/Foundation/Config";

/// Tracks service uptime, request metrics, and pluggable readiness probes (`/health/live`, `/health/ready`, `/metrics`).
public class ServiceTelemetry {
    public let service_name;
    public let version;
    public let started_at;
    private let probes;
    private let metrics;
    private let lock;

    fn new (service_name: string, version: string = "1.0.0") {
        self.service_name = service_name;
        self.version = version;
        self.started_at = int(unix_time());
        self.probes = [];
        self.metrics = {
            "requests_total": 0,
            "errors_total": 0,
            "latency_ms_sum": 0
        };
        self.lock = mutex(true);
    }

    /// Add a named readiness check (`check_fn() -> bool` or `map{"ok": bool, "detail": ...}`).
    public fn add_probe(self, name: string, check_fn: any) -> ServiceTelemetry {
        self.probes.push({
            "name": name, "check": check_fn
        });
        return self;
    }

    public fn record_request(self, status_code: int, duration_ms: int) {
        let _g = self.lock.lock();
        self.metrics["requests_total"] = int(self.metrics["requests_total"]) + 1;
        if status_code >= 500 {
            self.metrics["errors_total"] = int(self.metrics["errors_total"]) + 1;
        }
        self.metrics["latency_ms_sum"] = int(self.metrics["latency_ms_sum"]) + duration_ms;
        self.lock.unlock();
    }

    public fn liveness_response(self) -> Response {
        return json({
            "status": "alive",
            "service": self.service_name,
            "version": self.version,
            "uptime_seconds": int(unix_time()) - self.started_at
        }, 200);
    }

    public fn readiness_response(self) -> Response {
        let all_ok = true;
        let checks = {
        };
        let i = 0;
        let n = self.probes.len();
        while i < n {
            let p = self.probes[i];
            let pname = string(p["name"]);
            let fn_check = p["check"];
            let ok_flag = false;
            let detail = "";
            try {
                let res = fn_check();
                if type_of(res) == "bool" {
                    ok_flag = res;
                } elif type_of(res) == "map" and res.has("ok") {
                    ok_flag = res["ok"] == true;
                    if res.has("detail") {
                        detail = string(res["detail"]);
                    }
                } else {
                    ok_flag = res != null;
                }
            } catch (e) {
                ok_flag = false;
                if is_production() {
                    println("[HealthCheck] readiness probe '{pname}' failed: " +string(e));
                    detail = "probe failed";
                } else {
                    detail = string(e);
                }
            }
            if not ok_flag {
                all_ok = false;
            }
            let entry = {
                "status": if ok_flag {
                    "ok"
                } else {
                    "fail"
                }
            };
            if detail != "" {
                entry["detail"] = detail;
            }
            checks[pname] = entry;
            i += 1;
        }
        let code = if all_ok {
            200
        } else {
            503
        };
        return json({
            "status": if all_ok {
                "ready"
            } else {
                "degraded"
            }
            ,
            "service": self.service_name,
            "version": self.version,
            "checks": checks
        }, code);
    }

    public fn metrics_response(self) -> Response {
        let _g = self.lock.lock();
        let reqs = int(self.metrics["requests_total"]);
        let errs = int(self.metrics["errors_total"]);
        let lat_sum = int(self.metrics["latency_ms_sum"]);
        self.lock.unlock();
        let avg_ms = if reqs > 0 {
            float(lat_sum) / float(reqs)
        } else {
            0.0
        };
        return json({
            "service": self.service_name,
            "version": self.version,
            "uptime_seconds": int(unix_time()) - self.started_at,
            "requests_total": reqs,
            "errors_total": errs,
            "avg_latency_ms": avg_ms
        }, 200);
    }
}
