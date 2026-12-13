// gui/controllers/StudioController.mt
// MVC Controller layer for Spid3r Studio Control Panel: coordinates project switching/creation,
// external editor handoff (VS Code / OS folder), running, project tests, diagnostics,
// auto-recovery, 6-OS builds, and log export.

import "studio/State" as state;
import "studio/Storage" as storage;
import "gui/Jobs" as jobs;
import "gui/models/StudioModel" as model;
import "core/Diagnostics" as diag;
import "core/Recovery" as recovery;
import "Fs" as fs;

public fn switch_project(path: string) {
    let clean = jobs.trim_slash(path);
    if clean == "" {
        return;
    }
    state.set("active_project", clean);
    state.set("custom_project_input", clean);
    storage.set("last_project", clean);
    state.set("proj_info", jobs.project_info(clean));
    state.set("vendor_status", model.check_vendor_update_status(clean));
    state.drop("last_proj_test_summary");
    state.set("toast_msg", "Active project: " + clean);
    model.push_notification("info", "Switched Active Project", clean);
}

public fn register_custom_project(path: string) {
    let clean = jobs.trim_slash(path);
    if clean == "" {
        return;
    }
    let custom = storage.get_list("custom_projects");
    let seen = false;
    for item in custom {
        if jobs.trim_slash(string(item)) == clean {
            seen = true;
        }
    }
    if not seen {
        custom.push(clean);
        storage.set("custom_projects", custom);
    }
    state.set("projects", jobs.discover_projects());
    switch_project(clean);
}

/// Open an app from any folder on disk (registered as a recent project).
public fn open_project_path(path: string) {
    let clean = jobs.trim_slash(path.trim());
    if clean == "" {
        state.set("toast_msg", "Enter a project folder path first");
        return;
    }
    if not is_dir(clean) {
        state.set("toast_msg", "Folder not found: " + clean);
        model.push_notification("error", "Open Project Failed", "Folder not found: " + clean);
        return;
    }
    if not file_exists(jobs.join_dir(clean, "studio.json")) {
        state.set("toast_msg", "Not an AppStudio app (no studio.json): " + clean);
        model.push_notification(
            "error",
            "Open Project Failed",
            "Missing studio.json in " + clean + " — create one with `studio new`."
        );
        return;
    }
    state.set("show_open_project", false);
    register_custom_project(clean);
}

public fn create_workspace_project(
    name: string,
    custom_outdir: string,
    template_kind: string = "ui_app"
) {
    let clean_name = name.trim();
    if clean_name == "" {
        state.set("toast_msg", "Enter a Project Name first");
        return;
    }
    let outdir = custom_outdir.trim();
    if outdir == "" {
        // Apps live anywhere; default to a per-user apps hub outside the SDK.
        let hub = "";
        if fs.is_windows() {
            let up = env("USERPROFILE");
            if string(up) != "none" {
                hub = string(up.unwrap()) + "/AppStudioApps";
            }
        } else {
            let h = env("HOME");
            if string(h) != "none" {
                hub = string(h.unwrap()) + "/AppStudioApps";
            }
        }
        outdir = if hub != "" {
            hub + "/" + clean_name
        } else {
            clean_name
        };
    }
    let kind_lbl = if template_kind == "cli" {
        "CLI Project"
    } else {
        "UI App"
    };
    jobs.run_async("Create " + kind_lbl + ": " + clean_name, () => {
        model.init_architecture_dirs();
        let ok = false;
        if template_kind == "cli" {
            ok = jobs.create_cli_project(clean_name, outdir);
        } else {
            let m = jobs.run_studio_cli(["new", clean_name, outdir]);
            jobs.append_exec_logs(m);
            ok = int(m["code"]) == 0;
        }
        if ok {
            register_custom_project(outdir);
            state.set("new_app_name", "");
            state.set("new_app_dir", "");
            state.set("show_new_project", false);
            model.push_notification(
                "success",
                "Created " + kind_lbl + " " + clean_name,
                "Path: " + outdir
            );
            return true;
        }
        model.push_notification(
            "error",
            "Project Creation Failed",
            "Could not scaffold " + clean_name
        );
        return false;
    });
}

public fn open_in_vscode(path: string = "") -> bool {
    let tgt = if path.trim() != "" {
        path.trim()
    } else {
        string(state.get_or("active_project", "examples/demo"))
    };
    return jobs.open_in_vscode(tgt);
}

public fn open_folder(path: string = "") -> bool {
    let tgt = if path.trim() != "" {
        path.trim()
    } else {
        string(state.get_or("active_project", "examples/demo"))
    };
    return jobs.open_folder(tgt);
}

/// Open the per-user managed toolchains folder (xtool, wasm runtime, installers).
public fn open_toolchains() -> bool {
    return jobs.open_folder(fs.toolchains_dir());
}

