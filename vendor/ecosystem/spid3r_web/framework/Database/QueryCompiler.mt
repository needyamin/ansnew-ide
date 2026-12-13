// framework/Database/QueryCompiler.mt
// High-performance stateless SQL compiler with O(1) operator validation,
// bulk INSERT, UPSERT, GROUP BY / HAVING, and chunk-list SQL assembly.

import "Driver";
import "Connection";

let ALLOWED_SQL_OPS = {
    "=": "=",
    "!=": "!=",
    "<>": "<>",
    "<": "<",
    ">": ">",
    "<=": "<=",
    ">=": ">=",
    "LIKE": "LIKE",
    "like": "LIKE",
    "NOT LIKE": "NOT LIKE",
    "not like": "NOT LIKE",
    "IN": "IN",
    "in": "IN",
    "NOT IN": "NOT IN",
    "not in": "NOT IN"
};

// O(1) SQL comparison operator check — unknown operators fall back to "=".
public fn check_sql_op(op: string) -> string {
    if ALLOWED_SQL_OPS.has(op) {
        return ALLOWED_SQL_OPS[op];
    }
    let candidate = string(op).trim().upper();
    if ALLOWED_SQL_OPS.has(candidate) {
        return ALLOWED_SQL_OPS[candidate];
    }
    return "=";
}

public fn compile_condition(w: map, params: list) -> string {
    let op = w["op"];
    if op == "GROUP" {
        let sub_wheres = w["val"];
        if sub_wheres == null or sub_wheres.len() == 0 {
            return "1 = 1";
        }
        let parts = [];
        let i = 0;
        let n = sub_wheres.len();
        while i < n {
            let sw = sub_wheres[i];
            if i > 0 {
                parts.push(" " + sw["bool"] + " ");
            }
            parts.push(compile_condition(sw, params));
            i += 1;
        }
        return "(" + parts.join("") + ")";
    }
    let col = w["col"];
    if op == "IN" or op == "NOT IN" {
        let vals = w["val"];
        if vals == null or vals.len() == 0 {
            if op == "IN" {
                return "1 = 0";
            }
            return "1 = 1";
        }
        let placeholders = [];
        let vi = 0;
        let vn = vals.len();
        while vi < vn {
            placeholders.push("?");
            params.push(vals[vi]);
            vi += 1;
        }
        let ph = placeholders.join(", ");
        return "{col} {op} ({ph})";
    }
    if op == "IS NULL" or op == "IS NOT NULL" {
        return "{col} {op}";
    }
    params.push(w["val"]);
    return "{col} {op} ?";
}

public fn compile_where_clause(wheres: list, params: list) -> string {
    let n = wheres.len();
    if n == 0 {
        return "";
    }
    let parts = [" WHERE "];
    let i = 0;
    while i < n {
        let w = wheres[i];
        if i > 0 {
            parts.push(" " + w["bool"] + " ");
        }
        parts.push(compile_condition(w, params));
        i += 1;
    }
    return parts.join("");
}

public fn compile_head(head_sql: string, table_name: string, joins: list, wheres: list) -> map {
    let parts = [head_sql, " FROM ", table_name];
    let params = [];

    let jn = joins.len();
    if jn > 0 {
        let ji = 0;
        while ji < jn {
            let j = joins[ji];
            let j_type = j["type"];
            let j_table = j["table"];
            if j_type == "CROSS" {
                parts.push(" CROSS JOIN " + j_table);
            } else {
                parts.push(
                    " " + j_type + " JOIN " + j_table + " ON " + j["first"] + " " + j["op"] + " " + j["second"]
                );
            }
            ji += 1;
        }
    }

    if wheres.len() > 0 {
        parts.push(compile_where_clause(wheres, params));
    }
    return {
        "sql": parts.join(""), "params": params
    };
}

