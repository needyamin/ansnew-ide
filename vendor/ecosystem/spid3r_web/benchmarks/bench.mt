// benchmarks/bench.mt
// Spid3rWeb Micro-Benchmarks
//
// Measures framework hot paths with wall-clock timing. Run under each
// execution engine and compare honestly:
//
//   spid3r run benchmarks/bench.mt                    # tree-walk interpreter
//   spid3r run --engine vm benchmarks/bench.mt        # bytecode VM
//
// Rules: no assertions (a benchmark that flakes is a benchmark nobody
// runs); fixed iteration counts; warm-up pass before timing; only measured
// numbers get published (benchmarks/RESULTS.md).

import "framework/Core";
import "framework/Http/Router";
import "framework/Database/DB";
import "framework/Database/Schema";
import "framework/Database/ModelRepository";
import "framework/View/BD";
import "framework/Microservice/ModuleBus";

fn compute_rate(ops: int, ms: int) -> int {
    if ms < 1 {
        return ops * 1_000;
    }
    return int(ops * 1_000 / ms);
}

fn fmt_rate(ops: int, ms: int) -> string {
    if ms < 1 {
        return string(ops) + " ops (<1 ms)";
    }
    let rate = int(ops * 1_000 / ms);
    return string(rate) + " ops/sec";
}

fn time_block(iterations: int, body: any) -> int {
    // Warm-up (JIT-free, but primes caches and the template loader).
    body();
    let start = now_ms();
    let i = 0;
    while i < iterations {
        body();
        i += 1;
    }
    return now_ms() - start;
}

// ---------------------------------------------------------------------------

fn bench_route_matching() -> int {
    let r = new Router();
    let i = 0;
    while i < 200 {
        r.get("/static/path/{i}", fn(_req) {
            return null;
        });
        r.get("/users/{i}/posts/:id", fn(_req) {
            return null;
        });
        i += 1;
    }
    let hits = {
        "n": 0
    };
    let target = "/users/128/posts/4567";
    let ms = time_block(2000, fn() {
        let m = r.match_route("GET", target);
        if m != null {
            hits["n"] = hits["n"] + 1;
        }
    });
    let rate = fmt_rate(2000, ms);
    println(
        "route matching (200 routes, param capture) : {rate}  ({ms} ms)"
    );
    return compute_rate(2000, ms);
}

fn bench_query_compilation() -> int {
    let ms = time_block(3000, fn() {
        let _sql = DB.table("bench_items")
        .where("status", "=", "active")
        .where("score", ">", 10)
        .whereIn("kind", ["a", "b", "c"])
        .orderBy("created_at", "DESC")
        .limit(20)
        .toSql();
    });
    let rate = fmt_rate(3000, ms);
    println(
        "query compilation (4 clauses + IN + order)  : {rate}  ({ms} ms)"
    );
    return compute_rate(3000, ms);
}

fn bench_json_roundtrip() -> int {
    let payload = {
        "id": 42,
        "name": "bench",
        "tags": ["a", "b", "c"],
        "meta": {
            "nested": true, "score": 1.5, "when": "2026-11-06"
        }
    };
    let sink = {
        "n": 0
    };
    let ms = time_block(2000, fn() {
        let parsed = json_parse(json_write(payload));
        if parsed["id"] == 42 {
            sink["n"] = sink["n"] + 1;
        }
    });
    let rate = fmt_rate(2000, ms);
    println(
        "JSON write+parse round-trip (nested)        : {rate}  ({ms} ms)"
    );
    return compute_rate(2000, ms);
}

fn bench_view_render() -> int {
    let data = {
        "title": "Benchmark",
        "items": ["one", "two", "three", "four", "five"]
    };
    // Fail fast if the template is missing — a bench of error strings is
    // worthless.
    let probe = global_bd.render("bench", data);
    if probe.contains("BD Error") {
        throw "bench_view template missing: {probe}";
    }
    let ms = time_block(2000, fn() {
        let _html = global_bd.render("bench", data);
    });
    let rate = fmt_rate(2000, ms);
    println(
        "BD template render (interpolation+loop)     : {rate}  ({ms} ms)"
    );
    return compute_rate(2000, ms);
}

