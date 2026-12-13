// framework/Database/Model.mt
// Spid3rWeb Active Record Model Base Class & Eager Loading Facade

import "DB";
import "ModelHelpers";
import "framework/Events/Event";
import "framework/Foundation/Config";

/// Active Record base class providing attributes, casts, hidden columns, dirty tracking, and persistence.
public class Model {
    public let table;
    public let primary_key;
    public let fillable;
    public let guarded;
    public let unguarded;
    public let hidden;
    public let casts;
    public let attributes;
    public let original;
    public let exists;
    public let uses_timestamps;

    fn new (table_name: string = "models", fillable_list = [], attrs = {
    }) {
        self.table = table_name;
        self.primary_key = "id";
        self.fillable = fillable_list;
        if self.fillable == null {
            self.fillable = [];
        }
        self.guarded = [
        "id",
        "role",
        "roles",
        "is_admin",
        "admin",
        "is_superuser",
        "is_staff",
        "permissions",
        "password_hash",
        "remember_token",
        "api_token"
        ];
        self.unguarded = false;
        self.hidden = [];
        self.casts = {
        };
        self.attributes = {
        };
        self.original = {
        };
        self.exists = false;
        self.uses_timestamps = true;

        if attrs != null and type_of(attrs) == "map" {
            for (k, v) in attrs {
                self.attributes[k] = v;
            }
            if self.attributes.has(self.primary_key) and self.attributes[self.primary_key] != null {
                self.exists = true;
                self.sync_original();
            }
        }
    }

    public fn sync_original(self) -> Model {
        self.original = {
        };
        for (k, v) in self.attributes {
            self.original[k] = v;
        }
        return self;
    }

    public fn is_dirty(self, key: string = "") -> bool {
        if key != "" {
            let cur = null;
            if self.attributes.has(key) {
                cur = self.attributes[key];
            }
            let orig = null;
            if self.original.has(key) {
                orig = self.original[key];
            }
            return string(cur) != string(orig);
        }
        for (k, v) in self.attributes {
            if not self.original.has(k) {
                return true;
            }
            if string(v) != string(self.original[k]) {
                return true;
            }
        }
        return false;
    }

    public fn get(self, key: string, default_val: any = null) -> any {
        if self.attributes.has(key) {
            let raw = self.attributes[key];
            if self.casts != null and self.casts.has(key) {
                return cast_attribute_value(string(self.casts[key]), raw);
            }
            return raw;
        }
        return default_val;
    }

    public fn set(self, key: string, value: any) -> Model {
        self.attributes[key] = value;
        return self;
    }

    public fn query(self) -> QueryBuilder {
        return DB.table(self.table);
    }

    private fn fire(self, phase: string) -> list {
        let tbl = self.table;
        return Event.dispatch("model.{tbl}.{phase}", self);
    }

    private fn cancelled(self, results: list) -> bool {
        let _ = self;
        for r in results {
            if r == false {
                return true;
            }
        }
        return false;
    }

    private fn prepare_db_value(self, key: string, val) {
        if self.casts != null and self.casts.has(key) {
            return serialize_attribute_for_db(string(self.casts[key]), val);
        }
        return val;
    }

    public fn is_mass_assignable(self, col: string) -> bool {
        if self.unguarded {
            return true;
        }
        if self.fillable.len() > 0 {
            return self.fillable.contains(col);
        }
        if Config.get("database.strict_mass_assignment", false) == true {
            return false;
        }
        return not self.guarded.contains(col);
    }

    public fn fill(self, attrs: map) -> Model {
        if attrs != null and type_of(attrs) == "map" {
            for (k, v) in attrs {
                let col = string(k);
                if self.is_mass_assignable(col) {
                    self.attributes[col] = v;
                }
            }
        }
        return self;
    }

    private fn collect_dirty_updates(self, data_to_update, has_orig: bool) {
        for (k, v) in self.attributes {
            if k != self.primary_key {
                if not has_orig or self.is_dirty(k) {
                    data_to_update[k] = self.prepare_db_value(k, v);
                }
            }
        }
    }

