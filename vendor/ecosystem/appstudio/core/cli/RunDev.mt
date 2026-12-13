// cli/RunDev.mt
// Native preview (run), hot-reload watcher (dev), and static checker (check).

import "Fs" as fs;
import "Manifest" as man;
import "Exec" as ex;

public fn cmd_run(appdir: string, engine: string = "", devtools: bool = false) -> int {
    let entry = man.find_entry(appdir);
    if entry == "" {
        println(
            "error: no app entry found in " + appdir + " (expected app.mt or studio.json entry)"
        );
        return 2;
    }
    fs.setup_import_path_for(appdir);
    let host = fs.host_page(appdir);
    println("running " + entry + "  (close the window to exit)");
    let g_args = ["gui", entry, "--html", host, "--engine", if engine.trim() != "" {
        engine.trim() } else {
        "vm"
    }
    ];
    if devtools {
        g_args.push("--devtools");
    }
    let r = exec_capture("spid3r", g_args, null);
    if r.is_err() {
        println("error: failed to launch gui: " + string(r.unwrap_err()));
        return 1;
    }
    let m = r.unwrap();
    ex.flush_child_output(m);
    return int(m["code"]);
}

fn pid_set() -> list {
    let pids = [];
    if fs.is_windows() {
        let out = exec_capture(
            "tasklist",
            ["/FI",
            "IMAGENAME eq spid3r.exe",
            "/FO",
            "CSV",
            "/NH"],
            null
        );
        if out.is_err() {
            return pids;
        }
        for row in string(out.unwrap()["stdout"]).split("\n") {
            let t = string(row).trim();
            if t == "" or not t.contains("spid3r") {
                continue;
            }
            let q1 = fs.str_find_from(t, "\",\"", 0) + 3;
            let q2 = fs.str_find_from(t, "\"", q1);
            if q1 > 2 and q2 > q1 {
                pids.push(t.slice(q1, q2).trim());
            }
        }
        return pids;
    }
    let p_out = exec_capture("pgrep", ["-x", "spid3r"], null);
    if p_out.is_ok() and int(p_out.unwrap()["code"]) == 0 {
        for row in string(p_out.unwrap()["stdout"]).split("\n") {
            let t = string(row).trim();
            if t != "" {
                pids.push(t);
            }
        }
        return pids;
    }
    let ps_out = exec_capture("ps", ["-eo", "pid,comm"], null);
    if ps_out.is_ok() {
        for row in string(ps_out.unwrap()["stdout"]).split("\n") {
            let t = string(row).trim();
            if t.ends_with("spid3r") {
                let parts = t.split(" ");
                if parts.len() > 0 and string(parts[0]).trim() != "" {
                    pids.push(string(parts[0]).trim());
                }
            }
        }
    }
    return pids;
}

fn kill_pid(pid: string) {
    if pid == "" {
        return;
    }
    if fs.is_windows() {
        exec_capture("taskkill", ["/F", "/PID", pid, "/T"], null);
        return;
    }
    let r = exec_capture("kill", ["-TERM", pid], null);
    if r.is_err() or int(r.unwrap()["code"]) != 0 {
        exec_capture("kill", ["-9", pid], null);
    }
}

fn list_contains(xs: list, v: string) -> bool {
    for x in xs {
        if string(x) == v {
            return true;
        }
    }
    return false;
}

public fn cmd_dev(appdir: string, engine: string = "", devtools: bool = false) -> int {
    let entry = man.find_entry(appdir);
    if entry == "" {
        println("error: no app entry found in " + appdir);
        return 2;
    }
    fs.setup_import_path_for(appdir);
    let host = fs.host_page(appdir);
    let clean_dir = fs.trim_slash(appdir);
    let done_flag = fs.join_dir(clean_dir, ".studio-dev-done");
    let reload_flag = ".studio-reload";
    println(
        "dev mode: watching " + clean_dir + "  (save a file to hot-reload; close the app window to exit)"
    );

    let generations = 0;
    let sig0 = "";
    while true {
        if file_exists(done_flag) {
            remove_file(done_flag);
        }
        if file_exists(reload_flag) {
            remove_file(reload_flag);
        }
        sig0 = fs.source_signature(clean_dir);
        let before = pid_set();
        spawn fn() {
            let app_pid = "";
            let tries = 0;
            while tries < 30 and app_pid == "" {
                if file_exists(done_flag) {
                    return;
                }
                sleep_ms(150);
                let found = pid_set();
                for p in found {
                    if not list_contains(before, string(p)) {
                        app_pid = string(p);
                        break;
                    }
                }
                tries += 1;
            }
            if app_pid == "" {
                return;
            }
            let last = fs.source_signature(clean_dir);
            while not file_exists(done_flag) {
                sleep_ms(400);
                if file_exists(done_flag) {
                    return;
                }
                let cur = fs.source_signature(clean_dir);
                if cur != last {
                    write_file(reload_flag, "1");
                    sleep_ms(350);
                    kill_pid(app_pid);
                    return;
                }
            }
        };
        let g_args = ["gui", entry, "--html", host, "--engine", if engine.trim() != "" {
            engine.trim() } else {
            "vm"
        }
        ];
        if devtools {
            g_args.push("--devtools");
        }
        let r = exec_capture("spid3r", g_args, null);
        write_file(done_flag, "1");
        sleep_ms(450);
        if file_exists(done_flag) {
            remove_file(done_flag);
        }
        if file_exists(reload_flag) {
            remove_file(reload_flag);
        }
        if r.is_err() {
            println("error: failed to launch gui: " + string(r.unwrap_err()));
            return 1;
        }
        let m = r.unwrap();
        ex.flush_child_output(m);
        generations += 1;
        let now_sig = fs.source_signature(clean_dir);
        if now_sig != sig0 {
            println("change detected — reloading app (preserving state)...");
            continue;
        }
        if file_exists(".studio-hot-state.json") {
            let _rm_hs = remove_file(".studio-hot-state.json");
        }
        println("dev session ended (" + string(generations) + " runs).");
        return 0;
    }
    return 0;
}

