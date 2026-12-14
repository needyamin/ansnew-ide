// tests/test_v2_concurrency_safety.mt
// Regression & stress suite for Wave 1 P1 audit fixes:
//   - SQLite pooled connections & scoped DB.transaction(fn(tx) { ... }) isolation
//   - Nested SAVEPOINT support inside scoped transactions
//   - Concurrent workers mixing committed & rolled-back transactions + standalone writes
//   - Mutex-guarded, bounded QueryExtras cache & Connection identifier cache

import "framework/Database/DB";
import "framework/Database/Schema";
import "framework/Database/QueryExtras";
import "framework/Database/Connection";
import "framework/Foundation/Config";
import "framework/Http/Response";
import "framework/Http/Middleware";
import "framework/Http/Request";

fn check_eq(actual, expected, label: string) {
    let a = string(actual);
    let e = string(expected);
    if a != e {
        throw "FAIL [{label}]: expected '{e}', got '{a}'";
    }
}

fn assert_true(cond: bool, label: string) {
    if not cond {
        throw "FAIL [{label}]: expected true, got false";
    }
}

fn setup_table() {
    Schema.dropIfExists("v2_conc_items");
    Schema.create("v2_conc_items", fn(t) {
        t.id();
        t.string("tag");
        t.integer("val");
    });
}

fn test_scoped_transactions_and_savepoints() {
    setup_table();

    // 1. Scoped transaction commit + nested savepoint rollback
    let out = DB.transaction(fn(tx) {
        tx.table("v2_conc_items").insert({
            "tag": "outer_ok", "val": 1
        });
        let inner_failed = false;
        try {
            tx.transaction(fn(sp) {
                sp.table("v2_conc_items").insert({
                    "tag": "inner_rolled_back", "val": 2
                });
                throw "abort savepoint";
            });
        } catch (_e) {
            inner_failed = true;
        }
        assert_true(inner_failed, "nested savepoint threw error");
        tx.table("v2_conc_items").insert({
            "tag": "outer_after_sp", "val": 3
        });
        return "committed";
    });
    check_eq(out, "committed", "scoped transaction returns callback result");
    check_eq(
        DB.table("v2_conc_items").where("tag", "=", "outer_ok").count(),
        1,
        "outer insert before savepoint committed"
    );
    check_eq(
        DB.table("v2_conc_items").where("tag", "=", "inner_rolled_back").count(),
        0,
        "rolled-back savepoint row not persisted"
    );
    check_eq(
        DB.table("v2_conc_items").where("tag", "=", "outer_after_sp").count(),
        1,
        "outer insert after savepoint committed"
    );

    // 2. Scoped transaction full rollback
    let rolled = false;
    try {
        DB.transaction(fn(tx) {
            tx.table("v2_conc_items").insert({
                "tag": "must_not_exist", "val": 99
            });
            throw "boom";
        });
    } catch (_e2) {
        rolled = true;
    }
    assert_true(rolled, "scoped transaction rollback re-throws");
    check_eq(
        DB.table("v2_conc_items").where("tag", "=", "must_not_exist").count(),
        0,
        "rolled-back scoped transaction wrote zero rows"
    );

    // 3. Backward-compatible 0-arg legacy transaction still works
    DB.transaction(fn() {
        DB.table("v2_conc_items").insert({
            "tag": "legacy_ok", "val": 7
        });
    });
    check_eq(
        DB.table("v2_conc_items").where("tag", "=", "legacy_ok").count(),
        1,
        "legacy 0-arg transaction commits cleanly"
    );

    println("  [PASS] test_scoped_transactions_and_savepoints");
}

