// framework/Database/Schema.mt
// Spid3rWeb DDL Schema Builder & Blueprint (multi-dialect: sqlite, postgres, mysql/mariadb)

import "DB";
import {
    sql_check_identifier
}
from "Connection";

public class ColumnDefinition {
    public let name;
    public let kind;  // id | string | text | integer | float | boolean
    public let len;  // varchar length for string columns
    public let is_primary;
    public let is_unique;
    public let is_nullable;
    public let default_value;
    public let precision;
    public let scale;

    fn new (name: string, kind: string, len: int = 255) {
        self.name = name;
        self.kind = kind;
        self.len = len;
        self.is_primary = false;
        self.is_unique = false;
        self.is_nullable = false;
        self.default_value = null;
        self.precision = 12;
        self.scale = 2;
    }

    public fn unique(self) -> ColumnDefinition {
        self.is_unique = true;
        return self;
    }

    public fn nullable(self) -> ColumnDefinition {
        self.is_nullable = true;
        return self;
    }

    public fn default(self, val: any) -> ColumnDefinition {
        self.default_value = val;
        return self;
    }

    // Per-dialect base type mapping
    fn base_sql(self, dialect: string) -> string {
        if self.kind == "id" {
            if dialect == "postgres" {
                return "SERIAL PRIMARY KEY";
            }
            if dialect == "mysql" {
                return "INT AUTO_INCREMENT PRIMARY KEY";
            }
            return "INTEGER PRIMARY KEY AUTOINCREMENT";
        }
        if self.kind == "string" {
            let col_len = self.len;
            if dialect == "postgres" or dialect == "mysql" {
                return "VARCHAR({col_len})";
            }
            return "TEXT";
        }
        if self.kind == "text" {
            return "TEXT";
        }
        if self.kind == "integer" {
            if dialect == "mysql" {
                return "INT";
            }
            return "INTEGER";
        }
        if self.kind == "bigint" {
            if dialect == "postgres" {
                return "BIGINT";
            }
            if dialect == "mysql" {
                return "BIGINT";
            }
            return "INTEGER";  // SQLite INTEGER is 64-bit already
        }
        if self.kind == "decimal" {
            // Exact numeric where the engine supports it. SQLite has no
            // DECIMAL: it maps to INTEGER minor units by convention (the
            // application stores money as integer minor units anyway).
            if dialect == "sqlite" {
                return "INTEGER";
            }
            let prec = self.precision;
            let sc = self.scale;
            return "NUMERIC({prec},{sc})";
        }
        if self.kind == "float" {
            if dialect == "postgres" {
                return "DOUBLE PRECISION";
            }
            if dialect == "mysql" {
                return "DOUBLE";
            }
            return "REAL";
        }
        if self.kind == "boolean" {
            // The runtime SQL binder does not accept bool parameters, so
            // flags are stored as 0/1 integers on EVERY dialect (including
            // PostgreSQL/MySQL). This keeps inserts/updates portable.
            if dialect == "mysql" {
                return "TINYINT(1)";
            }
            return "INTEGER";
        }
        return "TEXT";
    }

    public fn to_sql(self, dialect: string = "sqlite") -> string {
        let parts = [self.name, self.base_sql(dialect)];
        if self.is_unique {
            parts.push("UNIQUE");
        }
        if not self.is_nullable and not self.is_primary {
            parts.push("NOT NULL");
        }
        if self.default_value != null {
            let def_val = self.default_value;
            if type_of(def_val) == "string" {
                parts.push("DEFAULT '{def_val}'");
            } elif type_of(def_val) == "bool" {
                // Boolean columns are integers on every dialect.
                if def_val {
                    parts.push("DEFAULT 1");
                } else {
                    parts.push("DEFAULT 0");
                }
            } else {
                parts.push("DEFAULT {def_val}");
            }
        }
        return parts.join(" ");
    }
}

/// Fluent DDL table blueprint collecting columns, foreign keys, unique constraints, and indexes.
public class Blueprint {
    public let columns;
    // Table-level clauses (foreign keys, composite uniques) appended after
    // the column definitions in CREATE TABLE.
    public let constraints;
    // Secondary indexes emitted after CREATE TABLE by SchemaBuilder.create.
    public let indexes;

