// framework/Database/Connection.mt
// SQL Escaping, Identifier Guardrail, Auth Error Diagnostics & SQLite Driver

import "framework/Foundation/Config";
import "framework/Database/Driver";

// Bounded, mutex-guarded O(1) cache of validated SQL identifiers (eliminates per-clause char scans).
let _valid_sql_idents = {
};
let _valid_sql_ident_count = {
    "n": 0
};
let _valid_sql_ident_lock = mutex(true);

fn is_ident_byte(b: int) -> bool {
    return (b >= 97 and b <= 122) or (b >= 65 and b <= 90) or (b >= 48 and b <= 57) or b == 95 or b == 46;
}

// Table/column identifiers are interpolated into SQL unquoted. They must only
// ever come from code constants — this guard makes a mistake loud instead of
// injectable. Allows letters, digits, underscore and dot (qualified names).
public fn sql_check_identifier(name: string) -> string {
    let _g0 = _valid_sql_ident_lock.lock();
    if _valid_sql_idents.has(name) {
        let hit0 = _valid_sql_idents[name];
        _valid_sql_ident_lock.unlock();
        return hit0;
    }
    _valid_sql_ident_lock.unlock();
    let s = string(name).trim();
    if s.len() == 0 {
        throw "SQL identifier must not be empty";
    }
    let _g1 = _valid_sql_ident_lock.lock();
    if _valid_sql_idents.has(s) {
        let hit1 = _valid_sql_idents[s];
        _valid_sql_ident_lock.unlock();
        return hit1;
    }
    _valid_sql_ident_lock.unlock();
    let toks = s.split(" ");
    let ti = 0;
    let tn = toks.len();
    while ti < tn {
        let t = toks[ti].trim();
        if t.len() == 0 {
            throw "SQL identifier contains illegal whitespace: " + s;
        }
        if t == "AS" or t == "as" or t.lower() == "as" {
            ti = ti + 1;
            continue;
        }
        let raw_b = bytes(t);
        let bi = 0;
        let bn = len(raw_b);
        while bi < bn {
            if not is_ident_byte(raw_b.get(bi)) {
                throw "SQL identifier contains illegal character: " + s;
            }
            bi = bi + 1;
        }
        ti = ti + 1;
    }
    let _g2 = _valid_sql_ident_lock.lock();
    if _valid_sql_ident_count["n"] >= 4096 {
        _valid_sql_idents = {
        };
        _valid_sql_ident_count["n"] = 0;
    }
    _valid_sql_idents[name] = s;
    _valid_sql_idents[s] = s;
    _valid_sql_ident_count["n"] = _valid_sql_ident_count["n"] + 1;
    _valid_sql_ident_lock.unlock();
    return s;
}

public fn sql_escape_string(value: string, driver: string) -> string {
    let s = string(value);
    if driver == "postgres" {
        return s.replace("'", "''");
    }
    let out = s.replace("\\", "\\\\");
    out = out.replace("'", "''");
    out = out.replace("\n", "\\n");
    out = out.replace("\r", "\\r");
    out = out.replace(chr(0), "\\0");
    out = out.replace(chr(26), "\\Z");
    return out;
}

public fn sql_quote_value(value: any, driver: string) -> string {
    if value == null {
        return "NULL";
    }
    let t = type_of(value);
    if t == "int" or t == "float" {
        return string(value);
    }
    if t == "bool" {
        if driver == "postgres" {
            return if value {
                "TRUE"
            } else {
                "FALSE"
            };
        }
        return if value {
            "1"
        } else {
            "0"
        };
    }
    if t == "bytes" {
        throw "bytes values are not supported by the SQL driver escaping layer";
    }
    return "'" + sql_escape_string(string(value), driver) + "'";
}

public fn sql_interpolate(sql: string, params: any, driver: string) -> string {
    if params == null or params.len() == 0 {
        return sql;
    }

    let parts = [];
    let seg_start = 0;
    let in_str = false;
    let pi = 0;
    let p_len = params.len();
    let i = 0;
    let n = sql.len();
    while i < n {
        let ch = sql.slice(i, i + 1);
        if in_str {
            if driver == "mysql" and ch == "\\" and (i + 1) < n {
                i = i + 2;
            } elif ch == "'" {
                if (i + 1) < n and sql.slice(i + 1, i + 2) == "'" {
                    i = i + 2;
                } else {
                    in_str = false;
                    i = i + 1;
                }
            } else {
                i = i + 1;
            }
        } elif ch == "'" {
            in_str = true;
            i = i + 1;
        } elif ch == "?" {
            if pi < p_len {
                if i > seg_start {
                    parts.push(sql.slice(seg_start, i));
                }
                parts.push(sql_quote_value(params[pi], driver));
                pi = pi + 1;
                seg_start = i + 1;
            } else {
                throw "sql_interpolate: placeholder/parameter count mismatch (more ? than params)";
            }
            i = i + 1;
        } else {
            i = i + 1;
        }
    }

    if pi != p_len {
        throw "sql_interpolate: placeholder/parameter count mismatch ({p_len} params, {pi} placeholders)";
    }
    if seg_start < n {
        parts.push(sql.slice(seg_start, n));
    }
    return parts.join("");
}

