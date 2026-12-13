// framework/Database/ModelRepository.mt
// Spid3rWeb v2.0 High-Performance Zero-Boilerplate ModelRepository
// Features pre-built hidden sets, zero-hydration row formatting, bulk insertMany/upsert,
// cursor pagination, query caching, eager loading, and named DB connections.

import "DB";
import "Model";
import "ModelHelpers";

/// Zero-boilerplate table repository configured via options map (`fillable`, `hidden`, `casts`, `connection`).
public class ModelRepository {
    public let table;
    public let primary_key;
    public let fillable;
    public let hidden;
    public let casts;
    public let uses_timestamps;
    public let connection_name;
    private let hidden_set;
    private let has_hidden;
    private let has_casts;

    fn new (table_name: string, opts = {
    }) {
        self.table = table_name;
        self.primary_key = "id";
        self.fillable = [];
        self.hidden = [];
        self.casts = {
        };
        self.uses_timestamps = true;
        self.connection_name = "";
        self.hidden_set = {
        };
        self.has_hidden = false;
        self.has_casts = false;

        if opts != null and type_of(opts) == "map" {
            if opts.has("primary_key") {
                self.primary_key = string(opts["primary_key"]);
            }
            if opts.has("fillable") and type_of(opts["fillable"]) == "list" {
                self.fillable = opts["fillable"];
            }
            if opts.has("hidden") and type_of(opts["hidden"]) == "list" {
                self.hidden = opts["hidden"];
                for h in self.hidden {
                    self.hidden_set[string(h)] = true;
                    self.has_hidden = true;
                }
            }
            if opts.has("casts") and type_of(opts["casts"]) == "map" {
                self.casts = opts["casts"];
                if self.casts.len() > 0 {
                    self.has_casts = true;
                }
            }
            if opts.has("timestamps") {
                self.uses_timestamps = opts["timestamps"] == true;
            }
            if opts.has("connection") {
                self.connection_name = string(opts["connection"]);
            }
        }
    }

    private fn db_mgr(self) {
        if self.connection_name != "" {
            return DB.named(self.connection_name);
        }
        return DB;
    }

    public fn new_instance(self, attrs: any = {
    }) -> Model {
        let m = new Model(self.table, self.fillable, attrs);
        m.primary_key = self.primary_key;
        m.hidden = self.hidden;
        m.casts = self.casts;
        m.uses_timestamps = self.uses_timestamps;
        return m;
    }

    public fn hydrate(self, row: any) -> any {
        if row == null {
            return null;
        }
        let m = self.new_instance(row);
        m.exists = true;
        m.sync_original();
        return m;
    }

    public fn hydrate_many(self, rows: any) -> list {
        let out = [];
        if rows == null {
            return out;
        }
        let i = 0;
        let n = rows.len();
        while i < n {
            out.push(self.hydrate(rows[i]));
            i += 1;
        }
        return out;
    }

    /// Zero-hydration fast row formatting: strips hidden fields and applies casts directly
    /// on the SQL row map without allocating intermediate `Model` objects or `original` snapshots.
    public fn format_row(self, row: any) -> any {
        if row == null {
            return null;
        }
        if not self.has_hidden and not self.has_casts {
            return row;
        }
        let out = {
        };
        for (k, v) in row {
            if self.has_hidden and self.hidden_set.has(k) {
                continue;
            }
            if self.has_casts and self.casts.has(k) {
                out[k] = cast_attribute_value(string(self.casts[k]), v);
            } else {
                out[k] = v;
            }
        }
        return out;
    }

    public fn format_rows(self, rows: any) -> list {
        if rows == null {
            return [];
        }
        if not self.has_hidden and not self.has_casts {
            return rows;
        }
        let out = [];
        let i = 0;
        let n = rows.len();
        while i < n {
            out.push(self.format_row(rows[i]));
            i += 1;
        }
        return out;
    }

    public fn query(self) -> QueryBuilder {
        return self.db_mgr().table(self.table);
    }

    public fn all(self) -> list {
        return self.hydrate_many(self.query().get());
    }

    public fn find(self, id: any) -> any {
        return self.hydrate(self.query().where(self.primary_key, "=", id).first());
    }

    public fn find_or_fail(self, id: any, message: string = "") -> Model {
        return self.hydrate(self.query().find_or_fail(id, message));
    }

    public fn first(self) -> any {
        return self.hydrate(self.query().first());
    }

    public fn first_or_fail(self, message: string = "") -> Model {
        return self.hydrate(self.query().first_or_fail(message));
    }

    public fn create(self, attrs: map) -> any {
        let m = self.new_instance({
        });
        m.fill(attrs);
        return m.save();
    }

    public fn insertMany(self, rows: list, chunk_size: int = 100) -> int {
        return self.query().insertMany(rows, chunk_size);
    }

    public fn upsert(self, rows: list, unique_cols: list, update_cols: list) -> int {
        return self.query().upsert(rows, unique_cols, update_cols);
    }

    public fn update_or_create(self, search_attrs: map, update_attrs: map = {
    }) -> any {
        let q = self.query();
        for (k, v) in search_attrs {
            q.where(k, "=", v);
        }
        let existing_row = q.first();
        if existing_row != null {
            return self.hydrate(existing_row).update(update_attrs);
        }
        let merged = {
        };
        for (k, v) in search_attrs {
            merged[k] = v;
        }
        for (k, v) in update_attrs {
            merged[k] = v;
        }
        return self.create(merged);
    }

    public fn destroy(self, id: any) -> bool {
        let m = self.find(id);
        if m == null {
            return false;
        }
        return m.delete();
    }

    public fn where(self, column: string, op: any, val: any = null) -> QueryBuilder {
        return self.query().where(column, op, val);
    }

    public fn whereIn(self, column: string, values_list: any) -> QueryBuilder {
        return self.query().whereIn(column, values_list);
    }

    public fn orderBy(self, column: string, dir: string = "ASC") -> QueryBuilder {
        return self.query().orderBy(column, dir);
    }

    public fn latest(self, column: string = "id") -> QueryBuilder {
        return self.query().latest(column);
    }

    public fn oldest(self, column: string = "id") -> QueryBuilder {
        return self.query().oldest(column);
    }

    public fn cache(self, ttl_seconds: int = 60, custom_key: string = "") -> QueryBuilder {
        return self.query().cache(ttl_seconds, custom_key);
    }

    public fn with(
        self,
        as_key: string,
        related_table: string,
        fk_col: string,
        kind: string = "hasMany",
        owner_key: string = "id"
    ) -> QueryBuilder {
        return self.query().with(as_key, related_table, fk_col, kind, owner_key);
    }

    public fn paginate(self, page: int = 1, per_page: int = 15) -> map {
        let res = self.query().paginate(page, per_page);
        res["data"] = self.format_rows(res["data"]);
        return res;
    }

    public fn cursor_paginate(
        self,
        cursor: any = null,
        per_page: int = 20,
        direction: string = "DESC"
    ) -> map {
        let res = self.query().cursor_paginate(cursor, per_page, self.primary_key, direction);
        res["data"] = self.format_rows(res["data"]);
        return res;
    }

    public fn count(self) -> int {
        return self.query().count();
    }

    public fn exists(self) -> bool {
        return self.query().exists();
    }
}

public fn define_model(table_name: string, opts: map = {
}) -> ModelRepository {
    return new ModelRepository(table_name, opts);
}
