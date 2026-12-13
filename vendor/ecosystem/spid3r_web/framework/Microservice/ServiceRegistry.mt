// framework/Microservice/ServiceRegistry.mt
// Spid3rWeb v2.0 Pluggable Lightweight Service Discovery
// Supports:
//   1. Static map + environment override (`SERVICE_<NAME>_URL`)
//   2. DNS template (Docker Compose / Kubernetes: `http://{name}:8000`)
//   3. File-backed JSON heartbeat registry (zero external infra required!)

/// Lightweight service discovery registry supporting static, env, DNS, and heartbeat file backends.
public class ServiceRegistry {
    private let endpoints;
    private let lock;
    public let dns_template;
    public let heartbeat_file;
    public let ttl_seconds;

    fn new (opts: any = null) {
        self.endpoints = {
        };
        self.lock = mutex(true);
        self.dns_template = "";
        self.heartbeat_file = "";
        self.ttl_seconds = 60;

        if opts != null and type_of(opts) == "map" {
            if opts.has("dns_template") {
                self.dns_template = string(opts["dns_template"]);
            }
            if opts.has("heartbeat_file") {
                self.heartbeat_file = string(opts["heartbeat_file"]);
            }
            if opts.has("ttl_seconds") {
                self.ttl_seconds = int(opts["ttl_seconds"]);
            }
            if opts.has("services") and type_of(opts["services"]) == "map" {
                for (k, v) in opts["services"] {
                    self.register(string(k), string(v));
                }
            }
        }
    }

    public fn register(self, service_name: string, url: string) -> ServiceRegistry {
        let key = string(service_name).trim().lower();
        let clean = string(url).trim();
        while clean.ends_with("/") and clean.len() > 1 {
            clean = clean.slice(0, clean.len() - 1);
        }
        let _g = self.lock.lock();
        self.endpoints[key] = clean;
        self.lock.unlock();
        if self.heartbeat_file != "" {
            self.write_heartbeat(key, clean);
        }
        return self;
    }

    public fn deregister(self, service_name: string) -> ServiceRegistry {
        let key = string(service_name).trim().lower();
        let _g = self.lock.lock();
        if self.endpoints.has(key) {
            self.endpoints.remove(key);
        }
        self.lock.unlock();
        return self;
    }

    private fn write_heartbeat(self, key: string, url: string) {
        let _g = self.lock.lock();
        try {
            let data = {
            };
            if file_exists(self.heartbeat_file) {
                let r = read_file(self.heartbeat_file);
                if r.is_ok() {
                    let p = json_parse(string(r.unwrap()));
                    if type_of(p) == "result" and p.is_ok() and type_of(p.unwrap()) == "map" {
                        data = p.unwrap();
                    } elif type_of(p) == "map" {
                        data = p;
                    }
                }
            }
            data[key] = {
                "url": url, "ts": int(unix_time())
            };
            let rnd = hex_encode(random_bytes(6).unwrap());
            let tmp = self.heartbeat_file + ".tmp." + rnd;
            let wr = write_file(tmp, json_write(data));
            if wr.is_ok() {
                let mv = rename(tmp, self.heartbeat_file);
                if mv.is_err() and file_exists(tmp) {
                    let _ = file_delete(tmp);
                }
            }
        } finally {
            self.lock.unlock();
        }
    }

    private fn resolve_from_heartbeat(self, key: string) -> string {
        if self.heartbeat_file == "" or not file_exists(self.heartbeat_file) {
            return "";
        }
        let r = read_file(self.heartbeat_file);
        if r.is_err() {
            return "";
        }
        let p = json_parse(string(r.unwrap()));
        let data = null;
        if type_of(p) == "result" {
            if p.is_ok() {
                data = p.unwrap();
            }
        } else {
            data = p;
        }
        if data == null or type_of(data) != "map" or not data.has(key) {
            return "";
        }
        let entry = data[key];
        if type_of(entry) != "map" or not entry.has("url") {
            return "";
        }
        if self.ttl_seconds > 0 and entry.has("ts") {
            if (int(unix_time()) - int(entry["ts"])) > self.ttl_seconds {
                return "";
            }
        }
        return string(entry["url"]);
    }

    /// Resolve a service's base URL. Precedence:
    ///   1. `SERVICE_<UPPER_NAME>_URL` environment variable
    ///   2. In-memory registered map
    ///   3. Heartbeat registry file (if configured & fresh)
    ///   4. DNS template (e.g. `"http://{name}:8000"`)
    public fn resolve(self, service_name: string) -> string {
        let key = string(service_name).trim().lower();
        let env_key = "SERVICE_" + key.upper().replace("-", "_") + "_URL";
        let env_url = env(env_key).unwrap_or("").trim();
        if env_url != "" {
            while env_url.ends_with("/") and env_url.len() > 1 {
                env_url = env_url.slice(0, env_url.len() - 1);
            }
            return env_url;
        }

        let found = "";
        let _g = self.lock.lock();
        if self.endpoints.has(key) {
            found = string(self.endpoints[key]);
        }
        self.lock.unlock();
        if found != "" {
            return found;
        }

        let hb = self.resolve_from_heartbeat(key);
        if hb != "" {
            return hb;
        }

        if self.dns_template != "" {
            return self.dns_template.replace(":name", key).replace("%name%", key);
        }
        return "";
    }

    public fn list(self) -> map {
        let out = {
        };
        let _g = self.lock.lock();
        for (k, v) in self.endpoints {
            out[k] = v;
        }
        self.lock.unlock();
        return out;
    }
}
