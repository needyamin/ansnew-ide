// framework/Database/QueryBuilder.mt
// Spid3rWeb v2.0 High-Performance Fluent SQL Query Builder
// Supports pooled execution, bulk insertMany/upsert, keyset cursor pagination,
// GROUP BY / HAVING, query result caching, and fluent eager loading.

import "Connection";
import "QueryCompiler";
import "QueryExtras";
import "framework/Http/HttpException";

public fn set_query_cache_store(store: any) {
    qb_set_cache_store(store);
}

public fn flush_query_cache(prefix: string = "") {
    qb_flush_cache(prefix);
}

/// Fluent, parameterized SQL query builder across SQLite, PostgreSQL, MySQL, and MariaDB.
public class QueryBuilder {
    public let table_name;
    public let db_manager;
    public let select_cols;
    public let wheres;
    public let joins;
    public let group_cols;
    public let havings;
    public let order_col;
    public let order_dir;
    public let limit_count;
    public let offset_count;
    private let cache_ttl;
    private let cache_key;
    private let eager_loads;

    fn new (table: string, manager = null) {
        self.table_name = sql_check_identifier(table);
        self.db_manager = manager;
        self.select_cols = ["*"];
        self.wheres = [];
        self.joins = [];
        self.group_cols = [];
        self.havings = [];
        self.order_col = "";
        self.order_dir = "ASC";
        self.limit_count = -1;
        self.offset_count = 0;
        self.cache_ttl = 0;
        self.cache_key = "";
        self.eager_loads = [];
    }

    public fn select(self, cols: any) -> QueryBuilder {
        if type_of(cols) == "list" {
            let safe = [];
            let i = 0;
            let n = cols.len();
            while i < n {
                safe.push(sql_check_identifier(cols[i]));
                i += 1;
            }
            self.select_cols = safe;
        } else {
            self.select_cols = [sql_check_identifier(cols)];
        }
        return self;
    }

    private fn push_where(self, col: string, op: any, val: any, bool_op: string) -> QueryBuilder {
        sql_check_identifier(col);
        if val == null {
            val = op;
            op = "=";
        }
        self.wheres.push({
            "col": col, "op": check_sql_op(op), "val": val, "bool": bool_op
        });
        return self;
    }

    public fn where(self, column: string, op: any, val: any = null) -> QueryBuilder {
        return self.push_where(column, op, val, "AND");
    }

    public fn orWhere(self, column: string, op: any, val: any = null) -> QueryBuilder {
        return self.push_where(column, op, val, "OR");
    }

    private fn push_raw_where(self, col: string, op: string, val: any) -> QueryBuilder {
        sql_check_identifier(col);
        self.wheres.push({
            "col": col, "op": op, "val": val, "bool": "AND"
        });
        return self;
    }

    public fn whereIn(self, column: string, values_list: any) -> QueryBuilder {
        return self.push_raw_where(column, "IN", values_list ?? []);
    }

    public fn whereNotIn(self, column: string, values_list: any) -> QueryBuilder {
        return self.push_raw_where(column, "NOT IN", values_list ?? []);
    }

    public fn whereNull(self, column: string) -> QueryBuilder {
        return self.push_raw_where(column, "IS NULL", null);
    }

    public fn whereNotNull(self, column: string) -> QueryBuilder {
        return self.push_raw_where(column, "IS NOT NULL", null);
    }

    public fn whereGroup(self, bool_op: string, callback: any) -> QueryBuilder {
        let sub_qb = new QueryBuilder(self.table_name, self.db_manager);
        callback(sub_qb);
        let b = string(bool_op).upper();
        if b != "OR" {
            b = "AND";
        }
        self.wheres.push({
            "col": "",
            "op": "GROUP",
            "val": sub_qb.wheres,
            "bool": b
        });
        return self;
    }

    public fn groupBy(self, cols: any) -> QueryBuilder {
        if type_of(cols) == "list" {
            for c in cols {
                self.group_cols.push(sql_check_identifier(c));
            }
        } else {
            self.group_cols.push(sql_check_identifier(cols));
        }
        return self;
    }

    public fn having(self, column: string, op: any, val: any = null) -> QueryBuilder {
        sql_check_identifier(column);
        if val == null {
            val = op;
            op = "=";
        }
        self.havings.push({
            "col": column,
            "op": check_sql_op(op),
            "val": val,
            "bool": "AND"
        });
        return self;
    }

    public fn orderBy(self, column: string, dir: string = "ASC") -> QueryBuilder {
        sql_check_identifier(column);
        let d = dir;
        if d != "ASC" and d != "DESC" {
            d = string(d).upper();
            if d != "ASC" and d != "DESC" {
                d = "ASC";
            }
        }
        self.order_col = column;
        self.order_dir = d;
        return self;
    }