    fn new () {
        self.columns = [];
        self.constraints = [];
        self.indexes = [];
    }

    public fn id(self, name: string = "id") -> ColumnDefinition {
        let col = new ColumnDefinition(name, "id");
        self.columns.push(col);
        return col;
    }

    public fn string(self, name: string, len: int = 255) -> ColumnDefinition {
        let col = new ColumnDefinition(name, "string", len);
        self.columns.push(col);
        return col;
    }

    public fn text(self, name: string) -> ColumnDefinition {
        let col = new ColumnDefinition(name, "text");
        self.columns.push(col);
        return col;
    }

    public fn integer(self, name: string) -> ColumnDefinition {
        let col = new ColumnDefinition(name, "integer");
        self.columns.push(col);
        return col;
    }

    // 64-bit integers: money in minor units, counters, totals.
    public fn bigint(self, name: string) -> ColumnDefinition {
        let col = new ColumnDefinition(name, "bigint");
        self.columns.push(col);
        return col;
    }

    // Exact numeric on PostgreSQL/MySQL (NUMERIC/DECIMAL). SQLite maps to
    // INTEGER — apps store money as integer minor units, never floats.
    public fn decimal(
        self,
        name: string,
        precision: int = 12,
        scale: int = 2
    ) -> ColumnDefinition {
        let col = new ColumnDefinition(name, "decimal");
        col.precision = precision;
        col.scale = scale;
        self.columns.push(col);
        return col;
    }

    // FOREIGN KEY (col) REFERENCES ref_table(ref_col) ON DELETE/UPDATE ...
    // Identifiers are validated with the shared guard before interpolation.
    public fn foreign(
        self,
        column: string,
        ref_table: string,
        ref_column: string,
        on_delete: string = "RESTRICT",
        on_update: string = "CASCADE"
    ) -> Blueprint {
        let c = sql_check_identifier(column);
        let t = sql_check_identifier(ref_table);
        let r = sql_check_identifier(ref_column);
        // Actions are fixed vocabulary — never pass user input here.
        let allowed_delete = ["CASCADE", "RESTRICT", "SET NULL", "NO ACTION"];
        let allowed_update = ["CASCADE", "RESTRICT", "SET NULL", "NO ACTION"];
        let od = string(on_delete).upper();
        let ou = string(on_update).upper();
        if not allowed_delete.contains(od) {
            od = "RESTRICT";
        }
        if not allowed_update.contains(ou) {
            ou = "CASCADE";
        }
        self.constraints.push(
            "FOREIGN KEY (" + c + ") REFERENCES " + t + "(" + r + ") ON DELETE " + od + " ON UPDATE " + ou
        );
        return self;
    }

    // Composite UNIQUE constraint (single-column uniqueness is .unique()
    // on a ColumnDefinition).
    public fn unique_columns(self, cols: list) -> Blueprint {
        let safe = [];
        for c in cols {
            safe.push(sql_check_identifier(string(c)));
        }
        self.constraints.push("UNIQUE (" + safe.join(", ") + ")");
        return self;
    }

    // Secondary index; `name` must be unique within the schema. Emitted
    // after CREATE TABLE by SchemaBuilder.create (portable: MySQL has no
    // CREATE INDEX IF NOT EXISTS, so duplicates are tolerated by name).
    public fn index(self, name: string, cols: list, is_unique: bool = false) -> Blueprint {
        let safe = [];
        for c in cols {
            safe.push(sql_check_identifier(string(c)));
        }
        self.indexes.push({
            "name": sql_check_identifier(name),
            "columns": safe,
            "unique": is_unique
        });
        return self;
    }

    public fn float(self, name: string) -> ColumnDefinition {
        let col = new ColumnDefinition(name, "float");
        self.columns.push(col);
        return col;
    }

    public fn boolean(self, name: string) -> ColumnDefinition {
        let col = new ColumnDefinition(name, "boolean");
        self.columns.push(col);
        return col;
    }