public fn is_transient_db_error(msg: string) -> bool {
    let m = string(msg).lower();
    return m.contains("broken pipe")
    or m.contains("connection reset")
    or m.contains("connection closed")
    or m.contains("gone away")
    or m.contains("unexpected eof")
    or m.contains("early eof")
    or m.contains("server closed")
    or m.contains("lost connection")
    or m.contains("not connected")
    or m.contains("connection aborted");
}

public fn enhance_db_auth_error(driver: string, err_msg: string) -> string {
    let raw = string(err_msg);
    let lower = raw.lower();
    if driver == "postgres" and (
        lower.contains("scram") or lower.contains("sasl") or lower.contains("auth")
    ) {
        return "{raw} (Spid3r PostgreSQL client supports md5/trust auth only; configure pg_hba.conf / ALTER USER with password_encryption='md5')";
    }
    if (driver == "mysql" or driver == "mariadb") and (
        lower.contains("caching_sha2") or lower.contains("plugin") or lower.contains("auth")
    ) {
        return "{raw} (Spid3r MySQL client requires mysql_native_password; ALTER USER ... IDENTIFIED WITH mysql_native_password BY '...')";
    }
    return raw;
}

let _sqlite_pragma_lock = mutex(true);
let _sqlite_pragma_snap = {
    "ver": -1, "sql": ""
};

fn sqlite_pragma_sql() -> string {
    let cur = Config.version;
    if _sqlite_pragma_snap["ver"] == cur and _sqlite_pragma_snap["sql"] != "" {
        return _sqlite_pragma_snap["sql"];
    }
    let fk_val = if Config.get("database.connections.sqlite.foreign_key_constraints", true) == true {
        "ON"
    } else {
        "OFF"
    };
    let jm = string(Config.get("database.connections.sqlite.journal_mode", "WAL")).trim().upper();
    let sync_mode = string(Config.get("database.connections.sqlite.synchronous", "NORMAL")).trim().upper();
    let timeout_ms = int(Config.get("database.connections.sqlite.busy_timeout_ms", 5_000));
    let cache_kb = int(Config.get("database.connections.sqlite.cache_size_kb", -32_000));
    let mmap_bytes = int(Config.get("database.connections.sqlite.mmap_size", 134_217_728));
    let built = "PRAGMA foreign_keys = {fk_val}; PRAGMA journal_mode = {jm}; PRAGMA synchronous = {sync_mode}; PRAGMA busy_timeout = {timeout_ms}; PRAGMA temp_store = MEMORY; PRAGMA cache_size = {cache_kb}; PRAGMA mmap_size = {mmap_bytes};";
    let _g = _sqlite_pragma_lock.lock();
    try {
        _sqlite_pragma_snap["sql"] = built;
        _sqlite_pragma_snap["ver"] = cur;
    } finally {
        _sqlite_pragma_lock.unlock();
    }
    return built;
}

public class SqliteConnection implements Driver {
    public let handle;
    public let conn_info;
    public let in_transaction;

    fn new (path: string) {
        let _ = self;
        self.conn_info = path;
        self.in_transaction = false;
        if path != ":memory:" and (path.contains("/") or path.contains("\\")) {
            let parts = path.replace("\\", "/").split("/");
            parts.pop();
            let parent = parts.join("/");
            if parent != "" and not is_dir(parent) {
                let _ = dir_create(parent);
            }
        }
        self.handle = db_open(path);
        self.handle.exec(sqlite_pragma_sql());
    }

    public fn driver_name(self) -> string {
        let _ = self;
        return "sqlite";
    }

    public fn quote_identifier(self, ident: string) -> string {
        let _ = self;
        return quote_sql_identifier(ident, "sqlite");
    }

    public fn placeholder(self, _index: int) -> string {
        let _ = self;
        return "?";
    }

    public fn limit_sql(self, limit: int, offset: int) -> string {
        let _ = self;
        return format_limit_sql("sqlite", limit, offset);
    }

    public fn begin_sql(self) -> string {
        let _ = self;
        return "BEGIN IMMEDIATE";
    }

    public fn commit_sql(self) -> string {
        let _ = self;
        return "COMMIT";
    }

    public fn rollback_sql(self) -> string {
        let _ = self;
        return "ROLLBACK";
    }

    public fn set_in_transaction(self, active: bool) {
        self.in_transaction = active;
    }

    public fn ping(self) -> bool {
        try {
            let rows = self.handle.query("SELECT 1 AS ok", []);
            return rows.len() > 0;
        } catch (_e) {
            return false;
        }
    }

    public fn query(self, sql: string, params: any = null) -> list {
        if params == null {
            return self.handle.query(sql, []);
        }
        return self.handle.query(sql, params);
    }

    public fn run(self, sql: string, params: any = null) -> any {
        if params == null {
            return self.handle.run(sql, []);
        }
        return self.handle.run(sql, params);
    }

    public fn exec(self, sql: string) -> any {
        return self.handle.exec(sql);
    }

    public fn statement(self, sql: string, params: any = null) -> any {
        if params == null or params.len() == 0 {
            return self.handle.exec(sql);
        }
        return self.handle.run(sql, params);
    }

    public fn close(self) {
        try {
            self.handle.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch (_e) {
        }
        self.handle.close();
    }
}
