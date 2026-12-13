// framework/Database/DatabaseManager.mt
// Spid3rWeb Connection & Driver Manager — resolves driver/config from env,
// lazily opens connections, and hands out QueryBuilder instances.

import "Driver";
import "Connection";
import "ServerConnections";
import "ConnectionPool";
import "QueryBuilder";
import "TransactionHelpers";
import "framework/Foundation/Env";
import "framework/Foundation/Config";

fn trim_trailing_slash(p: string) -> string {
    let s = string(p).trim().replace("\\", "/");
    while s.len() > 1 and s.ends_with("/") {
        s = s.slice(0, s.len() - 1);
    }
    return s;
}

fn db_env_or(key: string, fallback: string) -> string {
    let v = env(key);
    if v.is_some() {
        let val = string(v.unwrap());
        if val != "" {
            return val;
        }
    }
    return fallback;
}

fn resolve_db_driver() -> string {
    let raw = "";
    let env_driver = env("SPID3R_DB_DRIVER");
    if env_driver.is_some() {
        raw = string(env_driver.unwrap()).trim().lower();
    }
    if raw == "postgres" or raw == "postgresql" or raw == "pg" {
        return "postgres";
    }
    if raw == "mysql" {
        return "mysql";
    }
    if raw == "mariadb" {
        return "mariadb";
    }
    return "sqlite";
}

/// Resolve the active SQLite database file path, separating runtime state under `app.paths.state_dir`.
public fn resolve_sqlite_path() -> string {
    let env_path = env("SPID3R_DB_PATH").unwrap_or("").trim();
    if env_path != "" {
        return env_path;
    }
    let env_state = env("SPID3R_STATE_DIR").unwrap_or("").trim();
    if env_state != "" {
        let base = trim_trailing_slash(env_state);
        return "{base}/database/database.sqlite";
    }
    let cfg_state = trim_trailing_slash(
        string(Config.get("app.paths.state_dir", "storage"))
    );
    if cfg_state == "" {
        cfg_state = "storage";
    }
    let preferred = "{cfg_state}/database/database.sqlite";
    if file_exists(preferred) {
        return preferred;
    }
    if file_exists("database/database.sqlite") {
        return "database/database.sqlite";
    }
    return preferred;
}

/// Central database connection manager resolving drivers from env and coordinating transactions/pools.
public class DatabaseManager {
    public let db_handle;
    public let db_path;
    public let driver;
    public let conn_config;
    public let tx_depth;
    public let is_scoped;
    public let tx_touched;
    private let tx_lock;
    private let init_lock;
    private let mem_lock;
    private let pool;
    private let named_managers;

    fn new () {
        // Re-load .env here (idempotent: OS env wins) so every manager
        // instance — including the global singleton at import time — sees
        // the file's values for driver/connection resolution.
        let _env_reload = load_env_file(".env");
        self.driver = resolve_db_driver();
        self.db_path = "";
        self.conn_config = {
        };
        if self.driver == "sqlite" {
            self.db_path = resolve_sqlite_path();
        } else {
            self.conn_config = self.resolve_server_config();
        }
        self.db_handle = null;
        self.tx_depth = 0;
        self.is_scoped = false;
        self.tx_touched = false;
        self.tx_lock = mutex(true);
        self.init_lock = mutex(true);
        self.mem_lock = mutex(true);
        self.pool = null;
        self.named_managers = {
        };
    }

    private fn make_scoped(self, conn: any) -> DatabaseManager {
        let tx = new DatabaseManager();
        tx.driver = self.driver;
        tx.db_path = self.db_path;
        tx.conn_config = self.conn_config;
        tx.db_handle = conn;
        tx.tx_depth = 1;
        tx.is_scoped = true;
        tx.tx_touched = false;
        for (nk, nm) in self.named_managers {
            tx.named_managers[nk] = nm;
        }
        return tx;
    }

    private fn is_poolable(self) -> bool {
        if self.is_scoped {
            return false;
        }
        if self.driver == "sqlite" and self.db_path == ":memory:" {
            return false;
        }
        return true;
    }