    // Timestamps stay TEXT/VARCHAR across dialects because the Active Record
    // layer stores unix_time() string values in created_at / updated_at.
    public fn timestamps(self) {
        let c1 = new ColumnDefinition("created_at", "text");
        c1.nullable();
        self.columns.push(c1);

        let c2 = new ColumnDefinition("updated_at", "text");
        c2.nullable();
        self.columns.push(c2);
    }

    public fn to_sql(self, table_name: string, dialect: string = "sqlite") -> string {
        let col_defs = [];
        for col in self.columns {
            col_defs.push(col.to_sql(dialect));
        }
        for clause in self.constraints {
            col_defs.push(clause);
        }
        return "CREATE TABLE IF NOT EXISTS " + table_name + " (\n  " + col_defs.join(",\n  ") + "\n);";
    }
}

/// Multi-dialect DDL schema facade (`create`, `table`, `dropIfExists`).
public class SchemaBuilder {
    fn new () {
        let _ = self;
    }

    fn dialect(self) -> string {
        let _ = self;
        let d = DB.driver_name();
        // MariaDB uses MySQL DDL
        if d == "mariadb" {
            return "mysql";
        }
        return d;
    }

    // Table/column identifiers are interpolated into DDL — validate them
    // with the shared identifier guard so user-influenced names can never
    // inject SQL.
    fn check_identifier(self, name: string) -> string {
        let _ = self;
        return sql_check_identifier(name);
    }

    public fn create(self, table_name: string, callback: any) -> bool {
        let blueprint = new Blueprint();
        callback(blueprint);
        let safe_name = self.check_identifier(table_name);
        let dialect = self.dialect();
        let sql = blueprint.to_sql(safe_name, dialect);
        DB.statement(sql);
        // Secondary indexes: IF NOT EXISTS where supported; MySQL needs a
        // plain CREATE INDEX with duplicate-name errors tolerated.
        let i = 0;
        while i < blueprint.indexes.len() {
            let idx = blueprint.indexes[i];
            let kind = "INDEX ";
            if idx["unique"] {
                kind = "UNIQUE INDEX ";
            }
            let guard = "IF NOT EXISTS ";
            if dialect == "mysql" {
                guard = "";
            }
            let index_sql = "CREATE " + kind + guard + idx["name"] + " ON "
            + safe_name + " (" + idx["columns"].join(", ") + ");";
            try {
                DB.statement(index_sql);
            } catch (e) {
                let msg = string(e).lower();
                if dialect == "mysql" and (
                    msg.contains("already exists") or msg.contains("duplicate key")
                ) {
                    // Idempotent re-run on MySQL.
                } else {
                    throw e;
                }
            }
            i += 1;
        }
        return true;
    }

    // ALTER TABLE helper: add new columns to an existing table.
    // Emits one ALTER TABLE ... ADD COLUMN per column in the blueprint.
    // Note: Column.to_sql() already renders "name TYPE", so no extra
    // name prefix here. Duplicate-column errors are tolerated so the
    // call is idempotent.
    public fn table(self, table_name: string, callback: any) -> bool {
        let blueprint = new Blueprint();
        callback(blueprint);
        let safe_name = self.check_identifier(table_name);
        for col in blueprint.columns {
            let sql = "ALTER TABLE " + safe_name + " ADD COLUMN "
            + col.to_sql(self.dialect()) + ";";
            try {
                DB.statement(sql);
            } catch (e) {
                // Only tolerate "column already exists" — anything else
                // (syntax, locking, permissions) is a real failure and
                // must not be silently recorded as applied.
                let msg = string(e).lower();
                if msg.contains("duplicate column") or msg.contains("already exists") or msg.contains("42701") {
                    // Column already exists — treat as applied.
                } else {
                    throw e;
                }
            }
        }
        return true;
    }

    public fn dropIfExists(self, table_name: string) -> bool {
        let sql = "DROP TABLE IF EXISTS " + self.check_identifier(table_name) + ";";
        DB.statement(sql);
        return true;
    }
}

public let Schema = new SchemaBuilder();