public fn compile_select_sql(
    table_name: string,
    select_cols: list,
    joins: list,
    wheres: list,
    order_col: string,
    order_dir: string,
    limit_override: int,
    offset_override: int,
    driver_name: string,
    group_cols: any = null,
    havings: any = null
) -> map {
    let cols_sql = select_cols.join(", ");
    let head = compile_head("SELECT " + cols_sql, table_name, joins, wheres);
    let parts = [head["sql"]];
    let params = head["params"];

    if group_cols != null and group_cols.len() > 0 {
        parts.push(" GROUP BY " + group_cols.join(", "));
    }

    if havings != null and havings.len() > 0 {
        parts.push(" HAVING ");
        let hi = 0;
        let hn = havings.len();
        while hi < hn {
            let h = havings[hi];
            if hi > 0 {
                parts.push(" " + h["bool"] + " ");
            }
            parts.push(compile_condition(h, params));
            hi += 1;
        }
    }

    if order_col != "" {
        parts.push(" ORDER BY " + order_col + " " + order_dir);
    }

    let lim = format_limit_sql(driver_name, limit_override, offset_override);
    if lim != "" {
        parts.push(lim);
    }

    return {
        "sql": parts.join(""), "params": params
    };
}

public fn compile_insert_sql(table_name: string, data: map) -> map {
    let keys = [];
    let placeholders = [];
    let params = [];
    for (k, v) in data {
        keys.push(sql_check_identifier(k));
        placeholders.push("?");
        params.push(v);
    }
    let key_sql = keys.join(", ");
    let ph_sql = placeholders.join(", ");
    return {
        "sql": "INSERT INTO {table_name} ({key_sql}) VALUES ({ph_sql})",
        "params": params
    };
}

/// Compile a single multi-row `INSERT INTO t (c1, c2) VALUES (?, ?), (?, ?)` statement.
public fn compile_insert_many_sql(table_name: string, rows: list) -> map {
    if rows == null or rows.len() == 0 {
        throw "compile_insert_many_sql: rows list must not be empty";
    }
    let first_row = rows[0];
    let cols = [];
    for (k, _v) in first_row {
        cols.push(sql_check_identifier(k));
    }
    let col_count = cols.len();
    let row_ph_parts = [];
    let ci = 0;
    while ci < col_count {
        row_ph_parts.push("?");
        ci += 1;
    }
    let single_tuple = "(" + row_ph_parts.join(", ") + ")";

    let tuples = [];
    let params = [];
    let ri = 0;
    let rn = rows.len();
    while ri < rn {
        let r = rows[ri];
        tuples.push(single_tuple);
        let j = 0;
        while j < col_count {
            let ck = cols[j];
            if r.has(ck) {
                params.push(r[ck]);
            } else {
                params.push(null);
            }
            j += 1;
        }
        ri += 1;
    }
    let key_sql = cols.join(", ");
    let vals_sql = tuples.join(", ");
    return {
        "sql": "INSERT INTO {table_name} ({key_sql}) VALUES {vals_sql}",
        "params": params
    };
}

/// Compile a dialect-aware bulk UPSERT (`ON CONFLICT ... DO UPDATE` / `ON DUPLICATE KEY UPDATE`).
public fn compile_upsert_sql(
    table_name: string,
    rows: list,
    unique_cols: list,
    update_cols: list,
    driver_name: string
) -> map {
    let base = compile_insert_many_sql(table_name, rows);
    let sql = base["sql"];
    let params = base["params"];

    let safe_upd = [];
    for uc in update_cols {
        safe_upd.push(sql_check_identifier(uc));
    }
    if safe_upd.len() == 0 {
        return base;
    }

    if driver_name == "mysql" or driver_name == "mariadb" {
        let assigns = [];
        for col in safe_upd {
            assigns.push("{col} = VALUES({col})");
        }
        let a_sql = assigns.join(", ");
        return {
            "sql": "{sql} ON DUPLICATE KEY UPDATE {a_sql}",
            "params": params
        };
    }

    let safe_uniq = [];
    for uq in unique_cols {
        safe_uniq.push(sql_check_identifier(uq));
    }
    let uniq_sql = safe_uniq.join(", ");
    let assigns = [];
    for col in safe_upd {
        assigns.push("{col} = excluded.{col}");
    }
    let a_sql = assigns.join(", ");
    return {
        "sql": "{sql} ON CONFLICT ({uniq_sql}) DO UPDATE SET {a_sql}",
        "params": params
    };
}

public fn compile_update_sql(table_name: string, data: map, wheres: list) -> map {
    let set_clauses = [];
    let params = [];
    for (k, v) in data {
        let col = sql_check_identifier(k);
        set_clauses.push("{col} = ?");
        params.push(v);
    }
    let set_sql = set_clauses.join(", ");
    let where_sql = compile_where_clause(wheres, params);
    return {
        "sql": "UPDATE {table_name} SET {set_sql}{where_sql}",
        "params": params
    };
}