fn bench_sqlite_crud() -> int {
    if DB.driver_name() != "sqlite" {
        println(
            "sqlite CRUD                                 : skipped (driver is " + DB.driver_name() + ")"
        );
        return -1;
    }
    Schema.dropIfExists("bench_items");
    Schema.create("bench_items", fn(t) {
        t.id();
        t.string("title");
        t.integer("score");
        t.string("status");
        t.timestamps();
    });

    // INSERT x 200
    let n = 200;
    let start = now_ms();
    let i = 0;
    while i < n {
        DB.table("bench_items").insert({
            "title": "item {i}",
            "score": i,
            "status": "active",
            "created_at": "2026-11-06",
            "updated_at": "2026-11-06"
        });
        i += 1;
    }
    let ins_ms = now_ms() - start;

    // SELECT (full scan with WHERE) x 300
    start = now_ms();
    i = 0;
    while i < 300 {
        let rows = DB.table("bench_items").where("score", ">", 100).get();
        if rows.len() != 99 {
            throw "bench select returned wrong row count";
        }
        i += 1;
    }
    let sel_ms = now_ms() - start;

    // UPDATE x 200
    start = now_ms();
    i = 0;
    while i < n {
        DB.table("bench_items").where("id", "=", i + 1).update({
            "status": "seen"
        });
        i += 1;
    }
    let upd_ms = now_ms() - start;

    Schema.dropIfExists("bench_items");

    // BULK INSERT x 200 (single multi-row INSERT via insertMany)
    Schema.create("bench_items", fn(t) {
        t.id();
        t.string("title");
        t.integer("score");
        t.string("status");
        t.timestamps();
    });
    let bulk_rows = [];
    let bi = 0;
    while bi < n {
        bulk_rows.push({
            "title": "item {bi}",
            "score": bi,
            "status": "active",
            "created_at": "2026-11-06",
            "updated_at": "2026-11-06"
        });
        bi += 1;
    }
    start = now_ms();
    DB.table("bench_items").insertMany(bulk_rows);
    let bulk_ms = now_ms() - start;

    Schema.dropIfExists("bench_items");
    let ins_rate = fmt_rate(n, ins_ms);
    let bulk_rate = fmt_rate(n, bulk_ms);
    let sel_rate = fmt_rate(300, sel_ms);
    let upd_rate = fmt_rate(n, upd_ms);
    println(
        "sqlite insert x{n}                          : {ins_rate}  ({ins_ms} ms)"
    );
    println(
        "sqlite insertMany x{n} (bulk)               : {bulk_rate}  ({bulk_ms} ms)"
    );
    println(
        "sqlite select x300 (WHERE >, 200 rows)      : {sel_rate}  ({sel_ms} ms)"
    );
    println(
        "sqlite update x{n}                          : {upd_rate}  ({upd_ms} ms)"
    );
    return compute_rate(300, sel_ms);
}

fn bench_core_request_lifecycle() -> int {
    let app = core_app();
    app.get("/health", fn(_req) {
        return api_ok({
            "status": "ok"
        });
    });
    let raw = {
        "method": "GET", "path": "/health", "headers": {
        }
    };
    let ms = time_block(2000, fn() {
        let _res = app.handle_request(raw);
    });
    let rate = fmt_rate(2000, ms);
    println(
        "core_app GET /health (full lifecycle)       : {rate}  ({ms} ms)"
    );
    return compute_rate(2000, ms);
}

fn bench_module_bus_local() -> int {
    let bus = new ModuleBus("orders");
    bus.register("users", "get", fn(p, _ctx) {
        return {
            "id": p["id"], "ok": true
        };
    });
    let payload = {
        "id": 42
    };
    let ms = time_block(5000, fn() {
        let _r = bus.call("users", "get", payload);
    });
    let rate = fmt_rate(5000, ms);
    println(
        "ModuleBus local in-process call             : {rate}  ({ms} ms)"
    );
    return compute_rate(5000, ms);
}

fn main() -> int {
    let gate = env("SPID3R_BENCH_GATE").unwrap_or("").trim() == "1";
    for a in args() {
        if string(a) == "--gate" {
            gate = true;
        }
    }
    let epoch = now_ms();
    println("==================================================================");
    println(" Spid3rWeb micro-benchmarks — {epoch} ms epoch");
    println("==================================================================");
    let r_route = bench_route_matching();
    let r_req = bench_core_request_lifecycle();
    let r_bus = bench_module_bus_local();
    let r_query = bench_query_compilation();
    let r_json = bench_json_roundtrip();
    let r_view = bench_view_render();
    let r_sql = bench_sqlite_crud();
    let _ = r_req;
    let _ = r_bus;
    DB.close();
    println("==================================================================");
    if gate {
        let checks = [
        ["route_matching", r_route, 50_000],
        ["query_compilation", r_query, 10_000],
        ["json_roundtrip", r_json, 60_000],
        ["view_render", r_view, 8_000]
        ];
        if r_sql >= 0 {
            checks.push(["sqlite_select", r_sql, 1_500]);
        }
        let gate_fails = 0;
        for c in checks {
            let label = string(c[0]);
            let actual = int(c[1]);
            let floor_val = int(c[2]);
            if actual >= floor_val {
                println("[Perf Gate] {label}: PASS ({actual} >= {floor_val} ops/sec)");
            } else {
                println("[Perf Gate] {label}: FAIL ({actual} < {floor_val} ops/sec)");
                gate_fails = gate_fails + 1;
            }
        }
        if gate_fails > 0 {
            throw "Framework perf gate failed ({gate_fails} regression(s))";
        }
        println("[Perf Gate] Passed against benchmarks/RESULTS.md floors.");
    }
    return 0;
}