    public fn latest(self, column: string = "id") -> QueryBuilder {
        return self.orderBy(column, "DESC");
    }

    public fn oldest(self, column: string = "id") -> QueryBuilder {
        return self.orderBy(column, "ASC");
    }

    public fn limit(self, count: int) -> QueryBuilder {
        self.limit_count = count;
        return self;
    }

    public fn offset(self, count: int) -> QueryBuilder {
        self.offset_count = count;
        return self;
    }

    /// Cache the result of `get()` / `first()` in the active Cache store for `ttl_seconds`.
    public fn cache(self, ttl_seconds: int = 60, custom_key: string = "") -> QueryBuilder {
        self.cache_ttl = ttl_seconds;
        self.cache_key = custom_key;
        return self;
    }

    public fn with(
        self,
        as_key: string,
        related_table: string,
        fk_col: string,
        kind: string = "hasMany",
        owner_key: string = "id"
    ) -> QueryBuilder {
        self.eager_loads.push(
            qb_make_eager_spec(as_key, related_table, fk_col, kind, owner_key)
        );
        return self;
    }

    private fn add_join(
        self,
        join_type: string,
        table: string,
        first_col: string,
        op: string,
        second_col
    ) {
        self.joins.push(qb_make_join_spec(join_type, table, first_col, op, second_col));
        return self;
    }

    public fn join(self, table: string, first: string, op: string, second: any = null) -> QueryBuilder {
        return self.add_join("INNER", table, first, op, second);
    }

    public fn innerJoin(self, table: string, first: string, op: string, second: any = null) -> QueryBuilder {
        return self.add_join("INNER", table, first, op, second);
    }

    public fn leftJoin(self, table: string, first: string, op: string, second: any = null) -> QueryBuilder {
        return self.add_join("LEFT", table, first, op, second);
    }

    public fn rightJoin(self, table: string, first: string, op: string, second: any = null) -> QueryBuilder {
        return self.add_join("RIGHT", table, first, op, second);
    }

    public fn crossJoin(self, table: string) -> QueryBuilder {
        sql_check_identifier(table);
        self.joins.push({
            "type": "CROSS",
            "table": table,
            "first": "",
            "op": "",
            "second": ""
        });
        return self;
    }

    public fn toSql(self) -> string {
        let compiled = self.build_select_sql();
        return compiled["sql"];
    }

    public fn getBindings(self) -> list {
        let compiled = self.build_select_sql();
        return compiled["params"];
    }

    private fn build_select_sql_with(self, limit_override: int, offset_override: int) {
        let drv = "";
        if self.db_manager != null {
            drv = self.db_manager.driver_name();
        }
        return compile_select_sql(
            self.table_name,
            self.select_cols,
            self.joins,
            self.wheres,
            self.order_col,
            self.order_dir,
            limit_override,
            offset_override,
            drv,
            self.group_cols,
            self.havings
        );
    }

    public fn build_select_sql(self) -> map {
        return self.build_select_sql_with(self.limit_count, self.offset_count);
    }

    private fn exec_select(self, sql: string, params: list) -> list {
        return self.db_manager.select(sql, params);
    }

    private fn exec_run(self, sql: string, params: list) -> any {
        return self.db_manager.run_query(sql, params);
    }

    private fn apply_eager_loads(self, rows: list) -> list {
        return apply_qb_eager_loads(self.db_manager, self.eager_loads, rows);
    }

    public fn get(self) -> list {
        let compiled = self.build_select_sql();
        if self.cache_ttl > 0 {
            let ck = self.cache_key;
            if ck == "" {
                ck = "q:" + self.table_name + ":" + sha256(
                    compiled["sql"] + "|" + json_write(compiled["params"])
                ).slice(0, 24);
            }
            let cached = qb_cache_get(ck);
            if cached != null {
                return cached;
            }
            let rows = self.apply_eager_loads(
                self.exec_select(compiled["sql"], compiled["params"])
            );
            qb_cache_put(ck, rows, self.cache_ttl);
            return rows;
        }
        return self.apply_eager_loads(
            self.exec_select(compiled["sql"], compiled["params"])
        );
    }

    public fn first(self) -> any {
        let compiled = self.build_select_sql_with(1, self.offset_count);
        let rows = self.apply_eager_loads(
            self.exec_select(compiled["sql"], compiled["params"])
        );
        if rows.len() > 0 {
            return rows[0];
        }
        return null;
    }

