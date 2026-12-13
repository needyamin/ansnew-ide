// framework/Queue/Queue.mt
// Spid3rWeb Queue Subsystem & Facade
//
//   import "framework/Queue/Queue";
//   Queue.push("mail.send", map("to", "ada@example.com", "subject", "Hi", "body", "..."));
//   Queue.size();                       // pending jobs on the active queue
//   Queue.work(1);                      // drain up to N jobs (worker loop)
//
// Handlers are registered in routes/queue.mt:
//
//   Queue.job("mail.send", fn(data) { return Mail.send(data); });
//
// Drivers (config/queue.mt):
//   database â€” rows in the `jobs` table; drained by `spid3r magic queue:work`
//   sync     â€” handlers execute immediately inside push()
//
// Failure policy: a handler exception releases the job for retry after
// retry_after seconds; after max_attempts failures the job is deleted and
// the error is written to the "queue" log channel.

import "framework/Foundation/Config";
import "framework/Database/DB";
import "framework/Log/Log";

/// Background job queue dispatcher supporting atomic DB lease claiming (`retry_after` CAS) and sync mode.
public class QueueManager {
    private let handlers;

    fn new () {
        self.handlers = {
        };
    }

    // ------------------------------------------------------------------
    // Handler registration (routes/queue.mt)
    // ------------------------------------------------------------------
    public fn job(self, name: string, handler: any) -> bool {
        self.handlers[name] = handler;
        return true;
    }

    public fn registered(self) -> list {
        return self.handlers.keys();
    }

    // ------------------------------------------------------------------
    // Configuration helpers
    // ------------------------------------------------------------------
    fn conn(self, override: string = "") -> map {
        let _ = self;
        // Precedence: explicit argument > SPID3R_QUEUE_CONNECTION > config default
        let active = string(Config.get("queue.default", "database"));
        let env_conn = env("SPID3R_QUEUE_CONNECTION").unwrap_or("");
        if env_conn != "" {
            active = env_conn;
        }
        if string(override) != "" {
            active = string(override);
        }
        let cfg = Config.get("queue.connections.{active}", null);
        if cfg == null or type_of(cfg) != "map" {
            throw "queue: unknown connection '{active}' (check config/queue.mt)";
        }
        return cfg;
    }

    fn active_queue(self) -> string {
        let _ = self;
        let q_env = string(Config.get("queue.queue_env", "SPID3R_QUEUE"));
        let q_val = env(q_env).unwrap_or("");
        if q_val != "" {
            return q_val;
        }
        return "default";
    }

    fn table_name(self) -> string {
        let t = "jobs";
        let cfg = self.conn();
        if cfg.has("table") {
            t = string(cfg["table"]);
        }
        // SQL-identifier safety: config-sourced table names are interpolated
        // into raw SQL, so validate against [A-Za-z0-9_] before use.
        let allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_";
        let s = t.trim();
        if s.len() == 0 {
            return "jobs";
        }
        let i = 0;
        while i < s.len() {
            if not allowed.contains(s.slice(i, i + 1)) {
                throw "queue: invalid table identifier '" + s + "' (allowed: A-Z a-z 0-9 _)";
            }
            i = i + 1;
        }
        return s;
    }

    fn int_cfg(self, key: string, fallback: int) -> int {
        let cfg = self.conn();
        if cfg.has(key) {
            return int(cfg[key]);
        }
        return fallback;
    }

    // ------------------------------------------------------------------
    // Push
    // ------------------------------------------------------------------
    // Queue.push("handler.name", data, "queue", "connection") â€” queue and
    // connection arguments optional. With the "sync" connection the handler
    // runs inline during push; with "database" a row is persisted.
    public fn push(
        self,
        handler: string,
        data: any = null,
        queue: string = "",
        connection: string = ""
    ) -> bool {
        let cfg = self.conn(connection);
        let driver = "database";
        if cfg.has("driver") {
            driver = string(cfg["driver"]);
        }

        // The handler must be registered in THIS process only for the sync
        // driver, which runs it inline. With the database driver the worker
        // process resolves the handler at run time â€” a standalone producer
        // script must be able to push without importing the job registry.
        if driver == "sync" {
            if not self.handlers.has(handler) {
                throw "queue: handler not registered: {handler}";
            }
            return self.dispatch(handler, data);
        }

        let q = string(queue);
        if q == "" {
            q = self.active_queue();
            let cfg_q = "default";
            if cfg.has("queue") {
                cfg_q = string(cfg["queue"]);
            }
            if q == "default" {
                q = cfg_q;
            }
        }
        let now = int(unix_time());
        DB.table(self.table_name()).insert({
            "queue": q,
            "payload": json_write({
                "job": handler, "data": data
            }),
            "attempts": 0,
            "reserved_at": 0,
            "available_at": now,
            "created_at": now
        });
        Log.write("info", "[queue] pushed job", {
            "job": handler, "queue": q
        }, "queue");
        return true;
    }

