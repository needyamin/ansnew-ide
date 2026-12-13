// gui/Jobs.mt
// Background job runner, process/service manager, CLI wrappers, and project scanner.

import "studio/App" as appkit;
import "studio/State" as state;
import "studio/Storage" as storage;

public fn is_windows() -> bool {
    let wd = env("WINDIR");
    if string(wd) != "none" {
        return true;
    }
    let os_v = env("OS");
    if string(os_v) != "none" and string(os_v.unwrap()).lower().contains("windows") {
        return true;
    }
    return false;
}

public fn trim_slash(p: string) -> string {
    let t = string(p).replace("\\", "/");
    while t.len() > 1 and t.ends_with("/") {
        t = t.slice(0, t.len() - 1);
    }
    return t;
}

public fn str_find_from(s: string, needle: string, from: int) -> int {
    let n = s.len();
    let nl = needle.len();
    if nl == 0 or nl > n {
        return -1;
    }
    let i = from;
    while i <= n - nl {
        if s.slice(i, i + nl) == needle {
            return i;
        }
        i += 1;
    }
    return -1;
}

public fn join_dir(a: string, b: string) -> string {
    let ta = trim_slash(a);
    let tb = trim_slash(b);
    if ta == "" or ta == "." {
        return tb;
    }
    if tb == "" or tb == "." {
        return ta;
    }
    if ta == "/" {
        return "/" + tb;
    }
    return ta + "/" + tb;
}

public fn base_name(p: string) -> string {
    let t = trim_slash(p);
    let parts = t.split("/");
    if parts.len() == 0 {
        return t;
    }
    return string(parts[parts.len() - 1]);
}

public fn first_line(s: string) -> string {
    for row in string(s).split("\n") {
        let t = string(row).trim();
        if t != "" and not t.starts_with("█") and not t.starts_with("╱") and not t.starts_with("╚") {
            return t;
        }
    }
    return "";
}

public fn sanitize_ident(s: string) -> string {
    let out = "";
    let i = 0;
    while i < s.len() {
        let ch = string(s[i]);
        let ok = (ch >= "a" and ch <= "z") or (ch >= "A" and ch <= "Z") or (ch >= "0" and ch <= "9");
        if ok {
            out += ch;
        }
        i += 1;
    }
    if out == "" {
        return "App";
    }
    return out;
}

public fn sh_quote(s: string) -> string {
    return "'" + string(s).replace("'", "'\"'\"'") + "'";
}

public fn fw_root_abs() -> string {
    let cached = string(state.get_or("fw_root_abs", ""));
    if cached != "" {
        return cached;
    }
    let res = ".";
    let c = cwd();
    if c.is_ok() {
        let out = trim_slash(string(c.unwrap()));
        if out != "" {
            res = out;
        }
    }
    state.set("fw_root_abs", res);
    return res;
}

public fn win_to_wsl(p: string) -> string {
    let ap = trim_slash(p);
    if ap == "." {
        ap = fw_root_abs();
    } elif ap.len() >= 2 and ap[1] != ":" and not ap.starts_with("/") {
        ap = join_dir(fw_root_abs(), ap);
    }
    if is_windows() and ap.len() >= 2 and ap[1] == ":" {
        let drv = string(ap[0]).lower();
        let rest = "";
        if ap.len() > 2 {
            if ap[2] == "/" {
                rest = ap.slice(3, ap.len());
            } else {
                rest = ap.slice(2, ap.len());
            }
        }
        return "/mnt/" + drv + "/" + rest;
    }
    return ap;
}

public fn run_exec(cmd: string, cmd_args: list, cwd = null) -> map {
    let r = exec_capture(cmd, cmd_args, cwd);
    if r.is_err() {
        return {
            "code": 1, "stdout": "", "stderr": string(r.unwrap_err())
        };
    }
    let m = r.unwrap();
    return {
        "code": int(m["code"]), "stdout": string(m["stdout"]), "stderr": string(m["stderr"])
    };
}

fn cmd_quote_win(s: string) -> string {
    if s == "" {
        return "\"\"";
    }
    if s.contains(" ") or s.contains("&") or s.contains("(") or s.contains(")") {
        return "\"" + s.replace("\"", "\\\"") + "\"";
    }
    return s;
}

public fn run_studio_cli(cli_args: list) -> map {
    if is_windows() {
        let line = "set SPID3R_PATH=& spid3r run studio.mt";
        for a in cli_args {
            line += " " + cmd_quote_win(string(a));
        }
        return run_exec("cmd", ["/c", line], null);
    }
    let args2 = ["-u", "SPID3R_PATH", "spid3r", "run", "studio.mt"];
    for a in cli_args {
        args2.push(string(a));
    }
    return run_exec("env", args2, null);
}