    /// Register a named secondary DatabaseManager (e.g., `"read"`, `"analytics"`).
    public fn register_connection(self, name: string, manager: DatabaseManager) -> DatabaseManager {
        self.named_managers[string(name)] = manager;
        return self;
    }

    /// Retrieve a named DatabaseManager (falls back to `self` when empty or `"default"`).
    public fn named(self, name: string = "") -> DatabaseManager {
        let key = string(name).trim();
        if key == "" or key == "default" {
            return self;
        }
        if self.named_managers.has(key) {
            return self.named_managers[key];
        }
        throw "DatabaseManager: unknown named connection '{key}'";
    }

    // Server connection settings from SPID3R_PG_* / SPID3R_MYSQL_* env vars.
    fn resolve_server_config(self) -> map {
        let prefix = "SPID3R_PG";
        let default_port = "5432";
        if self.driver == "mysql" or self.driver == "mariadb" {
            prefix = "SPID3R_MYSQL";
            default_port = "3306";
        }
        let host = db_env_or("{prefix}_HOST", "127.0.0.1");
        let port = db_env_or("{prefix}_PORT", default_port);
        return {
            "host": host,
            "port": port,
            "addr": "{host}:{port}",
            "user": db_env_or("{prefix}_USER", "spid3r"),
            "password": db_env_or("{prefix}_PASSWORD", ""),
            "database": db_env_or("{prefix}_DATABASE", "spid3r")
        };
    }

    public fn driver_name(self) -> string {
        return self.driver;
    }

    public fn create_connection(self) -> any {
        if self.driver == "postgres" {
            return new PgConnection(
                self.conn_config["addr"],
                self.conn_config["user"],
                self.conn_config["password"],
                self.conn_config["database"]
            );
        }
        if self.driver == "mysql" or self.driver == "mariadb" {
            return new MySqlConnection(
                self.conn_config["addr"],
                self.conn_config["user"],
                self.conn_config["password"],
                self.conn_config["database"]
            );
        }
        return new SqliteConnection(self.db_path);
    }

    private fn ensure_pool(self) {
        if self.pool != null {
            return self.pool;
        }
        let _g = self.init_lock.lock();
        try {
            if self.pool == null {
                let mgr = self;
                let default_sz = if self.driver == "sqlite" {
                    8
                } else {
                    4
                };
                let max_sz = int(
                    Config.get("database.connections." + self.driver + ".pool_size", default_sz)
                );
                self.pool = new ConnectionPool(fn() {
                    return mgr.create_connection();
                }, max_sz);
            }
            return self.pool;
        } finally {
            self.init_lock.unlock();
        }
    }

    public fn pool_stats(self) -> map {
        return self.ensure_pool().stats();
    }

    public fn with_connection(self, callback: any) -> any {
        let p = self.ensure_pool();
        let conn = p.acquire();
        try {
            return callback(conn);
        } finally {
            p.release(conn);
        }
    }

    public fn ping(self) -> bool {
        try {
            if self.is_poolable() and self.tx_depth == 0 {
                let p = self.ensure_pool();
                let conn = p.acquire();
                try {
                    return conn.ping();
                } finally {
                    p.release(conn);
                }
            }
            return self.connection().ping();
        } catch (_e) {
            return false;
        }
    }

    // Lazily open the connection for the active driver. Every driver wrapper
    // exposes the same contract, so QueryBuilder/Auth code is driver-agnostic.
    public fn connection(self) -> any {
        if self.db_handle != null {
            return self.db_handle;
        }
        let _g = self.init_lock.lock();
        try {
            if self.db_handle == null {
                self.db_handle = self.create_connection();
            }
            return self.db_handle;
        } finally {
            self.init_lock.unlock();
        }
    }