fn collect_arch_files(dir: string, out: list) {
    let ld = list_dir(dir);
    if ld.is_err() {
        return;
    }
    for item in ld.unwrap() {
        let name = string(item);
        let p = fs.join_dir(dir, name);
        if is_dir(p) {
            if name == "vendor" or name == "build" or name == "dist" or name == ".git" or name == "storage" {
                continue;
            }
            collect_arch_files(p, out);
        } elif is_file(p) and (name.ends_with(".mt")) {
            out.push(p);
        }
    }
}

fn extract_import_target(trimmed_line: string) -> string {
    if not trimmed_line.starts_with("import ") {
        return "";
    }
    let q1 = trimmed_line.index_of("\"");
    if q1 < 0 {
        return "";
    }
    let tail = trimmed_line.slice(q1 + 1, trimmed_line.len());
    let q2 = tail.index_of("\"");
    if q2 < 0 {
        return "";
    }
    return tail.slice(0, q2).replace("\\", "/");
}

fn is_forbidden_prefix_or_exact(imp_path: string, blocked: list) -> bool {
    for b in blocked {
        let bs = string(b);
        if imp_path == bs or imp_path.starts_with(bs) {
            return true;
        }
    }
    return false;
}

fn find_secret_kv_call(trimmed_line: string) -> string {
    for fn_pat in ["storage.set(", "state.set("] {
        let idx = fs.str_find_from(trimmed_line, fn_pat, 0);
        if idx >= 0 {
            let after = trimmed_line.slice(idx + fn_pat.len(), trimmed_line.len()).trim();
            if after.starts_with("\"") {
                let tail = after.slice(1, after.len());
                let q2 = tail.index_of("\"");
                if q2 > 0 {
                    let key_low = tail.slice(0, q2).lower();
                    for sec_tok in [
                    "token",
                    "password",
                    "passwd",
                    "secret",
                    "api_key",
                    "apikey",
                    "private_key",
                    ] {
                        if key_low.contains(sec_tok) {
                            return key_low;
                        }
                    }
                }
            }
        }
    }
    return "";
}

fn push_arch_violation(violations: list, code: string, file: string, message: string) {
    violations.push({
        "code": code,
        "file": file,
        "message": message,
    });
}