public fn run_wsl_bash(cmd_str: string) -> map {
    let prefix = "if [ -d \"$HOME/.local/share/swiftly/bin\" ]; then PATH=\"$HOME/.local/share/swiftly/bin:$PATH\"; fi; "
    + "if [ -d \"$HOME/.local/bin\" ]; then PATH=\"$HOME/.local/bin:$PATH\"; fi; export PATH; ";
    if is_windows() {
        return run_exec("wsl", ["-e", "bash", "-lc", prefix + cmd_str], null);
    }
    return run_exec("bash", ["-lc", prefix + cmd_str], null);
}

public fn run_shell(cmd_str: string) -> map {
    if is_windows() {
        return run_exec("powershell", ["-NoProfile", "-Command", cmd_str], null);
    }
    return run_exec("bash", ["-lc", cmd_str], null);
}

public fn cap_logs(existing: list, text: string, max_lines: int = 180) -> list {
    let out = [];
    for item in existing {
        out.push(string(item));
    }
    for row in string(text).split("\n") {
        let line = string(row).replace("\r", "");
        if line != "" {
            out.push(line);
        }
    }
    while out.len() > max_lines {
        out.remove_at(0);
    }
    return out;
}

fn join_lines(xs: list) -> string {
    if xs.len() == 0 {
        return "";
    }
    let out = "";
    let i = 0;
    while i < xs.len() {
        if i > 0 {
            out += "\n";
        }
        out += string(xs[i]);
        i += 1;
    }
    return out;
}

public fn append_log(text: string) {
    let cur = state.get_list("job_logs");
    let next = cap_logs(cur, text, 80);
    state.set("job_logs", next);
    state.set("job_logs_str", join_lines(next));
    // Repaint on every line. Without this the console drawer only redraws when
    // some other state change happens to schedule a frame, so a long job looks
    // frozen at whatever line landed before the last repaint — the exact symptom
    // of "stuck at 'checking the device chain...'" while the CLI is still running.
    appkit.request_render();
}

public fn append_exec_logs(m: map) {
    let so = string(m["stdout"]).trim();
    let se = string(m["stderr"]).trim();
    if so != "" {
        append_log(so);
    }
    if se != "" {
        append_log(se);
    }
}

/// Pop up a modal telling the user exactly what they must do (and offering a
/// one-click action: "reauth" | "bind" | "retry" | "" for info only).
public fn need_user(
    title: string,
    body: string,
    action_label: string = "",
    action_id: string = ""
) {
    state.set("need_user", {
        "title": title, "body": body, "label": action_label, "action": action_id
    });
    append_log("ACTION NEEDED: " + title + " - " + body);
    appkit.request_render();
}

public fn clear_need_user() {
    state.drop("need_user");
    appkit.request_render();
}

public fn clear_logs() {
    state.set("job_logs", []);
    state.set("job_logs_str", "");
    appkit.request_render();
}

public fn logs_text() -> string {
    let cached = string(state.get_or("job_logs_str", ""));
    if cached != "" {
        return cached;
    }
    let xs = state.get_list("job_logs");
    if xs.len() == 0 {
        return "(no activity yet — select an action above)";
    }
    let out = join_lines(xs);
    state.set("job_logs_str", out);
    return out;
}

public fn parse_test_summary(output: string) -> map {
    let fmt_ok = output.contains("checking formatting");
    let check_ok = output.contains("checked ") and output.contains("files cleanly");
    let suites = 0;
    let passed = 0;
    let failed = 0;
    for row in string(output).split("\n") {
        let t = string(row).trim();
        if t.contains("passed:") and t.contains("failed:") {
            suites += 1;
            let p_idx = str_find_from(t, "passed:", 0);
            let f_idx = str_find_from(t, "failed:", 0);
            if p_idx >= 0 and f_idx > p_idx {
                let ps = t.slice(p_idx + 7, f_idx).trim();
                let fs = t.slice(f_idx + 7, t.len()).trim();
                try {
                    passed += int(ps);
                    failed += int(fs);
                } catch (_e) {
                    let _ = _e;
                }
            }
        }
    }
    return {
        "fmt_ok": fmt_ok,
        "check_ok": check_ok,
        "suites": suites,
        "passed": passed,
        "failed": failed,
        "all_ok": output.contains("test suites passed") and failed == 0,
    };
}