    private fn with_active_conn(self, op: any) -> any {
        if self.is_scoped {
            self.tx_touched = true;
            return op(self.db_handle);
        }
        if self.is_poolable() and self.tx_depth == 0 {
            let p = self.ensure_pool();
            let conn = p.acquire();
            try {
                return op(conn);
            } finally {
                p.release(conn);
            }
        }
        if self.tx_depth == 0 {
            let _mg = self.mem_lock.lock();
            try {
                return op(self.connection());
            } finally {
                self.mem_lock.unlock();
            }
        }
        return op(self.connection());
    }

    public fn select(self, sql: string, params: any = null) -> list {
        let p = if params == null {
            []
        } else {
            params
        };
        return self.with_active_conn(fn(c) {
            return c.query(sql, p);
        });
    }

    public fn statement(self, sql: string, params: any = null) -> any {
        let p = if params == null {
            []
        } else {
            params
        };
        return self.with_active_conn(fn(c) {
            return c.statement(sql, p);
        });
    }

    public fn run_query(self, sql: string, params: any = null) -> any {
        let p = if params == null {
            []
        } else {
            params
        };
        return self.with_active_conn(fn(c) {
            return c.run(sql, p);
        });
    }

    public fn table(self, table_name: string) -> QueryBuilder {
        if self.is_scoped {
            self.tx_touched = true;
        }
        return new QueryBuilder(table_name, self);
    }

    // Run callback inside an isolated transaction.
    // Preferred (concurrency-safe): `DB.transaction(fn(tx) { tx.table(...).insert(...); })`
    // checks out a dedicated pooled connection with zero interleaving across workers.
    // Legacy 0-arg `DB.transaction(fn() { DB.table(...).insert(...); })` remains supported
    // for single-threaded scripts/tests (deprecated under multi-worker load).
    public fn transaction(self, callback: any) -> any {
        if self.is_scoped {
            return run_scoped_savepoint_tx(self, callback);
        }
        if self.tx_depth > 0 {
            return callback();
        }
        if self.is_poolable() {
            let p = self.ensure_pool();
            let conn = p.acquire();
            let tx = self.make_scoped(conn);
            let fallback_legacy = false;
            let result = null;
            try {
                conn.set_in_transaction(true);
                conn.exec(conn.begin_sql());
                try {
                    result = callback(tx);
                } catch (cb_err) {
                    if not tx.tx_touched and is_tx_arity_mismatch(cb_err) {
                        fallback_legacy = true;
                        try {
                            conn.exec(conn.rollback_sql());
                        } catch (_rb0) {
                        }
                    } else {
                        throw cb_err;
                    }
                }
                if not fallback_legacy {
                    conn.exec(conn.commit_sql());
                }
            } catch (e) {
                try {
                    conn.exec(conn.rollback_sql());
                } catch (_rb_err) {
                }
                throw e;
            } finally {
                conn.set_in_transaction(false);
                p.release(conn);
            }
            if fallback_legacy {
                return run_legacy_tx(self, self.tx_lock, callback);
            }
            return result;
        }
        return run_legacy_tx(self, self.tx_lock, callback);
    }

    public fn checkpoint(self) {
        if self.db_handle != null and self.driver == "sqlite" {
            self.db_handle.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    }

    public fn cleanup_artifacts(self) {
        if self.driver != "sqlite" {
            return;
        }
        let candidates = [
        self.db_path,
        "storage/database/database.sqlite",
        "database/database.sqlite"
        ];
        for p in candidates {
            let shm_path = p + "-shm";
            let wal_path = p + "-wal";
            if file_exists(shm_path) {
                file_delete(shm_path);
            }
            if file_exists(wal_path) {
                file_delete(wal_path);
            }
        }
    }

    public fn close(self) {
        if self.pool != null {
            self.pool.close_all();
            self.pool = null;
        }
        if self.db_handle != null {
            if self.driver == "sqlite" {
                try {
                    self.db_handle.exec("PRAGMA wal_checkpoint(TRUNCATE);");
                } catch (_e) {
                }
                self.db_handle.handle.close();
            } else {
                self.db_handle.close();
            }
            self.db_handle = null;
        }
        self.cleanup_artifacts();
    }
}
