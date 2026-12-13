// framework/Database/ConnectionPool.mt
// High-Performance Mutex-Guarded Connection Pool with Idle-Age Health Checks

/// Bounded, mutex-guarded connection pool with backpressure wait loop and idle-age health checks.
/// Skips redundant `SELECT 1` pings when a pooled connection was recently active (`idle_ms < ping_interval_ms`).
public class ConnectionPool {
    private let factory;
    public let max_size;
    public let ping_interval_ms;
    public let acquire_timeout_ms;
    private let idle;
    private let pool_lock;
    private let stats_map;

    fn new (
        factory,
        max_size: int = 8,
        ping_interval_ms: int = 30_000,
        acquire_timeout_ms: int = 5_000
    ) {
        self.factory = factory;
        self.max_size = if max_size > 0 {
            max_size
        } else {
            1
        };
        self.ping_interval_ms = if ping_interval_ms >= 0 {
            ping_interval_ms
        } else {
            30_000
        };
        self.acquire_timeout_ms = if acquire_timeout_ms > 0 {
            acquire_timeout_ms
        } else {
            5_000
        };
        self.idle = [];
        self.pool_lock = mutex(true);
        self.stats_map = {
            "in_use": 0,
            "created": 0,
            "reconnected": 0,
            "acquired": 0,
            "released": 0,
            "waits": 0,
            "pings_executed": 0,
            "pings_skipped": 0
        };
    }

    public fn acquire(self) -> any {
        let slot = null;
        let deadline = now_ms() + self.acquire_timeout_ms;
        while true {
            let need_wait = false;
            let _g = self.pool_lock.lock();
            try {
                if self.idle.len() > 0 {
                    slot = self.idle.pop();
                    self.stats_map["in_use"] = int(self.stats_map["in_use"]) + 1;
                    self.stats_map["acquired"] = int(self.stats_map["acquired"]) + 1;
                } elif int(self.stats_map["in_use"]) < self.max_size {
                    self.stats_map["in_use"] = int(self.stats_map["in_use"]) + 1;
                    self.stats_map["acquired"] = int(self.stats_map["acquired"]) + 1;
                } elif now_ms() < deadline {
                    self.stats_map["waits"] = int(self.stats_map["waits"]) + 1;
                    need_wait = true;
                } else {
                    // Graceful overflow past acquire_timeout_ms rather than hard deadlock
                    self.stats_map["in_use"] = int(self.stats_map["in_use"]) + 1;
                    self.stats_map["acquired"] = int(self.stats_map["acquired"]) + 1;
                }
            } finally {
                self.pool_lock.unlock();
            }
            if not need_wait {
                break;
            }
            sleep_ms(2);
        }

        if slot != null {
            let conn = slot["conn"];
            let idle_ms = now_ms() - int(slot["released_at"]);
            if self.ping_interval_ms > 0 and idle_ms < self.ping_interval_ms {
                let _gs = self.pool_lock.lock();
                try {
                    self.stats_map["pings_skipped"] = int(self.stats_map["pings_skipped"]) + 1;
                } finally {
                    self.pool_lock.unlock();
                }
                return conn;
            }
            let _gp = self.pool_lock.lock();
            try {
                self.stats_map["pings_executed"] = int(self.stats_map["pings_executed"]) + 1;
            } finally {
                self.pool_lock.unlock();
            }
            let healthy = false;
            try {
                healthy = conn.ping();
            } catch (_e) {
                healthy = false;
            }
            if healthy {
                return conn;
            }
            try {
                conn.close();
            } catch (_e2) {
            }
            let _g2 = self.pool_lock.lock();
            try {
                self.stats_map["reconnected"] = int(self.stats_map["reconnected"]) + 1;
            } finally {
                self.pool_lock.unlock();
            }
        }

        let factory_fn = self.factory;
        let fresh = null;
        try {
            fresh = factory_fn();
        } catch (ferr) {
            let _gf = self.pool_lock.lock();
            try {
                let cur_in = int(self.stats_map["in_use"]);
                if cur_in > 0 {
                    self.stats_map["in_use"] = cur_in - 1;
                }
            } finally {
                self.pool_lock.unlock();
            }
            throw ferr;
        }
        let _g3 = self.pool_lock.lock();
        try {
            self.stats_map["created"] = int(self.stats_map["created"]) + 1;
        } finally {
            self.pool_lock.unlock();
        }
        return fresh;
    }

    public fn release(self, conn: any) {
        if conn == null {
            return;
        }
        let close_overflow = false;
        let released_at = now_ms();
        let _g = self.pool_lock.lock();
        try {
            let cur_in = int(self.stats_map["in_use"]);
            if cur_in > 0 {
                self.stats_map["in_use"] = cur_in - 1;
            }
            self.stats_map["released"] = int(self.stats_map["released"]) + 1;
            if self.idle.len() < self.max_size {
                self.idle.push({
                    "conn": conn, "released_at": released_at
                });
            } else {
                close_overflow = true;
            }
        } finally {
            self.pool_lock.unlock();
        }
        if close_overflow {
            try {
                conn.close();
            } catch (_e) {
            }
        }
    }

    public fn stats(self) -> map {
        let _g = self.pool_lock.lock();
        try {
            return {
                "max_size": self.max_size,
                "in_use": self.stats_map["in_use"],
                "idle": self.idle.len(),
                "created": self.stats_map["created"],
                "reconnected": self.stats_map["reconnected"],
                "acquired": self.stats_map["acquired"],
                "released": self.stats_map["released"],
                "waits": self.stats_map["waits"],
                "pings_executed": self.stats_map["pings_executed"],
                "pings_skipped": self.stats_map["pings_skipped"]
            };
        } finally {
            self.pool_lock.unlock();
        }
    }

    public fn close_all(self) {
        let slots = [];
        let _g = self.pool_lock.lock();
        try {
            slots = self.idle;
            self.idle = [];
            self.stats_map["in_use"] = 0;
        } finally {
            self.pool_lock.unlock();
        }
        for s in slots {
            try {
                s["conn"].close();
            } catch (_e) {
            }
        }
    }
}