public fn run_async(title: string, worker_fn, expand_console: bool = true) -> bool {
    if state.get_or("job_busy", false) == true {
        state.set(
            "toast_msg",
            "Wait for active task to finish: " + string(state.get_or("job_title", ""))
        );
        return false;
    }
    let my_gen = int(state.get_or("job_gen", 0)) + 1;
    state.set("job_gen", my_gen);
    state.set("job_busy", true);
    appkit.set_bg_busy(true);
    state.set("job_title", title);
    state.set("job_status", "running");
    if expand_console {
        state.set("show_console", true);
    }
    append_log(">>> " + title);
    appkit.request_render();

    spawn fn() {
        let ok = false;
        try {
            ok = worker_fn() == true;
        } catch (e) {
            append_log("error: " + string(e));
            ok = false;
        }
        if int(state.get_or("job_gen", 0)) != my_gen {
            // Stopped by the user (a newer generation owns the UI state now).
            append_log("(stopped task has exited)");
            appkit.request_render();
            return;
        }
        state.set("job_busy", false);
        if ok {
            state.set("job_status", "ok");
            append_log("<<< OK: " + title);
            if expand_console {
                state.set("toast_msg", title + " finished");
            }
        } else {
            state.set("job_status", "error");
            state.set("show_console", true);
            append_log("<<< FAILED: " + title);
            state.set("toast_msg", title + " failed (see console)");
        }
        appkit.set_bg_busy(false);
        appkit.request_render();
    };
    return true;
}

fn kill_script(keep_servers: bool) -> string {
    let head = if keep_servers {
        "$KEEP=$true; " } else {
        "$KEEP=$false; "
    };
    return head + r#"$me=(Get-CimInstance Win32_Process -Filter ('ProcessId='+$PID)).ParentProcessId; $all=@(Get-CimInstance Win32_Process); function Kids($p){ $all | Where-Object { $_.ParentProcessId -eq $p } | ForEach-Object { $_; Kids $_.ProcessId } }; $ks=@(Kids $me | Where-Object { $_.ProcessId -ne $PID -and ($_.Name -match '^(cmd|wsl|usbipd|python3?|java|gradle[^.]*|xtool|adb|node|idevice[^.]*)\.exe$' -or ($_.Name -eq 'spid3r.exe' -and $_.CommandLine -match 'studio\.mt')) }); $keep=@(); if($KEEP){ foreach($r in ($ks | Where-Object { $_.CommandLine -match 'studio\.mt\s+(dev|run)' })){ $keep+=$r.ProcessId; $keep+=@(Kids $r.ProcessId | ForEach-Object { $_.ProcessId }) } }; $n=0; foreach($k in $ks){ if($keep -notcontains $k.ProcessId){ Write-Output ('killed '+$k.Name+' '+$k.ProcessId); Stop-Process -Id $k.ProcessId -Force -ErrorAction SilentlyContinue; $n++ } }; Write-Output ('stopped '+$n+' process(es)')"#;
}

/// Stop the running job: kills every child process the GUI spawned (xtool, wsl,
/// usbipd, spid3r CLI, gradle, ...) and frees the UI immediately. The web
/// server / desktop preview are kept unless `include_servers` is true.
public fn stop_active_job(include_servers: bool) {
    append_log(">>> Stopping active task...");
    // Free the UI right away; the blocked worker thread exits when its child dies.
    state.set("job_gen", int(state.get_or("job_gen", 0)) + 1);
    state.set("job_busy", false);
    state.set("job_status", "error");
    state.set("toast_msg", "Task stopped");
    appkit.set_bg_busy(false);
    if include_servers {
        state.set("web_running", false);
        state.set("web_pid", "");
    }
    appkit.request_render();
    spawn fn() {
        if is_windows() {
            let m = run_exec(
                "powershell",
                ["-NoProfile",
                "-NonInteractive",
                "-Command",
                kill_script(not include_servers)],
                null
            );
            append_exec_logs(m);
            // wsl.exe dying does not stop the Linux-side tools.
            let _ = run_exec(
                "wsl",
                ["-e",
                "bash",
                "-c",
                "pkill -TERM -x xtool; pkill -TERM -x swift-build; pkill -TERM -x idevicepair; pkill -TERM -x ideviceinstaller; true"],
                null
            );
        } else {
            let _ = run_exec(
                "bash",
                ["-c",
                "for p in $(pgrep -P $PPID); do [ \"$p\" != \"$$\" ] && { pkill -TERM -P $p; kill -TERM $p; }; done; pkill -TERM -x xtool; true"],
                null
            );
        }
        append_log("<<< Stopped. You can start a new task.");
        appkit.request_render();
    };
}