    public fn save(self) -> any {
        let now = string(unix_time());

        if self.exists {
            let data_to_update = {
            };
            let has_orig = self.original.len() > 0;
            self.collect_dirty_updates(data_to_update, has_orig);
            if self.uses_timestamps {
                data_to_update["updated_at"] = now;
                self.attributes["updated_at"] = now;
            }
            if self.cancelled(self.fire("updating")) {
                return false;
            }
            // Re-collect any attributes mutated by the `updating` listener.
            self.collect_dirty_updates(data_to_update, has_orig);

            if data_to_update.len() > 0 {
                let pk_val = self.attributes[self.primary_key];
                self.query().where(self.primary_key, "=", pk_val).update(data_to_update);
            }
            self.sync_original();
            self.fire("updated");
            return self;
        }

        if self.uses_timestamps {
            if not self.attributes.has("created_at") {
                self.attributes["created_at"] = now;
            }
            if not self.attributes.has("updated_at") {
                self.attributes["updated_at"] = now;
            }
        }
        if self.cancelled(self.fire("creating")) {
            return false;
        }

        let data_to_insert = {
        };
        for (k, v) in self.attributes {
            data_to_insert[k] = self.prepare_db_value(k, v);
        }

        let new_id = self.query().insert(data_to_insert);
        if new_id == null or int(new_id) == 0 {
            let tbl = self.table;
            throw "Model insert failed for table {tbl}";
        }
        self.attributes[self.primary_key] = new_id;
        self.exists = true;
        self.sync_original();
        self.fire("created");
        return self;
    }

    public fn update(self, new_attributes: map) -> any {
        self.fill(new_attributes);
        return self.save();
    }

    public fn delete(self) -> bool {
        if self.exists {
            if self.cancelled(self.fire("deleting")) {
                return false;
            }
            let pk_val = self.attributes[self.primary_key];
            self.query().where(self.primary_key, "=", pk_val).delete();
            self.exists = false;
            self.fire("deleted");
            return true;
        }
        return false;
    }

    public fn to_map(self) -> map {
        let hidden_set = {
        };
        if self.hidden != null {
            for h in self.hidden {
                hidden_set[string(h)] = true;
            }
        }
        let out = {
        };
        for (k, _v) in self.attributes {
            if not hidden_set.has(k) {
                out[k] = self.get(k);
            }
        }
        return out;
    }

    public fn hasMany(self, table: string, foreign_key: string) -> QueryBuilder {
        return DB.table(table).where(foreign_key, "=", self.attributes[self.primary_key]);
    }

    public fn belongsTo(self, table: string, foreign_key: string, owner_key: string = "id") -> any {
        return DB.table(table).where(owner_key, "=", self.attributes[foreign_key]).first();
    }

    public fn reload(self) -> Model {
        if not self.exists {
            return self;
        }
        let pk_val = self.attributes[self.primary_key];
        let rows = self.query().where(self.primary_key, "=", pk_val).limit(1).get();
        if rows.len() > 0 {
            let fresh = {
            };
            let row = rows[0];
            for (k, v) in row {
                fresh[k] = v;
            }
            self.attributes = fresh;
            self.exists = true;
            self.sync_original();
        } else {
            self.exists = false;
        }
        return self;
    }

    public fn touch(self) -> Model {
        if not self.exists {
            return self;
        }
        let now = string(unix_time());
        self.attributes["updated_at"] = now;
        let pk_val = self.attributes[self.primary_key];
        self.query().where(self.primary_key, "=", pk_val).update({
            "updated_at": now
        });
        self.sync_original();
        return self;
    }
}

public fn load_has_many(
    models: list,
    table: string,
    foreign_key: string,
    as_key: string,
    owner_key: string = "id"
) -> list {
    return eager_load_has_many(models, table, foreign_key, as_key, owner_key);
}

public fn load_belongs_to(
    models: list,
    table: string,
    fk_column: string,
    as_key: string,
    owner_key: string = "id"
) -> list {
    return eager_load_belongs_to(models, table, fk_column, as_key, owner_key);
}
