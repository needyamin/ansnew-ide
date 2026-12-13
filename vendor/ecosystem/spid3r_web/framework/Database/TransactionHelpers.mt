// framework/Database/TransactionHelpers.mt
// Extracted strict arity detection, scoped SAVEPOINT transactions, and legacy 0-arg
// transaction handling for DatabaseManager (keeps DatabaseManager.mt well under 500 lines).

import "framework/Foundation/Config";

let _legacy_tx_warn_lock = mutex(true);
let _legacy_tx_warned = {
    "done": false
};

/// Strict runtime arity-mismatch check for Spid3r VM/Tree call errors.
/// Never matches generic domain errors containing "argument" or "parameter".
public fn is_tx_arity_mismatch(err: any) -> bool {
    let msg = string(err).lower();
    if msg.contains("arity mismatch") {
        return true;
    }
    let has_expects = msg.contains("expects ") or msg.contains("expected ");
    return has_expects and msg.contains("argument") and msg.contains("got ");
}

/// Nested SAVEPOINT transaction on a scoped transaction DatabaseManager.
public fn run_scoped_savepoint_tx(mgr: any, callback: any) -> any {
    let sp = "sp_tx_" + string(mgr.tx_depth);
    let conn = mgr.db_handle;
    mgr.tx_depth = mgr.tx_depth + 1;
    conn.exec("SAVEPOINT " + sp);
    try {
        let out = null;
        let ran_before = mgr.tx_touched;
        mgr.tx_touched = false;
        try {
            out = callback(mgr);
        } catch (e1) {
            if not mgr.tx_touched and is_tx_arity_mismatch(e1) {
                out = callback();
            } else {
                mgr.tx_touched = ran_before or mgr.tx_touched;
                throw e1;
            }
        }
        mgr.tx_touched = ran_before or mgr.tx_touched;
        conn.exec("RELEASE SAVEPOINT " + sp);
        mgr.tx_depth = mgr.tx_depth - 1;
        return out;
    } catch (e) {
        try {
            conn.exec("ROLLBACK TO SAVEPOINT " + sp);
            conn.exec("RELEASE SAVEPOINT " + sp);
        } catch (_rb) {
        }
        mgr.tx_depth = mgr.tx_depth - 1;
        throw e;
    }
}

fn warn_legacy_tx_once() {
    if resolve_app_env() == "testing" {
        return;
    }
    let should_warn = false;
    let _g = _legacy_tx_warn_lock.lock();
    if not _legacy_tx_warned["done"] {
        _legacy_tx_warned["done"] = true;
        should_warn = true;
    }
    _legacy_tx_warn_lock.unlock();
    if should_warn {
        eprint(
            "[Spid3rWeb] Deprecation: 0-arg DB.transaction(fn() { ... }) is not multi-worker isolated; migrate to DB.transaction(fn(tx) { tx.table(...); }).\n"
        );
    }
}

/// Legacy 0-arg global transaction (backward compatibility for single-threaded scripts/tests).
public fn run_legacy_tx(mgr: any, tx_lock: any, callback: any) -> any {
    warn_legacy_tx_once();
    let _g = tx_lock.lock();
    let conn = null;
    try {
        mgr.tx_depth = 1;
        conn = mgr.connection();
        conn.set_in_transaction(true);
        conn.exec(conn.begin_sql());
        let result = callback();
        conn.exec(conn.commit_sql());
        return result;
    } catch (e) {
        if conn != null {
            try {
                conn.exec(conn.rollback_sql());
            } catch (_rb_err) {
            }
        }
        throw e;
    } finally {
        if conn != null {
            conn.set_in_transaction(false);
        }
        mgr.tx_depth = 0;
        tx_lock.unlock();
    }
}