/// Run `spid3r run studio.mt <cli_args>` with output streamed live into the
/// console (a poller tails a temp log file), instead of appearing only at exit.
public fn run_studio_cli_streamed(cli_args: list) -> map {
    let tdir = "/tmp";
    let tev = env("TEMP");
    if string(tev) != "none" {
        tdir = string(tev.unwrap()).trim();
    }
    let tmp = trim_slash(tdir) + "/appstudio_job_" + string(unix_ms()) + ".log";
    let line = "";
    let res = {
    };
    if is_windows() {
        line = "set SPID3R_PATH=& spid3r run studio.mt";
        for a in cli_args {
            line += " " + cmd_quote_win(string(a));
        }
        line += " > " + cmd_quote_win(tmp.replace("/", "\\")) + " 2>&1";
    }
    state.set("stream_done", false);
    spawn fn() {
        let seen = 0;
        while state.get_or("stream_done", false) != true {
            sleep_ms(700);
            let r = read_file(tmp);
            if r.is_ok() {
                let s = string(r.unwrap());
                if s.len() > seen {
                    append_log(s.slice(seen, s.len()).trim());
                    seen = s.len();
                }
            }
        }
    };
    if is_windows() {
        res = run_exec("cmd", ["/c", line], null);
    } else {
        let a2 = ["-c", "env -u SPID3R_PATH spid3r run studio.mt " + join_args(cli_args) + " > '" + tmp + "' 2>&1"];
        res = run_exec("bash", a2, null);
    }
    sleep_ms(900);
    state.set("stream_done", true);
    let rr = read_file(tmp);
    let out = "";
    if rr.is_ok() {
        out = string(rr.unwrap());
    }
    return {
        "code": int(res["code"]), "stdout": "", "stderr": string(res["stderr"]), "streamed": true, "full": out
    };
}

fn join_args(xs: list) -> string {
    let out = "";
    for a in xs {
        out += " '" + string(a).replace("'", "'\\''") + "'";
    }
    return out;
}
public fn detect_lan_ip() -> string {
    if is_windows() {
        let r = run_exec("ipconfig", [], null);
        if int(r["code"]) == 0 {
            let fallback = "";
            for row in string(r["stdout"]).split("\n") {
                let t = string(row).trim();
                if t.contains("IPv4 Address") or t.contains("IPv4-Adresse") {
                    let c = str_find_from(t, ":", 0);
                    if c >= 0 {
                        let ip = t.slice(c + 1, t.len()).trim();
                        if ip.starts_with("192.168.") and not ip.starts_with("192.168.160.") {
                            return ip;
                        }
                        if ip != "127.0.0.1" and not ip.starts_with("172.") and fallback == "" {
                            fallback = ip;
                        }
                    }
                }
            }
            if fallback != "" {
                return fallback;
            }
        }
        return "127.0.0.1";
    }
    let r2 = run_exec("bash", ["-lc", "hostname -I 2>/dev/null || true"], null);
    let parts = first_line(string(r2["stdout"])).split(" ");
    for p in parts {
        let ip = string(p).trim();
        if ip != "" and ip != "127.0.0.1" {
            return ip;
        }
    }
    return "127.0.0.1";
}

fn pid_set() -> list {
    let pids = [];
    if is_windows() {
        let out = run_exec(
            "tasklist",
            ["/FI",
            "IMAGENAME eq spid3r.exe",
            "/FO",
            "CSV",
            "/NH"],
            null
        );
        for row in string(out["stdout"]).split("\n") {
            let t = string(row).trim();
            if t == "" or not t.contains("spid3r") {
                continue;
            }
            let q1 = str_find_from(t, "\",\"", 0) + 3;
            let q2 = str_find_from(t, "\"", q1);
            if q1 > 2 and q2 > q1 {
                pids.push(t.slice(q1, q2).trim());
            }
        }
        return pids;
    }
    let p_out = run_exec("pgrep", ["-x", "spid3r"], null);
    if int(p_out["code"]) == 0 {
        for row in string(p_out["stdout"]).split("\n") {
            let t = string(row).trim();
            if t != "" {
                pids.push(t);
            }
        }
    }
    return pids;
}

fn list_has(xs: list, v: string) -> bool {
    for x in xs {
        if string(x) == v {
            return true;
        }
    }
    return false;
}

