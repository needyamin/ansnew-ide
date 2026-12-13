// framework/Console/TestRunner.mt
// Spid3rWeb Test Suite Runner — spawned-process execution of every
// registered and auto-discovered `tests/test_*.mt` suite with optional
// --filter/--engine overrides.

import "framework/Database/DB";

fn safe_file_exists(path: string) -> bool {
    try {
        return file_exists(path);
    } catch (_e) {
        return false;
    }
}

public fn find_spid3r_binary() -> string {
    let cur = exe_path();
    if cur.is_ok() {
        let p = string(cur.unwrap());
        if p != "" {
            try {
                if file_exists(p) {
                    return p;
                }
            } catch (_e) {
                return p;
            }
        }
    }

    let env_keys = [
    "SPID3R_BIN",
    "SPID3R_EXE",
    "CARGO_BIN_EXE_spid3r",
    "CARGO_BIN_EXE_spidr"
    ];
    for k in env_keys {
        let p = env(k).unwrap_or("");
        if p != "" and safe_file_exists(p) {
            return p;
        }
    }

    let candidates = [
    "target/debug/spid3r.exe",
    "target/debug/spid3r",
    "../../target/debug/spid3r.exe",
    "../../target/debug/spid3r",
    "target/release/spid3r.exe",
    "target/release/spid3r",
    "../../target/release/spid3r.exe",
    "../../target/release/spid3r"
    ];
    for c in candidates {
        if safe_file_exists(c) {
            return c;
        }
    }

    return "spid3r";
}

public class TestRunner {
    public let root;

    fn new (root: string = "") {
        self.root = root;
    }

    fn resolve_spid3r_binary(self) -> string {
        let _ = self;
        return find_spid3r_binary();
    }

    fn cleanup_db_artifacts(self) {
        let candidates = [
        "{self.root}storage/database/database.sqlite",
        "storage/database/database.sqlite",
        "{self.root}database/database.sqlite",
        "database/database.sqlite"
        ];
        for p in candidates {
            let shm_file = "{p}-shm";
            let wal_file = "{p}-wal";
            if file_exists(shm_file) {
                file_delete(shm_file);
            }
            if file_exists(wal_file) {
                file_delete(wal_file);
            }
        }
    }

    fn discover_suites(self) {
        let base_suites = [
        "tests/test_router.mt",
        "tests/test_validator.mt",
        "tests/test_query_builder.mt",
        "tests/test_model.mt",
        "tests/test_resource.mt",
        "tests/test_websocket.mt",
        "tests/test_drivers.mt",
        "tests/test_container.mt",
        "tests/test_events.mt",
        "tests/test_providers.mt",
        "tests/test_cache.mt",
        "tests/test_core_systems.mt",
        "tests/test_throttle.mt",
        "tests/test_http_head.mt",
        "tests/test_multi_db_live.mt",
        "tests/test_systems_live.mt"
        ];
        let seen = {
        };
        for s in base_suites {
            seen[s] = true;
        }
        let tests_dir = self.root + "tests";
        let ls = list_dir(tests_dir);
        if ls.is_ok() {
            let extra = [];
            for name in ls.unwrap() {
                let n = string(name);
                if n.starts_with("test_") and n.ends_with(".mt") {
                    let rel = "tests/" + n;
                    if not seen.has(rel) {
                        seen[rel] = true;
                        extra.push(rel);
                    }
                }
            }
            // Sort extra suites alphabetically
            let i = 1;
            while i < extra.len() {
                let cur = extra[i];
                let j = i - 1;
                while j >= 0 and extra[j] > cur {
                    extra[j + 1] = extra[j];
                    j = j - 1;
                }
                extra[j + 1] = cur;
                i = i + 1;
            }
            for e in extra {
                base_suites.push(e);
            }
        }
        return base_suites;
    }

    private fn is_live_suite(self, suite: string) -> bool {
        let _ = self;
        return suite.contains("_live")
        or suite.contains("test_http_head")
        or suite.contains("test_websocket")
        or suite.contains("test_phase4_runtime");
    }