public fn run_active_project(appdir: string = "") {
    let tgt = if appdir.trim() != "" {
        appdir.trim()
    } else {
        string(state.get_or("active_project", "examples/demo"))
    };
    let info = jobs.project_info(tgt);
    let eng = string(state.get_or("runner_engine", ""));
    let devt = state.get_or("runner_devtools", false) == true;
    if string(info["kind"]) == "cli" {
        let extra = string(state.get_or("cli_run_args", ""));
        jobs.launch_cli_run(tgt, eng, extra);
        return;
    }
    jobs.launch_native_preview(tgt, eng, devt);
}

public fn compile_and_diagnose_project(appdir: string = "") {
    let tgt = if appdir.trim() != "" {
        appdir.trim()
    } else {
        string(state.get_or("active_project", "examples/demo"))
    };
    jobs.run_async("Check Project: " + tgt, () => {
        let files = model.project_source_files(tgt);
        let combined_out = "";
        let all_ok = true;
        let checked_n = 0;
        for f in files {
            let sf = string(f);
            if not (sf.ends_with(".mt")) {
                continue;
            }
            checked_n += 1;
            let gate_args = ["check", "--deny-warnings", "--allow", "builtin-shadow"];
            gate_args.push(sf);
            let m = jobs.run_spid3r_with_path(tgt, gate_args);
            jobs.append_exec_logs(m);
            let out = string(m["stdout"]) + "\n" + string(m["stderr"]);
            combined_out += out + "\n";
            if int(m["code"]) != 0 {
                all_ok = false;
            }
        }
        if is_dir(tgt + "/views") or is_dir(tgt + "/models") {
            let am = jobs.run_studio_cli(["check", tgt, "--arch"]);
            jobs.append_exec_logs(am);
            combined_out += string(am["stdout"]) + "\n" + string(am["stderr"]) + "\n";
            if int(am["code"]) != 0 {
                all_ok = false;
            }
        }
        let report = diag.analyze_output(combined_out, tgt);
        state.set("last_diagnostics", report);
        let errs = int(report["error_count"]);
        let warns = int(report["warning_count"]);
        if all_ok and errs == 0 {
            model.push_notification(
                "success",
                "Static Check Passed",
                tgt + " (" + string(checked_n) + " file(s)) verified with 0 errors and " + string(warns) + " warnings."
            );
            return true;
        }
        model.push_notification(
            "error",
            "Diagnostics Detected Issues",
            string(errs) + " error(s), " + string(warns) + " warning(s) in " + tgt
        );
        return false;
    });
}

public fn format_project(appdir: string = "") {
    let tgt = if appdir.trim() != "" {
        appdir.trim()
    } else {
        string(state.get_or("active_project", "examples/demo"))
    };
    jobs.run_async("Format Project: " + tgt, () => {
        let files = model.project_source_files(tgt);
        let srcs = [];
        for f in files {
            let sf = string(f);
            if sf.ends_with(".mt") {
                srcs.push(sf);
            }
        }
        if srcs.len() == 0 {
            jobs.append_log("no .mt files found in " + tgt);
            return true;
        }
        let ok = recovery.format_two_pass(srcs);
        if ok {
            jobs.append_log("formatted " + string(srcs.len()) + " file(s) cleanly");
            model.push_notification(
                "success",
                "Formatted Project",
                tgt + " (" + string(srcs.len()) + " file(s))"
            );
        } else {
            jobs.append_log("format did not converge — check syntax in " + tgt);
            model.push_notification("warning", "Format Needs Syntax Fix", tgt);
        }
        return ok;
    });
}

public fn run_project_tests(appdir: string = "") {
    let tgt = if appdir.trim() != "" {
        appdir.trim()
    } else {
        string(state.get_or("active_project", "examples/demo"))
    };
    let info = jobs.project_info(tgt);
    let tfiles = info["test_files"];
    let eng = string(state.get_or("runner_engine", "")).trim();
    jobs.run_async("Project Tests: " + tgt, () => {
        if type_of(tfiles) != "list" or tfiles.len() == 0 {
            jobs.append_log("no tests/*.mt found in " + tgt + " — running strict static check");
            let files = model.project_source_files(tgt);
            let combined_out = "";
            let all_ok = true;
            for f in files {
                let sf = string(f);
                if not (sf.ends_with(".mt")) {
                    continue;
                }
                let gate_args = ["check", "--deny-warnings", "--allow", "builtin-shadow"];
                gate_args.push(sf);
                let m = jobs.run_spid3r_with_path(tgt, gate_args);
                jobs.append_exec_logs(m);
                combined_out += string(m["stdout"]) + "\n" + string(m["stderr"]) + "\n";
                if int(m["code"]) != 0 {
                    all_ok = false;
                }
            }
            let report = diag.analyze_output(combined_out, tgt);
            state.set("last_diagnostics", report);
            let fail_n = if all_ok and int(report["error_count"]) == 0 {
                0
            } else {
                1
            };
            state.set("last_proj_test_summary", {
                "project": tgt,
                "files": 0,
                "passed": 0,
                "failed": fail_n,
                "ok": fail_n == 0,
                "note": "No tests/ directory yet — ran static check",
            });
            return fail_n == 0;
        }
        let passed = 0;
        let failed = 0;
        for tf in tfiles {
            let stf = string(tf);
            jobs.append_log("running test: " + stf);
            let r_args = ["run"];
            if eng != "" and eng != "default" {
                r_args.push("--engine");
                r_args.push(eng);
            }
            r_args.push(stf);
            let m = jobs.run_spid3r_with_path(tgt, r_args);
            jobs.append_exec_logs(m);
            if int(m["code"]) == 0 {
                passed += 1;
            } else {
                failed += 1;
            }
        }
        let total = passed + failed;
        let all_ok = failed == 0;
        state.set("last_proj_test_summary", {
            "project": tgt,
            "files": total,
            "passed": passed,
            "failed": failed,
            "ok": all_ok,
            "note": string(passed) + " / " + string(total) + " test file(s) passed",
        });
        if all_ok {
            model.push_notification(
                "success",
                "Project Tests Passed",
                tgt + ": " + string(passed) + "/" + string(total) + " file(s) passed"
            );
        } else {
            model.push_notification(
                "error",
                "Project Tests Failed",
                tgt + ": " + string(failed) + " of " + string(total) + " test file(s) failed"
            );
        }
        return all_ok;
    });
}