fn kill_pid(pid: string) {
    if pid == "" {
        return;
    }
    if is_windows() {
        run_exec("taskkill", ["/F", "/PID", pid, "/T"], null);
        return;
    }
    run_exec("kill", ["-TERM", pid], null);
}

public fn start_web_server(appdir: string, host: string, port: string) -> bool {
    if state.get_or("web_running", false) == true {
        state.set("toast_msg", "Web server is already running");
        return false;
    }
    let h = if host.trim() == "" {
        "0.0.0.0"
    } else {
        host.trim()
    };
    let p = if port.trim() == "" {
        "8080"
    } else {
        port.trim()
    };
    let before = pid_set();
    state.set("web_running", true);
    state.set("web_ready", false);
    state.set("web_host", h);
    state.set("web_port", p);
    state.set("web_appdir", appdir);
    state.set("web_pid", "");
    append_log(
        ">>> Building & starting Web/PWA server for " + appdir + " (port " + p + ")…"
    );
    appkit.request_render();

    spawn fn() {
        let tries = 0;
        let found_pid = false;
        while tries < 120 and state.get_or("web_running", false) == true {
            sleep_ms(250);
            if not found_pid {
                let now = pid_set();
                for item in now {
                    let s = string(item);
                    if not list_has(before, s) {
                        state.set("web_pid", s);
                        found_pid = true;
                        break;
                    }
                }
            }
            let probe = tcp_connect("127.0.0.1:" + p);
            if probe.is_ok() {
                tcp_close(probe.unwrap());
                state.set("web_ready", true);
                let lan = string(state.get_or("lan_ip", "127.0.0.1"));
                let local_u = "http://127.0.0.1:" + p + "/index.html";
                append_log("<<< Web/PWA Preview ready:");
                append_log("    PC:    " + local_u);
                append_log("    Phone: http://" + lan + ":" + p + "/index.html");
                appkit.request_render();
                open_external_url(local_u);
                return;
            }
            tries += 1;
        }
    };

    spawn fn() {
        let _m = run_studio_cli_streamed(
            ["dev",
            appdir,
            "--target",
            "web",
            "--host",
            h,
            "--port",
            p]
        );
        state.set("web_running", false);
        state.set("web_ready", false);
        state.set("web_pid", "");
        append_log("<<< Web server stopped");
        appkit.request_render();
    };
    return true;
}

public fn stop_web_server() {
    let pid = string(state.get_or("web_pid", ""));
    if pid != "" {
        kill_pid(pid);
    }
    state.set("web_running", false);
    state.set("web_ready", false);
    state.set("web_pid", "");
    append_log(">>> Stopped Web/PWA server");
    appkit.request_render();
}

public fn launch_native_preview(
    appdir: string,
    engine: string = "",
    devtools: bool = false
) {
    let cli_args = ["run", appdir];
    let eng = engine.trim();
    if eng != "" and eng != "default" {
        cli_args.push("--engine");
        cli_args.push(eng);
    }
    if devtools {
        cli_args.push("--devtools");
    }
    append_log(">>> Launching Desktop window for " + appdir);
    appkit.request_render();
    spawn fn() {
        let m = run_studio_cli(cli_args);
        append_exec_logs(m);
        append_log("<<< Desktop preview closed (" + appdir + ")");
        appkit.request_render();
    };
}

public fn launch_native_dev(
    appdir: string,
    engine: string = "",
    devtools: bool = false
) {
    let cli_args = ["dev", appdir];
    let eng = engine.trim();
    if eng != "" and eng != "default" {
        cli_args.push("--engine");
        cli_args.push(eng);
    }
    if devtools {
        cli_args.push("--devtools");
    }
    append_log(">>> Launching Hot-Reload Desktop window for " + appdir);
    appkit.request_render();
    spawn fn() {
        let m = run_studio_cli(cli_args);
        append_exec_logs(m);
        append_log("<<< Hot-Reload preview closed (" + appdir + ")");
        appkit.request_render();
    };
}

public fn run_spid3r_with_path(
    appdir: string,
    sp_args: list
) -> map {
    let clean = trim_slash(appdir);
    let vend = join_dir(clean, "vendor");
    if is_windows() {
        let line = "set SPID3R_PATH=.;frameworks;core;core/cli;" + clean + ";" + vend + ";%SPID3R_PATH%&& spid3r";
        for a in sp_args {
            line += " " + cmd_quote_win(string(a));
        }
        return run_exec("cmd", ["/c", line], null);
    }
    let env_args = ["SPID3R_PATH=.:frameworks:core:core/cli:" + clean + ":" + vend, "spid3r"];
    for a in sp_args {
        env_args.push(string(a));
    }
    return run_exec("env", env_args, null);
}