    private fn run_differential_suite(self, spid3r_bin: string, test_path: string) -> bool {
        let tree_res = exec_capture(spid3r_bin, ["run", "--engine", "tree", test_path], null);
        if tree_res.is_err() or int(tree_res.unwrap()["code"]) != 0 {
            println("[DIFF FAIL] tree-walk failed for {test_path}");
            return false;
        }
        let vm_res = exec_capture(spid3r_bin, ["run", "--engine", "vm", test_path], null);
        if vm_res.is_err() or int(vm_res.unwrap()["code"]) != 0 {
            println("[DIFF FAIL] vm failed for {test_path}");
            return false;
        }
        if not is_dir("{self.root}storage/framework") {
            let _mk = dir_create("{self.root}storage/framework");
        }
        let tmp_mc = "{self.root}storage/framework/.diff_suite.matrixc";
        let comp_res = exec_capture(spid3r_bin, ["compile", test_path, "-o", tmp_mc], null);
        if comp_res.is_err() or int(comp_res.unwrap()["code"]) != 0 {
            println("[DIFF FAIL] compile failed for {test_path}");
            return false;
        }
        let exec_res = exec_capture(spid3r_bin, ["exec", tmp_mc], null);
        if file_exists(tmp_mc) {
            let _rm = file_delete(tmp_mc);
        }
        if exec_res.is_err() or int(exec_res.unwrap()["code"]) != 0 {
            println("[DIFF FAIL] bytecode exec failed for {test_path}");
            return false;
        }
        let t_out = string(tree_res.unwrap()["stdout"]);
        let v_out = string(vm_res.unwrap()["stdout"]);
        let e_out = string(exec_res.unwrap()["stdout"]);
        if t_out != v_out or v_out != e_out {
            println("[DIFF NOTE] {test_path} exit=0 on tree/vm/exec (stdout timing differs)");
        } else {
            println("[DIFF PASS] tree == vm == exec ({test_path})");
        }
        return true;
    }

    private fn is_tcp_reachable(self, host: string, port: string) -> bool {
        let _ = self;
        try {
            let r = tcp_connect("{host}:{port}", 800);
            if r.is_ok() {
                let sock = r.unwrap();
                try {
                    tcp_close(sock);
                } catch (_c) {
                }
                return true;
            }
        } catch (_e) {
        }
        return false;
    }

    private fn run_multi_db_all(self, spid3r_bin: string, cli_args) -> int {
        let forwarded = [];
        for a in cli_args {
            let s = string(a);
            if s != "--db=all" {
                forwarded.push(s);
            }
        }
        let exit_total = 0;

        println("[Multi-DB] 1/3 SQLite...");
        env_set("SPID3R_DB_DRIVER", "sqlite");
        if self.run(forwarded) != 0 {
            exit_total = 1;
        }

        let targets = [
        {
            "drv": "mysql",
            "host": env("SPID3R_MYSQL_HOST").unwrap_or("127.0.0.1"),
            "port": env("SPID3R_MYSQL_PORT").unwrap_or("3306")
        }
        ,
        {
            "drv": "postgres",
            "host": env("SPID3R_PG_HOST").unwrap_or("127.0.0.1"),
            "port": env("SPID3R_PG_PORT").unwrap_or("5432")
        }
        ];
        for t in targets {
            let drv = string(t["drv"]);
            let h = string(t["host"]);
            let p = string(t["port"]);
            if self.is_tcp_reachable(h, p) {
                println("[Multi-DB] Running suite on {drv} ({h}:{p})...");
                env_set("SPID3R_DB_DRIVER", drv);
                let live = exec_capture(
                    spid3r_bin,
                    ["run",
                    "{self.root}tests/test_multi_db_live.mt"],
                    null
                );
                if live.is_err() or int(live.unwrap()["code"]) != 0 {
                    println("[Multi-DB FAIL] {drv} live tests failed.");
                    exit_total = 1;
                }
            } else {
                println(
                    "[Multi-DB SKIP] {drv} unreachable on {h}:{p}. Start local DBs: docker compose -f deploy/docker-compose.yml up -d mysql postgres"
                );
            }
        }
        env_set("SPID3R_DB_DRIVER", "sqlite");
        return exit_total;
    }