fn test_concurrent_sqlite_transactions_no_interleaving() {
    setup_table();
    let done = channel(8);

    // Spawn 4 workers: 2 roll back scoped transactions while 2 commit scoped & standalone writes.
    let w1 = spawn (fn() {
        let i = 0;
        while i < 8 {
            try {
                DB.transaction(fn(tx) {
                    tx.table("v2_conc_items").insert({
                        "tag": "rb_a", "val": i
                    });
                    sleep_ms(2);
                    throw "intentional rollback";
                });
            } catch (_e) {
            }
            i += 1;
        }
        done.send("w1");
    });

    let w2 = spawn (fn() {
        let i = 0;
        while i < 8 {
            DB.transaction(fn(tx) {
                tx.table("v2_conc_items").insert({
                    "tag": "ok_tx", "val": i
                });
            });
            i += 1;
        }
        done.send("w2");
    });

    let w3 = spawn (fn() {
        let i = 0;
        while i < 8 {
            DB.table("v2_conc_items").insert({
                "tag": "ok_direct", "val": i
            });
            i += 1;
        }
        done.send("w3");
    });

    let w4 = spawn (fn() {
        let i = 0;
        while i < 12 {
            let _rows = DB.table("v2_conc_items").limit(5).get();
            i += 1;
        }
        done.send("w4");
    });

    let _t1 = w1;
    let _t2 = w2;
    let _t3 = w3;
    let _t4 = w4;
    let received = 0;
    while received < 4 {
        let _m = done.recv();
        received += 1;
    }

    check_eq(
        DB.table("v2_conc_items").where("tag", "=", "rb_a").count(),
        0,
        "rolled-back worker never leaked rows"
    );
    check_eq(
        DB.table("v2_conc_items").where("tag", "=", "ok_tx").count(),
        8,
        "committed tx worker persisted all 8 rows despite concurrent rollbacks"
    );
    check_eq(
        DB.table("v2_conc_items").where("tag", "=", "ok_direct").count(),
        8,
        "direct pooled inserts persisted all 8 rows without interleaving into rollback"
    );
    println("  [PASS] test_concurrent_sqlite_transactions_no_interleaving");
}

fn test_query_cache_mutex_and_bounded_eviction() {
    qb_flush_cache();
    qb_set_cache_max_entries(24);
    let done = channel(8);

    let i = 0;
    while i < 4 {
        let worker_id = i;
        let _h = spawn (fn() {
            let j = 0;
            while j < 40 {
                let k = "q:{worker_id}:{j}";
                qb_cache_put(k, {
                    "w": worker_id, "j": j
                }, 60);
                let _v = qb_cache_get(k);
                let _ident = sql_check_identifier("tbl_{worker_id}.col_{j}");
                j += 1;
            }
            done.send(worker_id);
        });
        i += 1;
    }

    let got = 0;
    while got < 4 {
        let _r = done.recv();
        got += 1;
    }

    let sz = qb_cache_size();
    assert_true(sz <= 24, "query cache bounded to max_entries=24 (got {sz})");
    assert_true(sz > 0, "query cache retains active entries");

    qb_set_cache_max_entries(1024);
    qb_flush_cache();
    println("  [PASS] test_query_cache_mutex_and_bounded_eviction");
}

class ConcLegacyMw {
    fn new () {
        let _ = self;
    }

    public fn handle(self, req: any) -> any {
        let _ = self;
        req.data["legacy_ran"] = true;
        return null;
    }
}

fn test_concurrent_config_headers_and_middleware_caches() {
    let done = channel(8);
    let orig_name = Config.get("app.name", "Spid3rWeb");

    let w = 0;
    while w < 4 {
        let wid = w;
        let _h = spawn (fn() {
            let err_msg = "";
            try {
                let j = 0;
                while j < 30 {
                    if wid == 0 and j % 5 == 0 {
                        Config.set("app.conc_probe", j);
                    }
                    let _nm = Config.get("app.name", "Spid3rWeb");
                    let _has = Config.has("app.conc_probe");
                    let hdrs = default_security_headers();
                    assert_true(
                        hdrs.has("x-content-type-options"),
                        "security header snapshot intact"
                    );
                    let req = new Request({
                        "method": "GET",
                        "path": "/ping",
                        "headers": {
                        }
                        ,
                        "body": ""
                    });
                    let pipe = new Pipeline();
                    let res = pipe.send(req).through([new ConcLegacyMw()]).then(fn(r) {
                        assert_true(r.data.has("legacy_ran"), "legacy middleware ran");
                        return text("ok");
                    });
                    check_eq(res.status_code, 200, "pipeline returned 200");
                    j += 1;
                }
            } catch (we) {
                err_msg = "worker {wid}: " +string(we);
            }
            done.send(err_msg);
        });
        w += 1;
    }

    let got = 0;
    let first_err = "";
    while got < 4 {
        let em = string(done.recv());
        if em != "" and first_err == "" {
            first_err = em;
        }
        got += 1;
    }
    Config.set("app.name", orig_name);
    if first_err != "" {
        throw first_err;
    }
    println("  [PASS] test_concurrent_config_headers_and_middleware_caches");
}

fn main() {
    println("\n=== Running v2.0 Concurrency & Data Integrity Suite ===");
    try {
        test_scoped_transactions_and_savepoints();
        test_concurrent_sqlite_transactions_no_interleaving();
        test_query_cache_mutex_and_bounded_eviction();
        test_concurrent_config_headers_and_middleware_caches();
    } finally {
        Schema.dropIfExists("v2_conc_items");
        DB.close();
    }
    println("=== All Concurrency & Data Integrity Tests Passed! ===\n");
}