public fn launch_cli_run(
    appdir: string,
    engine: string = "",
    extra_args: string = ""
) {
    let clean = trim_slash(appdir);
    let info = project_info(clean);
    let entry_path = join_dir(clean, string(info["entry"]));
    if not file_exists(entry_path) {
        state.set("toast_msg", "Entry file not found: " + entry_path);
        return;
    }
    let sp_args = ["run"];
    let eng = engine.trim();
    if eng != "" and eng != "default" {
        sp_args.push("--engine");
        sp_args.push(eng);
    }
    sp_args.push(entry_path);
    for tok in extra_args.trim().split(" ") {
        let s = string(tok).trim();
        if s != "" {
            sp_args.push(s);
        }
    }
    run_async("Run CLI: " + clean, () => {
        let m = run_spid3r_with_path(clean, sp_args);
        append_exec_logs(m);
        return int(m["code"]) == 0;
    });
}

fn abs_path_str(p: string) -> string {
    let clean = trim_slash(p);
    if clean == "" or clean == "." {
        return fw_root_abs();
    }
    if clean.starts_with("/") or (clean.len() >= 2 and clean[1] == ":") {
        return clean;
    }
    return join_dir(fw_root_abs(), clean);
}

fn parent_dir_str(p: string) -> string {
    let clean = trim_slash(p);
    let parts = clean.split("/");
    if parts.len() <= 1 {
        return ".";
    }
    let out = "";
    let i = 0;
    while i < parts.len() - 1 {
        let seg = string(parts[i]);
        if i == 0 and seg == "" {
            out = "/";
        } elif out == "" {
            out = seg;
        } elif out == "/" {
            out = "/" + seg;
        } else {
            out = out + "/" + seg;
        }
        i += 1;
    }
    return out;
}

public fn open_in_vscode(path: string) -> bool {
    let raw = trim_slash(path);
    if raw == "" {
        raw = ".";
    }
    if not (is_dir(raw) or file_exists(raw)) {
        state.set("toast_msg", "Path not found: " + raw);
        return false;
    }
    let target = abs_path_str(raw);
    let win_p = target.replace("/", "\\");
    append_log(">>> Opening in VS Code: " + target);
    state.set("toast_msg", "Opening " + raw + " in VS Code");
    spawn fn() {
        if is_windows() {
            let m = run_exec("cmd", ["/c", "code " + cmd_quote_win(win_p)], null);
            if int(m["code"]) != 0 {
                append_log(
                    "note: 'code' CLI not found on PATH — opening folder in Explorer instead"
                );
                let _ = run_exec("explorer", [win_p], null);
                appkit.request_render();
            }
        } else {
            let m2 = run_exec(
                "bash",
                ["-lc",
                "(code " + sh_quote(target) + ") >/dev/null 2>&1 &"],
                null
            );
            if int(m2["code"]) != 0 {
                append_log("note: 'code' CLI failed to launch VS Code");
                appkit.request_render();
            }
        }
    };
    return true;
}

public fn open_folder(path: string) -> bool {
    let raw = trim_slash(path);
    if raw == "" {
        raw = ".";
    }
    let folder = raw;
    if file_exists(folder) and not is_dir(folder) {
        folder = parent_dir_str(folder);
    }
    if not is_dir(folder) {
        state.set("toast_msg", "Folder not found: " + raw);
        return false;
    }
    let target = abs_path_str(folder);
    let win_p = target.replace("/", "\\");
    append_log(">>> Opened folder: " + target);
    state.set("toast_msg", "Opened folder: " + folder);
    spawn fn() {
        if is_windows() {
            let _ = run_exec("explorer", [win_p], null);
        } else {
            let _ = run_exec(
                "bash",
                ["-lc",
                "(open " + sh_quote(target) + " || xdg-open " + sh_quote(target) + ") >/dev/null 2>&1 &"],
                null
            );
        }
    };
    return true;
}