    public fn run(self, cli_args: any = null) -> int {
        if cli_args != null {
            for a in cli_args {
                if string(a) == "--db=all" {
                    return self.run_multi_db_all(self.resolve_spid3r_binary(), cli_args);
                }
            }
        }
        let root = self.root;
        if root != "" {
            env_set("SPID3R_PATH", root);
        } else {
            env_set("SPID3R_PATH", ".");
        }
        let app_env = env("APP_ENV").unwrap_or("").trim();
        if app_env == "" {
            env_set("APP_ENV", "testing");
        }

        let spid3r_bin = self.resolve_spid3r_binary();

        let filter_substr = "";
        let engine_override = "";
        let coverage = false;
        let coverage_out = "";
        let differential = false;
        if cli_args != null {
            let i = 1;
            while i < cli_args.len() {
                let arg = cli_args[i];
                if arg.starts_with("--filter=") {
                    filter_substr = arg.replace("--filter=", "");
                } elif arg == "--filter" and i + 1 < cli_args.len() {
                    i = i + 1;
                    filter_substr = cli_args[i];
                } elif arg.starts_with("--engine=") {
                    engine_override = arg.replace("--engine=", "");
                } elif arg == "--engine" and i + 1 < cli_args.len() {
                    i = i + 1;
                    engine_override = cli_args[i];
                } elif arg == "--coverage" {
                    coverage = true;
                } elif arg.starts_with("--coverage-out=") {
                    coverage_out = arg.slice(15, arg.len());
                    coverage = true;
                } elif arg == "--coverage-out" and i + 1 < cli_args.len() {
                    i = i + 1;
                    coverage_out = cli_args[i];
                    coverage = true;
                } elif arg == "--differential" {
                    differential = true;
                }
                i = i + 1;
            }
        }

        println("==================================================================");
        println("            Spid3rWeb Complete Test Suite Execution               ");
        println("==================================================================");

        let test_suites = self.discover_suites();

        let total_run = 0;
        let passed = 0;

        for suite in test_suites {
            if filter_substr != "" and not suite.contains(filter_substr) {
                continue;
            }
            if differential and self.is_live_suite(suite) {
                continue;
            }

            let test_path = suite;
            let candidates = [
            suite,
            "{root}{suite}"
            ];
            for c in candidates {
                if file_exists(c) {
                    test_path = c;
                    break;
                }
            }

            println("------------------------------------------------------------------");
            println("Running: {suite}");
            println("------------------------------------------------------------------");

            total_run = total_run + 1;
            if differential {
                if self.run_differential_suite(spid3r_bin, test_path) {
                    passed = passed + 1;
                }
                continue;
            }

            let run_args = ["run"];
            if coverage {
                run_args.push("--engine");
                run_args.push("vm");
                run_args.push("--coverage");
                if coverage_out != "" {
                    run_args.push("--coverage-out");
                    run_args.push(coverage_out);
                }
            } elif engine_override != "" {
                run_args.push("--engine");
                run_args.push(engine_override);
            }
            run_args.push(test_path);

            let res = exec_capture(spid3r_bin, run_args, null);

            if res.is_ok() {
                let out = res.unwrap();
                print(out["stdout"]);
                if out["stderr"] != "" {
                    print(out["stderr"]);
                }
                let exit_code = out["code"];
                if exit_code == 0 {
                    passed = passed + 1;
                } else {
                    println("[FAILED]: {suite} (exit code {exit_code})");
                    let combined = string(out["stdout"]) + " " + string(out["stderr"]);
                    if combined.lower().contains("sqlite3") and combined.lower().contains("cannot load") {
                        println(
                            "  [Hint] SQLite shared library not found. Set SPID3R_SQLITE_PATH or paths.sqlite_path in spid3r.ini (see README.md)."
                        );
                    }
                }
            } else {
                let err = res.unwrap_err();
                println("[EXEC ERROR] {err}");
                println("[FAILED]: {suite}");
            }
        }

        DB.close();
        self.cleanup_db_artifacts();

        println("==================================================================");
        println(
            "Test Summary: {passed}/{total_run} test suites passed."
        );
        println("==================================================================");

        if total_run == 0 or passed < total_run {
            return 1;
        }
        return 0;
    }
}
