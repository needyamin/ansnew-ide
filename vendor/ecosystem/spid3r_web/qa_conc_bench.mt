// qa_conc_bench.mt — TEMPORARY QA concurrency probe (delete after run)
// Measures sqlite select throughput: 1 thread vs 4 vs 8 concurrent workers
// under default pool_size=4 (per investigator hypothesis: pool churn above 4).
import "framework/Database/DB";
import "framework/Database/Schema";

fn do_selects(n: int) {
    let i = 0;
    while i < n {
        let _rows = DB.table("qa_conc_items").where("val", ">", 50).limit(20).get();
        i += 1;
    }
}

fn main() {
    Schema.dropIfExists("qa_conc_items");
    Schema.create("qa_conc_items", fn(t) {
        t.id();
        t.string("tag");
        t.integer("val");
    });
    let j = 0;
    while j < 200 {
        DB.table("qa_conc_items").insert({"tag": "seed", "val": j});
        j += 1;
    }

    do_selects(20); // warm-up

    let s0 = now_ms();
    do_selects(400);
    let s_ms = now_ms() - s0;
    println("sequential 1-thread  400 selects: " + string(s_ms) + " ms  -> " + string(int(400 * 1000 / s_ms)) + " ops/sec");

    let k = 0;
    while k < 2 {
        let workers = 4;
        if k == 1 {
            workers = 8;
        }
        let done = channel(workers);
        let w = 0;
        let t0 = now_ms();
        while w < workers {
            spawn (fn() {
                do_selects(100);
                done.send("ok");
            });
            w += 1;
        }
        let rec = 0;
        while rec < workers {
            let _m = done.recv();
            rec += 1;
        }
        let ms = now_ms() - t0;
        println("concurrent " + string(workers) + "-thread 400 selects: " + string(ms) + " ms  -> " + string(int(400 * 1000 / ms)) + " ops/sec");
        k += 1;
    }

    Schema.dropIfExists("qa_conc_items");
    DB.close();
}