    // ------------------------------------------------------------------
    // Worker
    // ------------------------------------------------------------------
    // Pending (available) jobs on a queue (unreserved or stale reservation).
    public fn size(self, queue: string = "") -> int {
        let q = string(queue);
        if q == "" {
            q = self.active_queue();
        }
        let now = int(unix_time());
        let cutoff = now - self.int_cfg("retry_after", 90);
        let tbl = self.table_name();
        let rows = DB.select(
            "SELECT COUNT(*) AS n FROM {tbl} WHERE queue = ? AND available_at <= ? AND (reserved_at = 0 OR reserved_at < ?)",
            [q,
            now,
            cutoff]
        );
        if rows.len() == 0 {
            return 0;
        }
        return int(rows[0]["n"]);
    }

    // Reserve the next available job using optimistic compare-and-swap on
    // `reserved_at` so both fresh (`reserved_at = 0`) and stale/crashed
    // (`reserved_at < cutoff`) jobs are safely reclaimed without races.
    public fn pop(self, queue: string = "") -> any {
        let q = string(queue);
        if q == "" {
            q = self.active_queue();
        }
        let now = int(unix_time());
        let retry_after = self.int_cfg("retry_after", 90);
        let cutoff = now - retry_after;
        let tbl = self.table_name();
        let rows = DB.select(
            "SELECT * FROM {tbl} WHERE queue = ? AND available_at <= ? AND (reserved_at = 0 OR reserved_at < ?) ORDER BY id ASC LIMIT 1",
            [q,
            now,
            cutoff]
        );
        if rows.len() == 0 {
            return null;
        }
        let job = rows[0];
        let prev_reserved = int(job["reserved_at"]);
        let next_attempts = int(job["attempts"]) + 1;
        let changes = DB.table(tbl)
        .where("id", job["id"])
        .where("reserved_at", prev_reserved)
        .update({
            "reserved_at": now, "attempts": next_attempts
        });
        if changes == 0 {
            return null;  // another worker won the race
        }
        job["attempts"] = next_attempts;
        job["reserved_at"] = now;
        return job;
    }

    // Run the next job. Returns true when a job ran, false when idle.
    public fn run_next(self, queue: string = "") -> bool {
        let job = self.pop(queue);
        if job == null {
            return false;
        }
        let max_attempts = self.int_cfg("max_attempts", 3);
        let job_id = job["id"];
        let job_attempts = job["attempts"];
        let tbl = self.table_name();
        if int(job_attempts) > max_attempts {
            DB.table(tbl).where("id", job_id).delete();
            Log.write("error", "[queue] job exceeded max_attempts via stale reservations and was discarded", {
                "id": job_id, "attempts": job_attempts
            }, "queue");
            return true;
        }
        let parsed = null;
        try {
            parsed = json_parse(string(job["payload"]));
        } catch (_e) {
            // Unparseable payload can never succeed â€” discard + log
            DB.table(tbl).where("id", job_id).delete();
            Log.write("error", "[queue] discarded job with corrupt payload", {
                "id": job_id
            }, "queue");
            return true;
        }
        if not parsed.has("job") {
            DB.table(tbl).where("id", job_id).delete();
            Log.write("error", "[queue] discarded job payload without a job name", {
                "id": job_id
            }, "queue");
            return true;
        }
        let handler = string(parsed["job"]);
        let data = null;
        if parsed.has("data") {
            data = parsed["data"];
        }

        try {
            self.dispatch(handler, data);
            DB.table(tbl).where("id", job_id).delete();
            Log.write("info", "[queue] job completed", {
                "job": handler, "id": job_id
            }, "queue");
            return true;
        } catch (e) {
            let max_attempts = self.int_cfg("max_attempts", 3);
            if int(job_attempts) >= max_attempts {
                DB.table(tbl).where("id", job_id).delete();
                Log.write("error", "[queue] job failed permanently", {
                    "job": handler,
                    "id": job_id,
                    "attempts": job_attempts,
                    "error": string(e)
                }, "queue");
            } else {
                let retry_after = self.int_cfg("retry_after", 90);
                DB.table(tbl).where("id", job_id).update({
                    "reserved_at": 0,
                    "available_at": int(unix_time()) + retry_after
                });
                Log.write("warn", "[queue] job failed, released for retry", {
                    "job": handler,
                    "id": job_id,
                    "attempts": job_attempts,
                    "error": string(e)
                }, "queue");
            }
            return true;
        }
    }

    // Drain up to max_jobs jobs (0 = until the queue is empty).
    // Returns the number of processed jobs.
    public fn work(self, max_jobs: int = 0, queue: string = "") -> int {
        let done = 0;
        while max_jobs == 0 or done < max_jobs {
            let ran = self.run_next(queue);
            if not ran {
                break;
            }
            done = done + 1;
        }
        return done;
    }

    // Long-running worker loop: drains jobs continuously and sleeps `poll_ms`
    // while idle, exiting cleanly when SIGINT/SIGTERM triggers shutdown_requested().
    public fn work_daemon(self, poll_ms: int = 500, queue: string = "") -> int {
        let interval = poll_ms;
        if interval < 10 {
            interval = 10;
        }
        let done = 0;
        while not shutdown_requested() {
            let ran = self.run_next(queue);
            if ran {
                done = done + 1;
            } else {
                sleep_ms(interval);
            }
        }
        return done;
    }

    // Invoke a registered handler.
    fn dispatch(self, handler: string, data) -> bool {
        if not self.handlers.has(handler) {
            throw "queue: handler not registered: " + handler;
        }
        let fn_handle = self.handlers[handler];
        return fn_handle(data);
    }
}

public let Queue = new QueueManager();
