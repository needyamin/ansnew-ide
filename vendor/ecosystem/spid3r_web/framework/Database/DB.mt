// framework/Database/DB.mt
// Spid3rWeb Database Facade â€” global DB singleton.
// Implementation lives in DatabaseManager.mt (connections/transactions)
// and QueryBuilder.mt (fluent query building); this shell only wires
// the shared entry point every consumer imports as "framework/Database/DB".

import "DatabaseManager";
import "framework/Foundation/Env";

// Load .env (project root) BEFORE the DB singleton below is constructed, so
// SPID3R_DB_DRIVER and connection settings can come from the file. Real OS
// environment variables always take precedence.
let _env_file_loaded = load_env_file(".env");

// Global DB Facade Singleton
/// Global database facade singleton bound from environment and `.env` settings.
public let DB = new DatabaseManager();