public fn create_cli_project(name: string, outdir: string) -> bool {
    let clean_name = name.trim();
    let clean_dir = trim_slash(outdir);
    if clean_name == "" or clean_dir == "" {
        return false;
    }
    if not is_dir(clean_dir) {
        let cr = dir_create(clean_dir);
        if cr.is_err() {
            append_log("error creating directory: " + clean_dir);
            return false;
        }
    }
    let tdir = join_dir(clean_dir, "tests");
    if not is_dir(tdir) {
        let tr = dir_create(tdir);
        if tr.is_err() {
            append_log("error creating tests directory: " + tdir);
            return false;
        }
    }
    let slug = sanitize_ident(clean_name).lower();
    let toml_txt = "[package]\nname = \"" + slug + "\"\nversion = \"0.1.0\"\nedition = \"2025\"\n";
    let main_txt = "// " + clean_name + " CLI entry\n\nfn main() -> int {\n    println(\"Hello from " + clean_name + "!\");\n    return 0;\n}\n";
    let test_txt = "// Basic test suite for " + clean_name + "\n\nfn main() -> int {\n    let ok = true;\n    if not ok {\n        println(\"passed: 0  failed: 1\");\n        return 1;\n    }\n    println(\"passed: 1  failed: 0\");\n    return 0;\n}\n";

    let w1 = write_file(join_dir(clean_dir, "spider.toml"), toml_txt);
    let w2 = write_file(join_dir(clean_dir, "main.mt"), main_txt);
    let w3 = write_file(join_dir(tdir, "main_test.mt"), test_txt);
    if w1.is_err() or w2.is_err() or w3.is_err() {
        append_log("error writing CLI template files in " + clean_dir);
        return false;
    }
    append_log(
        "created CLI project at " + clean_dir + " (spider.toml, main.mt, tests/main_test.mt)"
    );
    return true;
}

public fn open_terminal(title: string, ps_cmd: string) {
    if is_windows() {
        let m = run_exec(
            "cmd",
            ["/c",
            "start",
            title,
            "powershell",
            "-NoExit",
            "-Command",
            ps_cmd],
            null
        );
        if int(m["code"]) == 0 {
            append_log(">>> Opened interactive terminal (" + title + ")");
            state.set("toast_msg", "Opened terminal window");
        } else {
            append_exec_logs(m);
        }
        return;
    }
    append_log("Run in terminal: " + ps_cmd);
    state.set("toast_msg", "Command logged to console");
}

fn is_safe_http_ext_url(t: string) -> bool {
    let low = t.lower();
    if not (low.starts_with("https://") or low.starts_with("http://")) {
        return false;
    }
    let bad = [" ", "\t", "\r", "\n", "'", "\"", "`", ";", "&", "|", "<", ">", "$", "(", ")", "{", "}"];
    for ch in bad {
        if t.contains(ch) {
            return false;
        }
    }
    return true;
}

public fn open_external_url(url: string) -> bool {
    let t = url.trim();
    if not is_safe_http_ext_url(t) {
        return false;
    }
    spawn fn() {
        if is_windows() {
            let _ = exec_capture(
                "powershell",
                ["-NoProfile",
                "-Command",
                "Start-Process '" + t + "'"],
                null
            );
        } else {
            let _ = exec_capture(
                "bash",
                ["-lc",
                "(xdg-open " + sh_quote(t) + " || open " + sh_quote(t) + ") >/dev/null 2>&1 &"],
                null
            );
        }
    };
    append_log(">>> Opened browser: " + t);
    return true;
}

public fn read_manifest_map(appdir: string) -> map {
    let r = read_file(join_dir(appdir, "studio.json"));
    if r.is_err() {
        return {
        };
    }
    let txt = string(r.unwrap()).trim();
    let idx = str_find_from(txt, "{", 0);
    if idx > 0 {
        txt = txt.slice(idx, txt.len());
    }
    try {
        let m = json_parse(txt);
        if type_of(m) == "map" {
            return m;
        }
    } catch (_e) {
        return {
        };
    }
    return {
    };
}

fn collect_project_tests(appdir: string) -> list {
    let tdir = join_dir(appdir, "tests");
    if not is_dir(tdir) {
        return [];
    }
    let ld = list_dir(tdir);
    if ld.is_err() {
        return [];
    }
    let found = [];
    for item in ld.unwrap() {
        let n = string(item);
        let p = join_dir(tdir, n);
        if is_file(p) and (n.ends_with(".mt")) {
            found.push(p);
        }
    }
    found.sort();
    return found;
}

fn has_project_signal(dir: string) -> bool {
    return file_exists(dir + "/studio.json") or file_exists(dir + "/spider.toml")
    or file_exists(dir + "/app.mt")
    or file_exists(dir + "/main.mt")
    or file_exists(dir + "/src/main.mt");
}