public fn trigger_auto_recovery(appdir: string = "") {
    let tgt = if appdir.trim() != "" {
        appdir.trim()
    } else {
        string(state.get_or("active_project", "examples/demo"))
    };
    jobs.run_async("Auto-Recover Project: " + tgt, () => {
        if state.get_or("web_running", false) == true {
            jobs.stop_web_server();
        }
        let res = recovery.recover_project(tgt, ".");
        for act in res["actions"] {
            jobs.append_log("[recovery] " + string(act));
        }
        state.set("last_recovery", res);
        state.set("proj_info", jobs.project_info(tgt));
        state.set("vendor_status", model.check_vendor_update_status(tgt));
        let ok = res["ok"] == true;
        if ok {
            model.push_notification(
                "success",
                "Auto-Recovery Completed",
                "Repaired & formatted " + string(res["files_fixed"]) + " file(s) in " + tgt
            );
        } else {
            model.push_notification(
                "warning",
                "Partial Recovery",
                "Some syntax errors remain in " + tgt + " — see Diagnostics"
            );
        }
        return ok;
    });
}

public fn export_diagnostic_logs() {
    let active = string(state.get_or("active_project", "examples/demo"));
    let logs = jobs.logs_text();
    let d = state.get_or("last_diagnostics", {
        "status": "clean", "error_count": 0, "warning_count": 0, "items": []
    });
    if type_of(d) != "map" {
        d = {
            "status": "clean", "error_count": 0, "warning_count": 0, "items": []
        };
    }
    let res = recovery.export_logs_and_report(".", active, logs, d);
    if res["ok"] == true {
        state.set("last_exported_log", string(res["log_path"]));
        state.set("last_exported_report", string(res["report_path"]));
        state.set("toast_msg", "Exported logs to " + string(res["log_path"]));
        model.push_notification(
            "success",
            "Exported Logs & QA Report",
            string(res["log_path"]) + " & " + string(res["report_path"])
        );
    } else {
        state.set("toast_msg", "Failed to export logs to docs/logs/");
    }
}

public fn build_platform_target(
    appdir: string,
    target: string,
    label: string,
    release: bool = false
) {
    let mode_lbl = if release {
        "Release"
    } else {
        "Debug"
    };
    jobs.run_async("Build " + label + " (" + mode_lbl + "): " + appdir, () => {
        let cli_args = ["build", appdir, "--target", target];
        if release {
            cli_args.push("--release");
        }
        let m = jobs.run_studio_cli(cli_args);
        jobs.append_exec_logs(m);
        state.set("proj_info", jobs.project_info(appdir));
        let ok = int(m["code"]) == 0;
        if ok {
            model.push_notification(
                "success",
                "Built " + label + " (" + mode_lbl + ")",
                appdir + "/build/" + target
            );
        } else {
            let rep = diag.analyze_output(
                string(m["stdout"]) + "\n" + string(m["stderr"]),
                appdir
            );
            state.set("last_diagnostics", rep);
            model.push_notification(
                "error",
                "Build Failed: " + label,
                "Inspect Diagnostics or run Auto-Recover"
            );
        }
        return ok;
    });
}

public fn cache_wasm_runtime_to_downloads() {
    let active = string(state.get_or("active_project", "examples/demo"));
    jobs.run_async("Extract & Cache Spid3r WASM Runtime", () => {
        let m = jobs.run_studio_cli(["build", active, "--target", "web"]);
        jobs.append_exec_logs(m);
        state.set("proj_info", jobs.project_info(active));
        let ok = int(m["code"]) == 0;
        if ok {
            model.push_notification(
                "success",
                "Cached WASM Runtime",
                "SDK home toolchains/wasm-runtime/ populated with spid3r.wasm & spid3r.js"
            );
        }
        return ok;
    });
}