/// Static architecture linter enforcing MVC layer boundaries and secret hygiene (ARCH-01..ARCH-06).
public fn check_architecture(appdir: string) -> map {
    let clean_dir = fs.trim_slash(appdir);
    let files = [];
    collect_arch_files(clean_dir, files);
    files.sort();

    let is_mvc = is_dir(fs.join_dir(clean_dir, "views")) and is_dir(
        fs.join_dir(clean_dir, "services")
    );
    let violations = [];
    let prefix = clean_dir + "/";

    for fp in files {
        let fpath = string(fp);
        let rel = if fpath.starts_with(prefix) {
            fpath.slice(prefix.len(), fpath.len())
        } else {
            fpath
        };
        let r = read_file(fpath);
        if r.is_err() {
            continue;
        }
        let raw = string(r.unwrap());
        let rows = raw.split("\n");
        let is_view = rel.starts_with("views/") or rel.starts_with("components/");
        let is_domain = rel.starts_with("models/") or rel.starts_with("repositories/") or rel.starts_with("services/");
        let is_ctrl = rel.starts_with("controllers/");
        let is_test = rel.starts_with("tests/");
        let non_empty = 0;

        for row in rows {
            let t = string(row).trim();
            if t != "" {
                non_empty += 1;
            }
            if t.starts_with("//") {
                continue;
            }
            let imp = extract_import_target(t);
            if imp != "" {
                if imp.contains("..") {
                    push_arch_violation(
                        violations,
                        "ARCH-06",
                        rel,
                        "Parent-relative import '" + imp + "' is disallowed; use app-root-relative paths."
                    );
                }
                if is_view and is_forbidden_prefix_or_exact(
                    imp,
                    [
                    "studio/Storage",
                    "vendor/studio/Storage",
                    "studio/Http",
                    "vendor/studio/Http",
                    "studio/Store",
                    "vendor/studio/Store",
                    "studio/Cookies",
                    "vendor/studio/Cookies",
                    "studio/Session",
                    "vendor/studio/Session",
                    "repositories/",
                    "services/",
                    ]
                ) {
                    push_arch_violation(
                        violations,
                        "ARCH-01",
                        rel,
                        "Pure view/component must not import '" + imp + "'; delegate via Controller events and State."
                    );
                }
                if is_domain and is_forbidden_prefix_or_exact(
                    imp,
                    [
                    "studio/Components",
                    "vendor/studio/Components",
                    "studio/Render",
                    "vendor/studio/Render",
                    "studio/CSS",
                    "vendor/studio/CSS",
                    "views/",
                    "components/",
                    ]
                ) {
                    push_arch_violation(
                        violations,
                        "ARCH-02",
                        rel,
                        "Domain/repository/service must not import UI module '" + imp + "'."
                    );
                }
                if is_ctrl and is_forbidden_prefix_or_exact(
                    imp,
                    [
                    "studio/Http",
                    "vendor/studio/Http",
                    "studio/Storage",
                    "vendor/studio/Storage",
                    ]
                ) {
                    push_arch_violation(
                        violations,
                        "ARCH-03",
                        rel,
                        "Controller must not import '" + imp + "' directly; call a Service method instead."
                    );
                }
            }
            if not is_test {
                let sec_key = find_secret_kv_call(t);
                if sec_key != "" {
                    push_arch_violation(
                        violations,
                        "ARCH-04",
                        rel,
                        "Potential secret key '" + sec_key + "' written to plain Storage/State; use Bridge.secure_set or studio/Session."
                    );
                }
            }
        }

        if is_mvc and (rel == "app.mt") and non_empty > 250 {
            push_arch_violation(
                violations,
                "ARCH-05",
                rel,
                "Composition root exceeds 250 non-empty lines (" + string(non_empty) + "); extract controllers/services."
            );
        }
    }

    return {
        "ok": violations.len() == 0,
        "checked_files": files.len(),
        "violations": violations,
    };
}

fn should_auto_run_arch(appdir: string) -> bool {
    let clean_dir = fs.trim_slash(appdir);
    if is_dir(fs.join_dir(clean_dir, "views")) or is_dir(fs.join_dir(clean_dir, "models")) {
        return true;
    }
    let mr = read_file(fs.join_dir(clean_dir, "studio.json"));
    if mr.is_ok() {
        try {
            let parsed = json_parse(string(mr.unwrap()).trim());
            if type_of(parsed) == "map" and parsed.has("architecture") and string(parsed["architecture"]).lower() == "mvc" {
                return true;
            }
        } catch (_e) {
            let _ = _e;
        }
    }
    return false;
}

public fn cmd_check(appdir: string, run_arch: bool = false) -> int {
    let entry = man.find_entry(appdir);
    if entry == "" {
        println("error: no app entry found in " + appdir);
        return 2;
    }
    if not ex.supports_gui_builtins() and fs.base_name(entry) == "main.mt" {
        let app_entry = fs.join_dir(appdir, "app.mt");
        if file_exists(app_entry) {
            entry = app_entry;
            println("note: headless spid3r binary (no gui_* builtins); checking " + entry);
        }
    }
    fs.setup_import_path_for(appdir);
    let r = exec_capture("spid3r", ["check", entry], null);
    if r.is_err() {
        println("error: " + string(r.unwrap_err()));
        return 1;
    }
    let m = r.unwrap();
    ex.flush_child_output(m);
    let code = int(m["code"]);
    if code == 0 {
        println("check ok: " + entry);
    } else {
        return code;
    }

    if run_arch or should_auto_run_arch(appdir) {
        let rep = check_architecture(appdir);
        let vlist = rep["violations"];
        if vlist.len() > 0 {
            for v in vlist {
                println(
                    "error[" + string(v["code"]) + "]: " + string(v["file"]) + ": " + string(v["message"])
                );
            }
            return 1;
        }
        println(
            "arch check ok: " + appdir + " (" + string(rep["checked_files"]) + " file(s))"
        );
    }
    return 0;
}