    public fn first_or_fail(self, message: string = "") -> map {
        let row = self.first();
        if row == null {
            let tbl = self.table_name;
            throw not_found(if message != "" {
                message } else {
                "Record not found in {tbl}."
            });
        }
        return row;
    }

    public fn find(self, id: any) -> any {
        return self.where("id", "=", id).first();
    }

    public fn find_or_fail(self, id: any, message: string = "") -> map {
        let row = self.find(id);
        if row == null {
            let tbl = self.table_name;
            throw not_found(if message != "" {
                message } else {
                "Record #{id} not found in {tbl}."
            });
        }
        return row;
    }

    public fn count(self) -> int {
        let head = compile_head(
            "SELECT count(*) as c",
            self.table_name,
            self.joins,
            self.wheres
        );
        let rows = self.exec_select(head["sql"], head["params"]);
        if rows.len() > 0 and rows[0].has("c") {
            return int(rows[0]["c"]);
        }
        return 0;
    }

    public fn exists(self) -> bool {
        let head = compile_head("SELECT 1", self.table_name, self.joins, self.wheres);
        let head_sql = head["sql"];
        let rows = self.exec_select("{head_sql} LIMIT 1", head["params"]);
        return rows.len() > 0;
    }

    public fn value(self, column: string) -> any {
        sql_check_identifier(column);
        let row = self.first();
        if row != null and row.has(column) {
            return row[column];
        }
        return null;
    }

    public fn pluck(self, column: string) -> list {
        sql_check_identifier(column);
        let rows = self.get();
        let out = [];
        let i = 0;
        let n = rows.len();
        while i < n {
            let r = rows[i];
            if r.has(column) {
                out.push(r[column]);
            }
            i += 1;
        }
        return out;
    }

    private fn changes_of(self, res: any) -> int {
        let _ = self;
        if res.has("changes") {
            return int(res["changes"]);
        }
        return 0;
    }

    private fn adjust_column(self, column: string, by: int, sign: string) -> int {
        sql_check_identifier(column);
        let params = [by];
        let where_sql = compile_where_clause(self.wheres, params);
        let tbl = self.table_name;
        return self.changes_of(self.exec_run("UPDATE {tbl} SET {column} = {column} {sign} ?{where_sql}", params));
    }

    public fn increment(self, column: string, by: int = 1) -> int {
        return self.adjust_column(column, by, "+");
    }

    public fn decrement(self, column: string, by: int = 1) -> int {
        return self.adjust_column(column, by, "-");
    }

    public fn exec_window(self, lim: int, off: int) -> list {
        let compiled = self.build_select_sql_with(lim, off);
        return self.apply_eager_loads(
            self.exec_select(compiled["sql"], compiled["params"])
        );
    }

    public fn exec_insert_batch(self, slice_rows: list) {
        let compiled = compile_insert_many_sql(self.table_name, slice_rows);
        self.exec_run(compiled["sql"], compiled["params"]);
    }

    public fn paginate(self, page: int = 1, per_page: int = 15) -> map {
        return qb_exec_paginate(self, page, per_page);
    }

    public fn cursor_paginate(
        self,
        cursor: any = null,
        per_page: int = 20,
        column: string = "id",
        direction: string = "DESC"
    ) -> map {
        sql_check_identifier(column);
        return qb_exec_cursor_paginate(self, cursor, per_page, column, direction);
    }

    public fn insert(self, data: map) -> int {
        let compiled = compile_insert_sql(self.table_name, data);
        let res = self.exec_run(compiled["sql"], compiled["params"]);
        return if res.has("last_id") {
            int(res["last_id"])
        } else {
            0
        };
    }

    public fn insertMany(self, rows: list, chunk_size: int = 100) -> int {
        return qb_exec_insert_many(self, rows, chunk_size);
    }

    public fn upsert(self, rows: list, unique_cols: list, update_cols: list) -> int {
        if rows == null or rows.len() == 0 {
            return 0;
        }
        let drv = if self.db_manager != null {
            self.db_manager.driver_name()
        } else {
            "sqlite"
        };
        let compiled = compile_upsert_sql(self.table_name, rows, unique_cols, update_cols, drv);
        self.exec_run(compiled["sql"], compiled["params"]);
        return rows.len();
    }

    public fn update(self, data: map) -> int {
        let compiled = compile_update_sql(self.table_name, data, self.wheres);
        return self.changes_of(self.exec_run(compiled["sql"], compiled["params"]));
    }

    public fn delete(self) -> int {
        let params = [];
        let where_sql = compile_where_clause(self.wheres, params);
        let tbl = self.table_name;
        return self.changes_of(self.exec_run("DELETE FROM {tbl}{where_sql}", params));
    }
}

public fn sql_escape_like(value: any) -> string {
    return string(value).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
}
