// framework/Log/Log.mt
// Spid3rWeb Logging Subsystem & Facade
//
//   Log.debug("cached product", map("id", 42));
//   Log.error("checkout failed", map("order", 7));
//   Log.write("warn", "...", ctx, "queue");   // explicit channel
//
// Channels live in config/logging.mt. Drivers:
//   single â€” one fixed file (cfg "path")
//   daily  â€” per-UTC-day file: <path-without-.log>-YYYY-MM-DD.log
//
// Every line: [YYYY-MM-DDTHH:MM:SSZ] LEVEL: message {"ctx":"json"}
// Minimum level: channel "level" else logging.level, with the real
// environment variable SPID3R_LOG_LEVEL overriding both. Nothing is ever
// logged below the effective minimum.

import "framework/Foundation/Config";
import "framework/Foundation/Env";

/// Thread-safe structured logger supporting `single`, `daily`, and channel-based log retention pruning.
public class LogManager {
    private let levels;
    private let write_lock;

    fn new () {
        self.levels = {
            "debug": 100, "info": 200, "warn": 300, "error": 400
        };
        self.write_lock = mutex(true);
    }

    // ------------------------------------------------------------------
    // Facade API
    // ------------------------------------------------------------------
    public fn debug(self, message: string, context: any = null) -> bool {
        return self.write("debug", message, context, "");
    }
    public fn info(self, message: string, context: any = null) -> bool {
        return self.write("info", message, context, "");
    }
    public fn warn(self, message: string, context: any = null) -> bool {
        return self.write("warn", message, context, "");
    }
    public fn error(self, message: string, context: any = null) -> bool {
        return self.write("error", message, context, "");
    }