public fn project_info(appdir: string) -> map {
    let clean = trim_slash(appdir);
    let m = read_manifest_map(clean);
    let name = base_name(clean);
    if m.has("name") and string(m["name"]).trim() != "" {
        name = string(m["name"]);
    }
    let bid = "com.example." + sanitize_ident(name).lower();
    if m.has("bundleID") and string(m["bundleID"]).trim() != "" {
        bid = string(m["bundleID"]);
    }
    let ver = if m.has("version") {
        string(m["version"])
    } else {
        "1.0.0"
    };
    let has_manifest = file_exists(join_dir(clean, "studio.json"));
    let has_spider_toml = file_exists(join_dir(clean, "spider.toml"));
    let has_index_html = file_exists(join_dir(clean, "index.html"));
    let entry = "app.mt";
    if m.has("entry") and string(m["entry"]).trim() != "" {
        entry = string(m["entry"]).trim();
    } elif file_exists(join_dir(clean, "app.mt")) {
        entry = "app.mt";
    } elif file_exists(join_dir(clean, "main.mt")) {
        entry = "main.mt";
    } elif file_exists(join_dir(clean, "src/main.mt")) {
        entry = "src/main.mt";
    }

    let is_matrix_entry = entry.ends_with(".mt");
    let has_app_entry = file_exists(join_dir(clean, "app.mt"));
    let has_cli_entry = file_exists(join_dir(clean, "main.mt")) or file_exists(
        join_dir(clean, "src/main.mt")
    );
    let kind = "ui_app";
    let kind_label = "UI App";
    if has_manifest and has_index_html and not is_matrix_entry {
        kind = "hybrid_web";
        kind_label = "Hybrid Web";
    } elif not has_manifest and not has_app_entry and (has_spider_toml or has_cli_entry) {
        kind = "cli";
        kind_label = "CLI / Service";
    }

    let test_files = collect_project_tests(clean);
    let swift_name = sanitize_ident(name);
    return {
        "path": clean,
        "valid": file_exists(join_dir(clean, entry)),
        "has_manifest": has_manifest,
        "has_spider_toml": has_spider_toml,
        "kind": kind,
        "kind_label": kind_label,
        "name": name,
        "swift_name": swift_name,
        "bundle_id": bid,
        "version": ver,
        "entry": entry,
        "test_files": test_files,
        "test_count": test_files.len(),
        "has_tests": test_files.len() > 0,
        "has_pages": is_dir(join_dir(clean, "pages")),
        "has_assets": is_dir(join_dir(clean, "assets")),
        "has_vendor": is_dir(join_dir(clean, "vendor/studio")),
        "built_web": file_exists(join_dir(clean, "build/web/index.html")),
        "built_desktop": is_dir(join_dir(clean, "build/desktop")),
        "built_android": is_dir(join_dir(clean, "build/android/AndroidApp")),
        "built_ios": is_dir(join_dir(clean, "build/ios/" + swift_name)),
        "built_ipa": file_exists(
            join_dir(clean, "build/ios/" + swift_name + "/xtool/" + swift_name + ".ipa")
        ),
    };
}

fn should_skip_dir(name: string) -> bool {
    return name == ".git" or name == "downloads" or name == "docs" or name == "examples"
    or name == "packages" or name == "toolchains"
    or name == "frameworks" or name == "core" or name == "build" or name == "dist"
    or name == "vendor" or name.starts_with("_test_") or name.starts_with(".");
}

public fn discover_projects() -> list {
    let found = [];
    let seen = {
    };
    if file_exists("examples/demo/studio.json") {
        found.push("examples/demo");
        seen["examples/demo"] = true;
    }
    let root_ld = list_dir(".");
    if root_ld.is_ok() {
        for item in root_ld.unwrap() {
            let n = string(item);
            if should_skip_dir(n) {
                continue;
            }
            if is_dir(n) and not seen.has(n) and file_exists(n + "/studio.json") {
                found.push(n);
                seen[n] = true;
            }
        }
    }
    // Showcase projects live one level down in examples/ (demo, LiveTV, ...).
    // examples/ itself is skipped above so the SDK root scan stays cheap, so
    // enumerate its children explicitly here.
    let ex_ld = list_dir("examples");
    if ex_ld.is_ok() {
        for item in ex_ld.unwrap() {
            let n = "examples/" + string(item);
            if not is_dir(n) or seen.has(n) {
                continue;
            }
            if file_exists(n + "/studio.json") {
                found.push(n);
                seen[n] = true;
            }
        }
    }
    for custom in storage.get_list("custom_projects") {
        let cp = trim_slash(string(custom));
        if cp != "" and not seen.has(cp) and is_dir(cp) {
            found.push(cp);
            seen[cp] = true;
        }
    }
    return found;
}