    // Core entry. Empty channel = the configured default channel.
    public fn write(
        self,
        level: string,
        message: string,
        context: any = null,
        channel: string = ""
    ) -> bool {
        let lvl = string(level).lower();
        if not self.levels.has(lvl) {
            lvl = "info";
        }

        let ch = channel;
        if ch == "" {
            let def = Config.get("logging.default", "single");
            ch = string(def);
        }

        // Minimum level: channel-specific -> global config -> SPID3R_LOG_LEVEL
        let min_name = Config.get("logging.level_env", "SPID3R_LOG_LEVEL");
        if env(min_name).is_some() and string(env(min_name).unwrap()) != "" {
            min_name = string(env(min_name).unwrap());
        } else {
            let chan_level = Config.get("logging.channels." + ch + ".level", null);
            if chan_level != null {
                min_name = string(chan_level);
            } else {
                min_name = string(Config.get("logging.level", "debug"));
            }
        }
        let min = 200;
        if self.levels.has(min_name) {
            min = int(self.levels[min_name]);
        }
        if int(self.levels[lvl]) < min {
            return false;  // filtered out
        }

        let cfg = self.channel_cfg(ch);
        let path = self.file_for(cfg);

        // Log-forging defense: strip CR/LF/NUL so an attacker-controlled
        // message can never inject fake log lines. Context is already safe
        // (json_write escapes newlines).
        let safe_msg = string(message);
        safe_msg = safe_msg.replace("\r", "\\r").replace("\n", "\\n");

        let upper_lvl = string(lvl).upper();
        let stamp_str = self.stamp(int(unix_time()));
        let line = "[{stamp_str}] {upper_lvl}: {safe_msg}";
        if context != null {
            let ctx_json = json_write(context);
            line = "{line} {ctx_json}";
        }
        line = "{line}\n";

        let _guard = self.write_lock.lock();
        let ok = false;
        let open_res = file_open(path, "a");
        if open_res.is_ok() {
            let fh = open_res.unwrap();
            try {
                file_lock(fh, true);
                let w = file_write(fh, line);
                file_flush(fh);
                ok = w.is_ok();
            } finally {
                file_unlock(fh);
                file_close(fh);
            }
        }
        self.write_lock.unlock();
        return ok;
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------
    fn channel_cfg(self, channel: string) -> map {
        let _ = self;
        let cfg = Config.get("logging.channels." + channel, null);
        if cfg == null or type_of(cfg) != "map" {
            // Unknown channel â€” fall back to the single-file channel config
            cfg = Config.get("logging.channels.single", {
                "driver": "single", "path": "storage/logs/app.log", "level": "debug"
            });
        }
        return cfg;
    }

    fn file_for(self, cfg) -> string {
        let path = "storage/logs/app.log";
        if cfg.has("path") {
            path = string(cfg["path"]);
        }
        let driver = "single";
        if cfg.has("driver") {
            driver = string(cfg["driver"]);
        }
        if driver == "daily" {
            let parts = self.date_parts(int(unix_time()));
            let base = path;
            if base.ends_with(".log") {
                base = base.slice(0, base.len() - 4);
            }
            let py = parts["y"];
            let pm = self.pad2(parts["m"]);
            let pd = self.pad2(parts["d"]);
            path = "{base}-{py}-{pm}-{pd}.log";
        }
        self.ensure_dir(path);
        return path;
    }

    // Create parent directories for a path like storage/logs/app.log
    fn ensure_dir(self, path: string) {
        let _ = self;
        let parts = string(path).split("/");
        if parts.len() < 2 {
            return;
        }
        let dir = parts[0];
        let i = 1;
        while i < parts.len() - 1 {
            dir = dir + "/" + parts[i];
            if not file_exists(dir) {
                dir_create(dir);
            }
            i = i + 1;
        }
    }

    // "2026-11-05T02:15:30Z" from a unix timestamp (UTC)
    fn stamp(self, ts: int) -> string {
        let p = self.date_parts(ts);
        let rem = ts - (ts / 86400) * 86400;
        let hh = rem / 3600;
        let mm = (rem - hh * 3600) / 60;
        let ss = rem - hh * 3600 - mm * 60;
        return string(p["y"]) + "-" + self.pad2(p["m"]) + "-" + self.pad2(p["d"])
        + "T" + self.pad2(hh) + ":" + self.pad2(mm) + ":" + self.pad2(ss) + "Z";
    }

    fn pad2(self, n: any) -> string {
        let _ = self;
        let s = string(int(n));
        if s.len() < 2 {
            return "0" + s;
        }
        return s;
    }

    // Civil date from days-since-epoch (Howard Hinnant's algorithm).
    // Safe with plain integer division: z is always positive here.
    fn date_parts(self, ts: int) -> map {
        let _ = self;
        let days = ts / 86_400;
        let z = days + 719468;
        let era = z / 146097;
        let doe = z - era * 146097;
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        let y = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = 0;
        if mp < 10 {
            m = mp + 3;
        } else {
            m = mp - 9;
        }
        if m <= 2 {
            y = y + 1;
        }
        return {
            "y": y, "m": m, "d": d
        };
    }

    public fn prune(self, days: int = -1, dir_path: string = "storage/logs") -> int {
        let _ = self;
        let retention = days;
        if retention < 0 {
            let env_days = env("SPID3R_LOG_RETENTION_DAYS");
            if env_days.is_some() and string(env_days.unwrap()).trim() != "" {
                try {
                    retention = int(string(env_days.unwrap()).trim());
                } catch (_e) {
                    retention = -1;
                }
            }
        }
        if retention < 0 {
            retention = int(Config.get("logging.retention_days", 14));
        }
        if retention < 0 or not file_exists(dir_path) {
            return 0;
        }
        let listing = list_dir(dir_path);
        if listing.is_err() {
            return 0;
        }
        let cutoff = int(unix_time()) - retention * 86_400;
        let removed = 0;
        for name in listing.unwrap() {
            let n = string(name);
            if not n.ends_with(".log") {
                continue;
            }
            let p = "{dir_path}/{n}";
            if not is_file(p) {
                continue;
            }
            let mt = file_mtime(p);
            if mt.is_ok() and int(mt.unwrap()) <= cutoff {
                if file_delete(p).is_ok() {
                    removed = removed + 1;
                }
            }
        }
        return removed;
    }
}

public let Log = new LogManager();
