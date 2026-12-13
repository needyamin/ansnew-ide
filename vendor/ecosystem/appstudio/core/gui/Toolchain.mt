// gui/Toolchain.mt
// Cross-platform dependency probing, readiness calculation, recommendations, and 1-click installs.

import "studio/State" as state;
import "studio/Bridge" as br;
import "gui/Jobs" as jobs;
import "Fs" as fs;

fn make_check(
    id: string,
    name: string,
    cat: string,
    status: string,
    detail: string,
    req_for: string,
    rec: string,
    act_kind: string,
    act_label: string,
    act_arg: string,
    cmd_hint: string
) -> map {
    return {
        "id": id,
        "name": name,
        "category": cat,
        "status": status,
        "detail": detail,
        "required_for": req_for,
        "recommendation": rec,
        "action_kind": act_kind,
        "action_label": act_label,
        "action_arg": act_arg,
        "cmd_hint": cmd_hint,
    };
}

/// Pure function computing readiness across all 4 targets from probe records.
public fn evaluate_readiness(checks: list) -> map {
    let by_id = {
    };
    for c in checks {
        if type_of(c) == "map" and c.has("id") {
            by_id[string(c["id"])] = string(c["status"]) == "ok";
        }
    }
    let has_spid3r = by_id.has("spid3r") and by_id["spid3r"] == true;
    let is_win = by_id.has("wsl2");
    let ios_keys = if is_win {
        ["spid3r", "wsl2", "xtool", "swift_wsl", "darwin_sdk", "usbmuxd", "ideviceinstaller", "usbipd", "apple_auth"]
    } else {
        ["spid3r", "xtool", "swift_wsl", "darwin_sdk", "apple_auth"]
    };
    let ios_missing = 0;
    for k in ios_keys {
        if not (by_id.has(k) and by_id[k] == true) {
            ios_missing += 1;
        }
    }

    // Gradle is intentionally absent here: every generated Android project ships a
    // pinned `gradlew` wrapper, so a system-wide install is never required.
    let and_keys = ["java", "adb", "android_home"];
    let and_missing = 0;
    for k in and_keys {
        if not (by_id.has(k) and by_id[k] == true) {
            and_missing += 1;
        }
    }

    let total_ok = 0;
    let total_issues = 0;
    for c in checks {
        if type_of(c) == "map" and c.has("status") {
            if string(c["status"]) == "ok" {
                total_ok += 1;
            } else {
                total_issues += 1;
            }
        }
    }

    return {
        "desktop_ok": has_spid3r,
        "web_ok": has_spid3r,
        "ios_ok": ios_missing == 0,
        "ios_missing": ios_missing,
        "android_ok": and_missing == 0,
        "android_missing": and_missing,
        "total_ok": total_ok,
        "total_issues": total_issues,
    };
}

/// Filter non-ok probes into ordered actionable recommendations.
public fn build_recommendations(checks: list) -> list {
    let recs = [];
    for c in checks {
        if type_of(c) == "map" and c.has("status") and string(c["status"]) != "ok" {
            // An item with no action and no guidance is not actionable — surfacing it
            // would only add noise (e.g. optional tools reported as informational).
            let kind = if c.has("action_kind") {
                string(c["action_kind"]) } else {
                ""
            };
            let hint = if c.has("recommendation") {
                string(c["recommendation"]).trim() } else {
                ""
            };
            if kind != "none" or hint != "" {
                recs.push(c);
            }
        }
    }
    return recs;
}

fn find_kv(output: string, key: string) -> string {
    let prefix = key + "=";
    for row in string(output).split("\n") {
        let t = string(row).replace("\r", "").trim();
        if t.starts_with(prefix) {
            return t.slice(prefix.len(), t.len()).trim();
        }
    }
    return "";
}

/// Managed xtool AppImage path: SDK home first, legacy repo downloads/ as fallback.
fn cached_xtool_appimage() -> string {
    let p = fs.join_dir(fs.toolchains_dir(), "xtool/1.24.0/xtool.AppImage");
    if file_exists(p) {
        return p;
    }
    return jobs.join_dir(jobs.fw_root_abs(), "downloads/xtool/1.24.0/xtool.AppImage");
}

/// Shell expression that runs the managed xtool binary (inside WSL on Windows).
/// Spaces are escaped with a backslash so the expression survives every quoting
/// layer (cmd -> powershell -> bash) without nested quotes.
/// Prefers the already-extracted AppRun (fast) over the AppImage (which pays the
/// FUSE/extract cost on every call). Empty string means "xtool is not installed".
fn xtool_bin_expr() -> string {
    let dir = fs.join_dir(fs.toolchains_dir(), "xtool/1.24.0");
    let apprun = fs.join_dir(dir, "squashfs-root/AppRun");
    let bin = "";
    let prefix = "";
    if file_exists(apprun) {
        bin = apprun;
    } else {
        let img = cached_xtool_appimage();
        if not file_exists(img) {
            return "";
        }
        bin = img;
        // `env` rather than a bare `VAR=value` prefix: the call sites wrap this
        // in `timeout N ...`, and `timeout VAR=value prog` tries to exec a
        // program literally named "VAR=value" ("failed to run command"). With
        // `env` the assignment lands on the command that timeout actually runs.
        prefix = "env APPIMAGE_EXTRACT_AND_RUN=1 ";
    }
    let p = if fs.is_windows() {
        jobs.win_to_wsl(bin)
    } else {
        bin
    };
    return prefix + p.replace(" ", "\\ ");
}

fn find_labeled(output: string, prefix: string) -> string {
    for row in string(output).split("\n") {
        let t = string(row).replace("\r", "").trim();
        if t.starts_with(prefix) {
            return t.slice(prefix.len(), t.len()).trim();
        }
    }
    return "";
}

/// `xtool auth status` is a local keyring/file read — no network — so it is the
/// authoritative answer to "is my Apple ID session still there?". An expired
/// token still prints "Logged in.", so the expiry string is surfaced too: that
/// is the usual reason a build stalls waiting for credentials.
public fn xtool_auth_status_sync() -> map {
    let bin = xtool_bin_expr();
    if bin == "" {
        return {
            "ok": false,
            "state": "missing",
            "user": "",
            "team": "",
            "expiry": "",
            "raw": "xtool AppImage not installed"
        };
    }
    let m = jobs.run_wsl_bash("timeout 25 " + bin + " auth status 2>&1 || true");
    let raw = (string(m["stdout"]) + "\n" + string(m["stderr"])).trim();
    let low = raw.lower();
    let signed_in = low.contains("logged in") and not low.contains("logged out");
    let st = "unknown";
    if signed_in {
        st = "signed-in";
    } elif low.contains("logged out") {
        st = "signed-out";
    }
    return {
        "ok": signed_in,
        "state": st,
        "user": find_labeled(raw, "- Apple ID:"),
        "team": find_labeled(raw, "- Team ID:"),
        "expiry": find_labeled(raw, "- Token expiry:"),
        "raw": raw
    };
}

fn xtool_auth_detail(auth: map) -> string {
    if string(auth["state"]) == "missing" {
        return "xtool AppImage not installed yet";
    }
    if auth["ok"] == true {
        let u = string(auth["user"]);
        let t = string(auth["team"]);
        let e = string(auth["expiry"]);
        let d = if u != "" {
            "Signed in as " + u
        } else {
            "Signed in"
        };
        if t != "" {
            d += " · team " + t;
        }
        if e != "" {
            d += " · token expires " + e;
        }
        return d;
    }
    if string(auth["state"]) == "signed-out" {
        return "Logged out — xtool will ask for Apple ID + 2FA and stall non-interactive builds";
    }
    let raw = string(auth["raw"]).trim();
    if raw != "" {
        return "Could not read the xtool session — " + jobs.first_line(raw);
    }
    return "Could not read the xtool session (probe returned no output)";
}

fn detect_xcode_xip() -> string {
    let tc_inst = fs.join_dir(fs.toolchains_dir(), "installers");
    let inst_ld = list_dir(tc_inst);
    if inst_ld.is_ok() {
        for item in inst_ld.unwrap() {
            let n = string(item);
            if n.starts_with("Xcode") and n.ends_with(".xip") {
                return fs.join_dir(tc_inst, n);
            }
        }
    }
    let legacy_inst = jobs.join_dir(jobs.fw_root_abs(), "downloads/installers");
    let dl_root = list_dir(legacy_inst);
    if dl_root.is_ok() {
        for item in dl_root.unwrap() {
            let n = string(item);
            if n.starts_with("Xcode") and n.ends_with(".xip") {
                return fs.join_dir(legacy_inst, n);
            }
        }
    }
    let root_ld = list_dir(".");
    if root_ld.is_ok() {
        for item in root_ld.unwrap() {
            let n = string(item);
            if n.starts_with("Xcode") and n.ends_with(".xip") {
                return jobs.join_dir(jobs.fw_root_abs(), n);
            }
        }
    }
    let dl = env("USERPROFILE");
    if string(dl) != "none" {
        let ddir = jobs.join_dir(string(dl.unwrap()), "Downloads");
        let d_ld = list_dir(ddir);
        if d_ld.is_ok() {
            for item in d_ld.unwrap() {
                let n = string(item);
                if n.starts_with("Xcode") and n.ends_with(".xip") {
                    return jobs.join_dir(ddir, n);
                }
            }
        }
    }
    return "";
}

public fn scan_environment() -> list {
    let checks = [];
    let win = jobs.is_windows();
    let where_out = "";
    if win {
        let wr0 = jobs.run_exec(
            "cmd",
            ["/c",
            "where winget java gradle adb usbipd 2>nul"],
            null
        );
        where_out = string(wr0["stdout"]).lower();
    }

    // 1. Spid3r
    let sp_r = jobs.run_exec("spid3r", ["version"], null);
    let sp_ver = "";
    if int(sp_r["code"]) == 0 {
        for row in string(sp_r["stdout"]).split("\n") {
            let t = string(row).trim();
            if t.starts_with("Version") {
                sp_ver = t;
                break;
            }
        }
        if sp_ver == "" {
            sp_ver = jobs.first_line(string(sp_r["stdout"]));
        }
    }
    if sp_ver != "" {
        checks.push(
            make_check(
                "spid3r",
                "Spid3r CLI & Runtime",
                "Core",
                "ok",
                sp_ver,
                "All targets",
                "Core runtime ready.",
                "none",
                "",
                "",
                ""
            )
        );
    } else {
        checks.push(
            make_check(
                "spid3r",
                "Spid3r CLI & Runtime",
                "Core",
                "missing",
                "Not on PATH",
                "All targets",
                "Install Spid3r v1.5.0+ and add it to PATH.",
                "open_url",
                "Download Spid3r",
                "https://github.com/needyamin/spid3r",
                "spid3r version"
            )
        );
    }

    // 2. Winget (Windows helper)
    if win {
        let wg_ok = false;
        let wg_ver = "";
        if where_out.contains("winget") {
            let wg = jobs.run_exec("winget", ["--version"], null);
            if int(wg["code"]) == 0 {
                wg_ok = true;
                wg_ver = jobs.first_line(string(wg["stdout"]));
            }
        }
        if wg_ok {
            checks.push(
                make_check(
                    "winget",
                    "Windows winget",
                    "Core",
                    "ok",
                    wg_ver,
                    "1-click Windows installs",
                    "Package manager ready.",
                    "none",
                    "",
                    "",
                    ""
                )
            );
        } else {
            checks.push(
                make_check(
                    "winget",
                    "Windows winget",
                    "Core",
                    "missing",
                    "Not installed",
                    "1-click Windows installs",
                    "Install App Installer from Microsoft Store to enable 1-click tool downloads.",
                    "open_url",
                    "Get App Installer",
                    "https://apps.microsoft.com/detail/9NBLGGH4NNS1",
                    "winget --version"
                )
            );
        }
    }

    // 3. iOS Toolchain (WSL2 on Windows or native POSIX)
    let wsl_ok = true;
    if win {
        let wr = jobs.run_exec("wsl", ["-e", "true"], null);
        wsl_ok = int(wr["code"]) == 0;
        if wsl_ok {
            checks.push(
                make_check(
                    "wsl2",
                    "WSL2 Ubuntu",
                    "iOS",
                    "ok",
                    "Available",
                    "iOS native .ipa",
                    "WSL2 bridge active.",
                    "none",
                    "",
                    "",
                    ""
                )
            );
        } else {
            // `wsl -e true` also fails when WSL is installed but has no distro yet.
            // Distinguish the two so we never tell an existing install to reinstall.
            let ws = jobs.run_exec("wsl", ["--status"], null);
            let wsl_present = int(ws["code"]) == 0;
            if wsl_present {
                checks.push(
                    make_check(
                        "wsl2",
                        "WSL2 Ubuntu",
                        "iOS",
                        "missing",
                        "WSL present — no Ubuntu distro",
                        "iOS native .ipa",
                        "WSL is installed but no Linux distro is registered. Install Ubuntu once.",
                        "terminal",
                        "Install Ubuntu",
                        "wsl --install -d Ubuntu",
                        "wsl --install -d Ubuntu"
                    )
                );
            } else {
                checks.push(
                    make_check(
                        "wsl2",
                        "WSL2 Ubuntu",
                        "iOS",
                        "missing",
                        "Not installed",
                        "iOS native .ipa",
                        "Install WSL2 Ubuntu so xtool & Swift can compile iOS apps on Windows.",
                        "terminal",
                        "Install WSL2",
                        "wsl --install -d Ubuntu",
                        "wsl --install -d Ubuntu"
                    )
                );
            }
        }
    }

    let xip_found = detect_xcode_xip();
    if xip_found != "" {
        state.set("ios_xip_path", xip_found);
    }

    let xtool_dl = cached_xtool_appimage();
    let has_cached_xtool = file_exists(xtool_dl);
    let wsl_probe = "";
    if wsl_ok {
        let pscript = "echo \"SWIFT=$(swift --version 2>/dev/null | head -n 1 || true)\"; "
        + "echo \"SDKS=$(swift sdk list 2>/dev/null | tr '\n' ' ' || true)\"; "
        + "echo \"USBMUXD=$(command -v usbmuxd || true)\"; "
        + "echo \"MUXSOCK=$(test -S /var/run/usbmuxd && echo running || echo stopped)\"; "
        + "echo \"IDEVINST=$(command -v ideviceinstaller || true)\"; "
        + "echo \"IDEVICE=$(if [ -S /var/run/usbmuxd ]; then timeout 2 idevice_id -l 2>/dev/null | head -n 1 || true; fi)\"; "
        + "echo \"AUTH=$(find $HOME/.config/xtool $HOME/.local/share/xtool -maxdepth 3 -type f 2>/dev/null | head -n 1 || true)\"; "
        + "echo \"XTOOLBIN=$(command -v xtool || true)\"";
        let wp = jobs.run_wsl_bash(pscript);
        wsl_probe = string(wp["stdout"]);
    }

    let xtool_bin = find_kv(wsl_probe, "XTOOLBIN");
    if has_cached_xtool or xtool_bin != "" {
        let xdet = xtool_bin;
        if has_cached_xtool {
            xdet = "xtool 1.24.0 (managed toolchains)";
        }
        checks.push(
            make_check(
                "xtool",
                "xtool 1.24.0",
                "iOS",
                "ok",
                xdet,
                "iOS builds & signing",
                "xtool ready.",
                "none",
                "",
                "",
                ""
            )
        );
    } else {
        checks.push(
            make_check(
                "xtool",
                "xtool 1.24.0",
                "iOS",
                "missing",
                "Not cached in the SDK home toolchains/xtool/",
                "iOS builds & signing",
                "Install xtool 1.24.0 AppImage into the SDK home toolchains/xtool/.",
                "install",
                "Install xtool 1.24.0",
                "install_xtool",
                "spid3r run studio.mt ios install-tools"
            )
        );
    }

    let sw_wsl = find_kv(wsl_probe, "SWIFT");
    if sw_wsl != "" {
        checks.push(
            make_check(
                "swift_wsl",
                "Swift Compiler (WSL)",
                "iOS",
                "ok",
                sw_wsl,
                "iOS SwiftPM compilation",
                "Swift toolchain ready.",
                "none",
                "",
                "",
                ""
            )
        );
    } else {
        checks.push(
            make_check(
                "swift_wsl",
                "Swift Compiler (WSL)",
                "iOS",
                "missing",
                "Not installed",
                "iOS SwiftPM compilation",
                "Install Swift via swiftly inside WSL2 (needed to compile StudioDemo/SwiftPM).",
                "install",
                "Install Swift (WSL)",
                "install_swift_wsl",
                "curl swiftly && swiftly init"
            )
        );
    }

    let sdks = find_kv(wsl_probe, "SDKS");
    if sdks != "" and not sdks.contains("No Swift SDKs") {
        checks.push(
            make_check(
                "darwin_sdk",
                "Darwin iOS Swift SDK",
                "iOS",
                "ok",
                sdks,
                "iOS arm64 compilation",
                "iOS SDK registered in SwiftPM.",
                "none",
                "",
                "",
                ""
            )
        );
    } elif xip_found != "" {
        checks.push(
            make_check(
                "darwin_sdk",
                "Darwin iOS Swift SDK",
                "iOS",
                "action",
                "Found " + jobs.base_name(xip_found),
                "iOS arm64 compilation",
                "Xcode.xip detected on disk — click Install Darwin SDK to extract it.",
                "sdk_xip",
                "Install Darwin SDK",
                "install_darwin_sdk",
                "spid3r run studio.mt ios sdk-install " + xip_found
            )
        );
    } else {
        checks.push(
            make_check(
                "darwin_sdk",
                "Darwin iOS Swift SDK",
                "iOS",
                "missing",
                "Not installed",
                "iOS arm64 compilation",
                "Download Xcode 27.x .xip from Apple Developer, then install it in Platforms -> iOS.",
                "open_url",
                "Download Xcode.xip",
                "https://developer.apple.com/download/all/?q=Xcode",
                "spid3r run studio.mt ios sdk-install <Xcode.xip>"
            )
        );
    }

    let um = find_kv(wsl_probe, "USBMUXD");
    let msock = find_kv(wsl_probe, "MUXSOCK");
    let idi = find_kv(wsl_probe, "IDEVINST");
    if um != "" and idi != "" {
        checks.push(
            make_check(
                "usbmuxd",
                "usbmuxd Daemon",
                "iOS",
                "ok",
                um + " (" + msock + ")",
                "iPhone USB communication",
                "usbmuxd installed.",
                "none",
                "",
                "",
                ""
            )
        );
        checks.push(
            make_check(
                "ideviceinstaller",
                "libimobiledevice + ideviceinstaller",
                "iOS",
                "ok",
                idi,
                "iPhone .ipa USB install",
                "USB installer libraries ready.",
                "none",
                "",
                "",
                ""
            )
        );
    } else {
        if um == "" {
            checks.push(
                make_check(
                    "usbmuxd",
                    "usbmuxd Daemon",
                    "iOS",
                    "missing",
                    "Not installed in WSL",
                    "iPhone USB communication",
                    "Install usbmuxd + libimobiledevice-utils + ideviceinstaller in WSL2.",
                    "install",
                    "Install WSL USB Tools",
                    "install_wsl_ios_pkgs",
                    "sudo apt install -y usbmuxd libimobiledevice-utils ideviceinstaller"
                )
            );
        } else {
            checks.push(
                make_check(
                    "usbmuxd",
                    "usbmuxd Daemon",
                    "iOS",
                    "ok",
                    um + " (" + msock + ")",
                    "iPhone USB communication",
                    "usbmuxd installed.",
                    "none",
                    "",
                    "",
                    ""
                )
            );
        }
        if idi == "" {
            checks.push(
                make_check(
                    "ideviceinstaller",
                    "libimobiledevice + ideviceinstaller",
                    "iOS",
                    "missing",
                    "Not installed in WSL",
                    "iPhone .ipa USB install",
                    "Install ideviceinstaller in WSL2.",
                    "install",
                    "Install WSL USB Tools",
                    "install_wsl_ios_pkgs",
                    "sudo apt install -y ideviceinstaller libimobiledevice-utils"
                )
            );
        } else {
            checks.push(
                make_check(
                    "ideviceinstaller",
                    "libimobiledevice + ideviceinstaller",
                    "iOS",
                    "ok",
                    idi,
                    "iPhone .ipa USB install",
                    "Installed.",
                    "none",
                    "",
                    "",
                    ""
                )
            );
        }
    }

    let apple_busid = "";
    let apple_usb_state = "";
    if win {
        let uip_exe = "C:/Program Files/usbipd-win/usbipd.exe";
        let cmd_u = "";
        if file_exists(uip_exe) {
            cmd_u = uip_exe;
        } elif where_out.contains("usbipd") {
            cmd_u = "usbipd";
        }
        if cmd_u != "" {
            let ul = jobs.run_exec(cmd_u, ["list"], null);
            let uv = "usbipd-win";
            let in_connected = true;
            for row in string(ul["stdout"]).split("\n") {
                let r = string(row).trim();
                if r.starts_with("Connected:") {
                    in_connected = true;
                    continue;
                }
                if r.starts_with("Persisted:") {
                    in_connected = false;
                    continue;
                }
                if in_connected and (
                    r.contains("05ac:") or r.contains("Apple Mobile Device")
                ) {
                    let cols = r.split(" ");
                    if cols.len() > 0 {
                        apple_busid = string(cols[0]).trim();
                    }
                    if r.contains("Attached") {
                        apple_usb_state = "Attached";
                    } elif r.contains("Shared") {
                        apple_usb_state = "Shared";
                    } else {
                        apple_usb_state = "Not shared";
                    }
                }
            }
            checks.push(
                make_check(
                    "usbipd",
                    "usbipd-win USB Bridge",
                    "iOS",
                    "ok",
                    uv,
                    "Pass iPhone USB to WSL2",
                    "usbipd-win installed.",
                    "none",
                    "",
                    "",
                    ""
                )
            );
        } else {
            checks.push(
                make_check(
                    "usbipd",
                    "usbipd-win USB Bridge",
                    "iOS",
                    "missing",
                    "Not installed",
                    "Pass iPhone USB to WSL2",
                    "Install usbipd-win via winget so WSL2 can access your USB iPhone.",
                    "install",
                    "Install usbipd-win",
                    "install_usbipd",
                    "winget install --exact dorssel.usbipd-win"
                )
            );
        }
    }

    let auth_marker = find_kv(wsl_probe, "AUTH");
    if auth_marker != "" {
        checks.push(
            make_check(
                "apple_auth",
                "Apple ID Signing Session",
                "iOS",
                "ok",
                "Cached in WSL (" + auth_marker + ")",
                "Codesigning .ipa",
                "Apple signing session present.",
                "none",
                "",
                "",
                ""
            )
        );
    } else {
        checks.push(
            make_check(
                "apple_auth",
                "Apple ID Signing Session",
                "iOS",
                "action",
                "Not signed in yet",
                "Codesigning .ipa",
                "Sign in once with your Apple ID + 2FA to generate signing certificates.",
                "terminal",
                "Sign in (Apple ID)",
                "open_apple_auth",
                "xtool auth"
            )
        );
    }

    // The profile marker above only proves a file exists. Ask xtool itself so an
    // expired / revoked Apple ID session shows up here instead of surfacing as a
    // build that hangs on an invisible credential prompt.
    let auth = xtool_auth_status_sync();
    state.set("xtool_auth", auth);
    if auth["state"] == "missing" {
        checks.push(
            make_check(
                "xtool_auth",
                "xtool Apple ID Session",
                "iOS",
                "action",
                "xtool not installed",
                "Codesigning & device registration",
                "Install xtool 1.24.0 first, then sign in with your Apple ID.",
                "install",
                "Install xtool 1.24.0",
                "install_xtool",
                "xtool auth status"
            )
        );
    } elif auth["ok"] == true {
        checks.push(
            make_check(
                "xtool_auth",
                "xtool Apple ID Session",
                "iOS",
                "ok",
                xtool_auth_detail(auth),
                "Codesigning & device registration",
                "xtool can sign and register this iPhone with your team.",
                "terminal",
                "Auth status",
                "xtool_auth_status",
                "xtool auth status"
            )
        );
    } else {
        checks.push(
            make_check(
                "xtool_auth",
                "xtool Apple ID Session",
                "iOS",
                "action",
                xtool_auth_detail(auth),
                "Codesigning & device registration",
                "Re-authenticate: xtool auth login asks for Apple ID, password, 2FA, then your team.",
                "terminal",
                "Re-sign in",
                "reauth_apple_id",
                "xtool auth login"
            )
        );
    }

    let ios_udid = find_kv(wsl_probe, "IDEVICE");
    state.set("ios_udid", ios_udid);
    state.set("ios_busid", apple_busid);
    state.set("ios_usb_state", apple_usb_state);
    state.set("usbmuxd_running", msock == "running");
    state.set("ios_wsl_sees", ios_udid != "");

    if ios_udid != "" {
        checks.push(
            make_check(
                "ios_device",
                "Connected iPhone (USB)",
                "Devices",
                "ok",
                "UDID: " + ios_udid,
                "Direct .ipa install",
                "iPhone visible to WSL and ready for deployment.",
                "none",
                "",
                "",
                ""
            )
        );
    } elif apple_busid != "" {
        if apple_usb_state == "Shared" {
            checks.push(
                make_check(
                    "ios_device",
                    "iPhone USB (" + apple_busid + ")",
                    "Devices",
                    "action",
                    "Shared — ready to attach to WSL2",
                    "Direct .ipa install",
                    "Click Attach iPhone USB to connect BUSID " + apple_busid + " to WSL2 and start usbmuxd.",
                    "install",
                    "Attach iPhone USB",
                    "attach_usb_ios",
                    "usbipd attach --wsl --busid " + apple_busid
                )
            );
        } elif apple_usb_state == "Not shared" {
            checks.push(
                make_check(
                    "ios_device",
                    "iPhone USB (" + apple_busid + ")",
                    "Devices",
                    "action",
                    "Windows connected (Not shared)",
                    "Direct .ipa install",
                    "One-time step: bind BUSID " + apple_busid + " in an Admin PowerShell so usbipd can share it with WSL2.",
                    "terminal",
                    "Bind BUSID (Admin)",
                    "open_admin_usbipd",
                    "usbipd bind --busid " + apple_busid + " --force && usbipd attach --wsl --busid " + apple_busid
                )
            );
        } elif msock == "running" {
            // Windows reports the device as attached and usbmuxd is up, yet WSL still
            // lists no UDID: the daemon started before the device was enumerated.
            // Rebinding from an Admin shell cannot fix this — restarting usbmuxd can.
            checks.push(
                make_check(
                    "ios_device",
                    "iPhone USB (" + apple_busid + ")",
                    "Devices",
                    "action",
                    "Attached but invisible to WSL",
                    "Direct .ipa install",
                    "usbipd says Attached but usbmuxd lists no device. One click: restart usbmuxd, then pair (unlock the iPhone and tap Trust).",
                    "install",
                    "Fix Visibility (restart usbmuxd)",
                    "attach_usb_ios",
                    "wsl -u root pkill -x usbmuxd; wsl -u root usbmuxd; idevicepair pair"
                )
            );
        } else {
            checks.push(
                make_check(
                    "ios_device",
                    "iPhone USB (" + apple_busid + ")",
                    "Devices",
                    "action",
                    "Windows connected (" + apple_usb_state + ")",
                    "Direct .ipa install",
                    "usbmuxd is not running in WSL. One click: start it and pair the device.",
                    "install",
                    "Start usbmuxd & Pair",
                    "attach_usb_ios",
                    "wsl -u root usbmuxd && idevicepair pair"
                )
            );
        }
    } else {
        checks.push(
            make_check(
                "ios_device",
                "iPhone USB Device",
                "Devices",
                "action",
                "Not plugged in",
                "USB .ipa deployment (use Web LAN for Wi-Fi)",
                "Plug iPhone in with a data USB cable & tap Trust, or use Platforms -> Web Server over Wi-Fi.",
                "none",
                "",
                "",
                "usbipd list"
            )
        );
    }

    // 4. Android Toolchain
    let has_java = not win or where_out.contains("java");
    let jr = {
        "code": 1, "stdout": "", "stderr": ""
    };
    if has_java {
        jr = jobs.run_exec("java", ["-version"], null);
    }
    if int(jr["code"]) == 0 {
        let jv = jobs.first_line(string(jr["stderr"]) + "\n" + string(jr["stdout"]));
        checks.push(
            make_check(
                "java",
                "Java JDK",
                "Android",
                "ok",
                jv,
                "Android Gradle APK",
                "Java runtime ready.",
                "none",
                "",
                "",
                ""
            )
        );
    } else {
        checks.push(
            make_check(
                "java",
                "Java JDK (17+)",
                "Android",
                "missing",
                "Not installed",
                "Android Gradle APK",
                "Install Microsoft OpenJDK 17 so Gradle can compile Android APKs.",
                "install",
                "Install OpenJDK 17",
                "install_jdk",
                "winget install --exact Microsoft.OpenJDK.17"
            )
        );
    }

    // Gradle is never a hard requirement: every generated Android project ships the
    // pinned `gradlew` wrapper, so this check is informational only. It is reported
    // as "ok" with `action_kind: none` so it never shows an Install button and never
    // counts toward `android_missing`.
    let has_gradle = not win or where_out.contains("gradle");
    let gradle_detail = "Optional — provided by gradlew";
    if has_gradle {
        let gr = jobs.run_exec("gradle", ["--version"], null);
        if int(gr["code"]) == 0 {
            gradle_detail = jobs.first_line(string(gr["stdout"]));
        }
    }
    checks.push(
        make_check(
            "gradle",
            "Gradle Build Tool",
            "Android",
            "ok",
            gradle_detail,
            "Android Gradle APK",
            "",
            "none",
            "",
            "",
            ""
        )
    );

    let has_adb = not win or where_out.contains("adb");
    let adbr = {
        "code": 1, "stdout": "", "stderr": ""
    };
    if has_adb {
        adbr = jobs.run_exec("adb", ["version"], null);
    }
    let adb_devs = "";
    if int(adbr["code"]) == 0 {
        checks.push(
            make_check(
                "adb",
                "Android Debug Bridge (adb)",
                "Android",
                "ok",
                jobs.first_line(string(adbr["stdout"])),
                "Android USB install",
                "adb ready.",
                "none",
                "",
                "",
                ""
            )
        );
        let dl = jobs.run_exec("adb", ["devices"], null);
        adb_devs = string(dl["stdout"]).trim();
    } else {
        checks.push(
            make_check(
                "adb",
                "Android Debug Bridge (adb)",
                "Android",
                "missing",
                "Not installed",
                "Android USB install",
                "Install Android Platform-Tools via winget to deploy APKs over USB.",
                "install",
                "Install ADB Tools",
                "install_adb",
                "winget install --exact Google.PlatformTools"
            )
        );
    }
    state.set("adb_devices_text", adb_devs);

    let ah = env("ANDROID_HOME");
    let asdk = env("ANDROID_SDK_ROOT");
    let sdk_path = "";
    if string(ah) != "none" and string(ah.unwrap()).trim() != "" {
        sdk_path = string(ah.unwrap()).trim();
    } elif string(asdk) != "none" and string(asdk.unwrap()).trim() != "" {
        sdk_path = string(asdk.unwrap()).trim();
    }
    if sdk_path != "" {
        checks.push(
            make_check(
                "android_home",
                "Android SDK (ANDROID_HOME)",
                "Android",
                "ok",
                sdk_path,
                "Android compilation",
                "Android SDK configured.",
                "none",
                "",
                "",
                ""
            )
        );
    } else {
        checks.push(
            make_check(
                "android_home",
                "Android SDK (ANDROID_HOME)",
                "Android",
                "missing",
                "Not set",
                "Android compilation",
                "Download Android Studio (includes Android SDK) and set ANDROID_HOME.",
                "open_url",
                "Download Android Studio",
                "https://developer.android.com/studio",
                "set ANDROID_HOME=%LOCALAPPDATA%\\Android\\Sdk"
            )
        );
    }

    state.set("env_checks", checks);
    state.set("readiness", evaluate_readiness(checks));
    return checks;
}

public fn trigger_rescan(quiet: bool = false) {
    jobs.run_async("Scanning Environment & Devices", () => {
        state.set("lan_ip", jobs.detect_lan_ip());
        scan_environment();
        return true;
    }, not quiet);
}

public fn run_tool_action(action_id: string, extra_arg: string = "") {
    if action_id.starts_with("https://") or action_id.starts_with("http://") {
        if br.platform() == "native" {
            jobs.open_external_url(action_id);
        } else {
            br.open_url(action_id);
        }
        state.set("toast_msg", "Opened download page in browser");
        return;
    }
    if action_id == "open_apple_auth" or action_id == "reauth_apple_id" {
        reauth_apple_id();
        return;
    }
    if action_id == "xtool_setup" {
        xtool_setup_flow();
        return;
    }
    if action_id == "xtool_auth_status" {
        xtool_auth_status();
        return;
    }
    if action_id == "xtool_logout" {
        xtool_logout();
        return;
    }
    if action_id == "xtool_devices" {
        xtool_devices();
        return;
    }
    if action_id == "open_admin_usbipd" {
        let bid = string(state.get_or("ios_busid", "2-1"));
        if bid == "" {
            bid = "2-1";
        }
        let ucmd = "& \"$env:ProgramFiles\\usbipd-win\\usbipd.exe\" bind --busid " + bid + " --force; & \"$env:ProgramFiles\\usbipd-win\\usbipd.exe\" attach --wsl --busid " + bid;
        br.copy_text(ucmd);
        jobs.open_terminal(
            "AppStudio USB Bind",
            "Write-Host 'Run in an Administrator PowerShell (copied to clipboard):'; Write-Host '" + ucmd.replace("'", "''") + "'"
        );
        state.set("toast_msg", "Copied Admin USB bind command");
        return;
    }

    jobs.run_async("Toolchain: " + action_id, () => {
        let ok = false;
        if action_id == "install_xtool" {
            let m = jobs.run_studio_cli(["ios", "install-tools"]);
            jobs.append_exec_logs(m);
            ok = int(m["code"]) == 0;
        } elif action_id == "install_darwin_sdk" {
            let xp = if extra_arg.trim() != "" {
                extra_arg.trim()
            } else {
                string(state.get_or("ios_xip_path", ""))
            };
            if xp == "" {
                jobs.append_log("error: specify a valid path to Xcode.xip first.");
                return false;
            }
            let m = jobs.run_studio_cli(["ios", "sdk-install", xp]);
            jobs.append_exec_logs(m);
            ok = int(m["code"]) == 0;
        } elif action_id == "install_wsl_ios_pkgs" {
            let m = jobs.run_exec(
                "wsl",
                ["-u",
                "root",
                "bash",
                "-lc",
                "export DEBIAN_FRONTEND=noninteractive && apt-get update && apt-get install -y usbmuxd libimobiledevice-utils ideviceinstaller"],
                null
            );
            jobs.append_exec_logs(m);
            ok = int(m["code"]) == 0;
        } elif action_id == "install_swift_wsl" {
            let s1 = jobs.run_exec(
                "wsl",
                ["-u",
                "root",
                "bash",
                "-lc",
                "export DEBIAN_FRONTEND=noninteractive && apt-get update && apt-get install -y binutils-gold curl git gnupg2 libcurl4-openssl-dev libedit2 libgcc-15-dev libncurses-dev libpython3-dev libsqlite3-0 libstdc++-15-dev libxml2-dev libz3-dev pkg-config tzdata unzip zip zlib1g-dev"],
                null
            );
            jobs.append_exec_logs(s1);
            let s2 = jobs.run_wsl_bash(
                "mkdir -p /tmp/swiftly-install && cd /tmp/swiftly-install && curl -fsSL https://download.swift.org/swiftly/linux/swiftly-x86_64.tar.gz -o swiftly.tar.gz && tar zxf swiftly.tar.gz && (./swiftly init --quiet-shell-followup --assume-yes || ./swiftly init --quiet-shell-followup --assume-yes --platform ubuntu2404) && rm -rf /tmp/swiftly-install && swift --version"
            );
            jobs.append_exec_logs(s2);
            ok = int(s2["code"]) == 0;
        } elif action_id == "install_usbipd" {
            let m = jobs.run_exec(
                "winget",
                ["install",
                "--exact",
                "--id",
                "dorssel.usbipd-win",
                "--accept-package-agreements",
                "--accept-source-agreements"],
                null
            );
            jobs.append_exec_logs(m);
            ok = int(m["code"]) == 0;
        } elif action_id == "install_jdk" {
            let m = jobs.run_exec(
                "winget",
                ["install",
                "--exact",
                "--id",
                "Microsoft.OpenJDK.17",
                "--accept-package-agreements",
                "--accept-source-agreements"],
                null
            );
            jobs.append_exec_logs(m);
            ok = int(m["code"]) == 0;
        } elif action_id == "install_adb" {
            let m = jobs.run_exec(
                "winget",
                ["install",
                "--exact",
                "--id",
                "Google.PlatformTools",
                "--accept-package-agreements",
                "--accept-source-agreements"],
                null
            );
            jobs.append_exec_logs(m);
            ok = int(m["code"]) == 0;
        } elif action_id == "attach_usb_ios" {
            ok = ios_attach_sync();
        }
        scan_environment();
        return ok;
    });
}

// ---------------------------------------------------------------------------
// One-click iPhone USB operations, callable from the Setup page and from
// run_tool_action. Each public fn is a thin async wrapper; the *_sync workers
// do the work and log into the console drawer.
// ---------------------------------------------------------------------------

/// Restart usbmuxd so it re-enumerates the USB bus. It routinely starts before
/// the device is attached and then never sees it, which is the usual cause of
/// `LockdownClient.Error.muxError`.
fn ios_usbmuxd_restart_sync() {
    // `killall` is not installed in the WSL distro, so the old daemon survived and
    // the new one refused to start ("Another instance is already running").
    jobs.run_exec(
        "wsl",
        ["-u",
        "root",
        "-e",
        "bash",
        "-c",
        "pkill -x usbmuxd; sleep 1; pkill -KILL -x usbmuxd; rm -f /var/run/usbmuxd /var/run/usbmuxd.pid; setsid usbmuxd > /dev/null 2>&1 < /dev/null; sleep 1; true"],
        null
    );
    sleep_ms(1600);
}

/// Raise the phone's "Trust This Computer?" prompt and WAIT for the user to
/// accept it. The dialog only appears while the iPhone is unlocked, and a
/// single `idevicepair pair` gives up in about two seconds — far faster than a
/// human can unlock a phone — so this retries for up to ~90 seconds, logging
/// progress so the job never looks stuck. Returns false when pairing is still
/// refused after the wait.
fn ios_pair_sync() -> bool {
    jobs.need_user(
        "Unlock your iPhone and tap Trust",
        "Unlock the iPhone screen. When \"Trust This Computer?\" appears, tap Trust and enter your passcode. Waiting up to 90 seconds...",
        "",
        ""
    );
    let ok = ios_pair_sync_inner();
    jobs.clear_need_user();
    return ok;
}

fn ios_pair_sync_inner() -> bool {
    jobs.append_log(
        "now: UNLOCK the iPhone and watch its screen for \"Trust This Computer?\" — tap Trust, then enter the passcode."
    );
    let tries = 24;
    let i = 1;
    let first_err = true;
    while i <= tries {
        let p = jobs.run_wsl_bash("timeout 15 idevicepair pair 2>&1 || true");
        let out = string(p["stdout"]) + " " + string(p["stderr"]);
        let low = out.lower();
        if low.contains("paired with device") {
            jobs.append_log("ok: paired with the iPhone. You can install apps now.");
            state.set("toast_msg", "iPhone paired — press Install on iPhone");
            return true;
        }
        if low.contains("already paired") {
            jobs.append_log("ok: the iPhone is already paired with this computer.");
            state.set("toast_msg", "iPhone already paired");
            return true;
        }
        if low.contains("no device found") or low.contains("no device attached") {
            jobs.append_log(
                "error: the phone disappeared from WSL mid-pair — press Attach iPhone USB again."
            );
            return false;
        }
        if first_err and out.trim() != "" {
            jobs.append_log(jobs.first_line(out.replace("\n", " ")));
            first_err = false;
        }
        if i == 1 {
            jobs.append_log(
                "waiting for you to tap Trust on the iPhone... (unlock the screen first)"
            );
        } else {
            jobs.append_log(
                "still waiting for Trust... attempt " + string(i) + "/" + string(tries)
            );
        }
        sleep_ms(3500);
        i += 1;
    }
    jobs.append_log(
        "error: pairing was not confirmed. If no dialog appeared, unplug the cable, unlock the"
        + " iPhone, plug it back in and press Pair / Trust iPhone again."
    );
    return false;
}

/// True when usbmuxd inside WSL currently lists at least one device.
fn ios_wsl_sees_sync() -> bool {
    let v = jobs.run_wsl_bash("timeout 8 idevice_id -l 2>/dev/null || true");
    jobs.append_exec_logs(v);
    return string(v["stdout"]).trim() != "";
}

/// usbipd attach -> restart usbmuxd -> ask the phone to pair.
fn ios_attach_sync() -> bool {
    let bid = string(state.get_or("ios_busid", ""));
    if bid == "" {
        jobs.append_log("error: no Apple USB device detected. Plug iPhone in via USB, then Rescan.");
        jobs.need_user(
            "Connect your iPhone",
            "Plug the iPhone into this computer with a USB cable and unlock it, then press Retry.",
            "Retry",
            "retry"
        );
        return false;
    }
    jobs.run_exec(
        "wsl",
        ["-u",
        "root",
        "bash",
        "-lc",
        "test -S /var/run/usbmuxd || (usbmuxd && sleep 1)"],
        null
    );
    let uip_exe = "C:/Program Files/usbipd-win/usbipd.exe";
    let cmd_u = if file_exists(uip_exe) {
        uip_exe
    } else {
        "usbipd"
    };
    let m = jobs.run_exec(cmd_u, ["attach", "--wsl", "--busid", bid], null);
    jobs.append_exec_logs(m);
    let attach_out = (string(m["stdout"]) + " " + string(m["stderr"])).lower();
    // usbipd fails with "already attached" when the phone is handed to WSL
    // already — that is the state we want, so treat it as success.
    if int(m["code"]) != 0 and not attach_out.contains("already attached") {
        jobs.append_log(
            "error: usbipd attach failed — if `usbipd list` shows the phone as \"Not shared\","
            + " run the Bind BUSID (Admin) step once, then press Attach again."
        );
        jobs.need_user(
            "One-time admin approval needed",
            "Windows must share the iPhone USB port with WSL. Press Approve, then click Yes on the Windows admin prompt. This is needed only once.",
            "Approve (Admin)",
            "bind"
        );
        return false;
    }
    ios_usbmuxd_restart_sync();
    let seen = ios_wsl_sees_sync();
    if not seen {
        jobs.append_log(
            "error: WSL still cannot see the iPhone after attaching. Unplug and replug the"
            + " USB cable, then press Attach iPhone USB again."
        );
        return false;
    }
    return ios_pair_sync();
}

/// Fast pairing check: `idevicepair validate` succeeds only when the phone is
/// paired AND trusted. A few seconds, no prompts — use it before offering pair.
/// (Output is flushed to the console for transparency.)
fn ios_pair_validated_sync() -> bool {
    let v = jobs.run_wsl_bash("timeout 15 idevicepair validate 2>&1");
    jobs.append_exec_logs(v);
    return int(v["code"]) == 0;
}

/// Live preflight run by the Install on iPhone button, BEFORE the CLI is
/// spawned, so every step streams into the console drawer as it happens
/// (the CLI path captures its output and only shows it at the end, which reads
/// as "stuck"). True when the phone is visible and trusted.
public fn ensure_ios_device_live() -> bool {
    jobs.append_log("checking the device chain (usbipd -> usbmuxd -> phone)...");
    // Every probe is wrapped in `timeout` so a wedged WSL session can never
    // stall the job silently — it fails visibly within seconds instead.
    let mux = jobs.run_wsl_bash(
        "timeout 8 sh -c 'test -S /var/run/usbmuxd && echo running || echo stopped' 2>&1 || echo probe-failed"
    );
    let mux_state = jobs.first_line(string(mux["stdout"]) + "\n" + string(mux["stderr"]));
    jobs.append_log("usbmuxd: " + mux_state);
    if mux_state != "running" {
        jobs.append_log("starting usbmuxd...");
        jobs.run_exec("wsl", ["-u", "root", "usbmuxd"], null);
        sleep_ms(1500);
    }
    if mux_state != "running" {
        jobs.append_log("starting usbmuxd...");
        jobs.run_exec("wsl", ["-u", "root", "usbmuxd"], null);
        sleep_ms(1500);
    }
    let seen = ios_wsl_sees_sync();
    if not seen {
        // The attachment silently drops when the WSL VM idles out — re-attach.
        let bid = string(state.get_or("ios_busid", ""));
        if bid == "" {
            jobs.append_log("error: no iPhone on USB — plug it in, then Rescan.");
            return false;
        }
        let uip_exe = "C:/Program Files/usbipd-win/usbipd.exe";
        let cmd_u = if file_exists(uip_exe) {
            uip_exe
        } else {
            "usbipd"
        };
        jobs.append_log("device dropped from WSL — re-attaching bus " + bid + "...");
        let m = jobs.run_exec(cmd_u, ["attach", "--wsl", "--busid", bid], null);
        jobs.append_exec_logs(m);
        ios_usbmuxd_restart_sync();
        seen = ios_wsl_sees_sync();
        if not seen {
            jobs.append_log(
                "error: WSL still cannot see the iPhone — replug the USB cable, then press Attach iPhone USB."
            );
            return false;
        }
    }
    // Seen is not enough: a stale usbmuxd lists the phone but cannot open lockdownd
    // (Mux error -8 / LockdownClient.Error.muxError). Probe it and restart if needed.
    let probe = jobs.run_wsl_bash("timeout 20 ideviceinfo -k ProductVersion 2>&1");
    if int(probe["code"]) != 0 or string(probe["stdout"]).contains("ERROR") {
        jobs.append_log("lockdownd unreachable (stale usbmuxd) — restarting usbmuxd...");
        ios_usbmuxd_restart_sync();
        probe = jobs.run_wsl_bash("timeout 20 ideviceinfo -k ProductVersion 2>&1");
        if int(probe["code"]) != 0 or string(probe["stdout"]).contains("ERROR") {
            jobs.append_log(
                "error: iPhone still unreachable — unlock it, replug, then press Attach iPhone USB."
            );
            return false;
        }
    }
    jobs.append_log(
        "ok: the iPhone is visible to WSL (iOS " + string(probe["stdout"]).trim() + ")."
    );
    if ios_pair_validated_sync() {
        jobs.append_log("ok: pairing validated — starting the build & install.");
        return true;
    }
    return ios_pair_sync();
}

/// GUI action: full one-click attach + visibility check + pair.
public fn attach_ios_usb() {
    jobs.run_async("Attach iPhone USB to WSL2", () => {
        let ok = ios_attach_sync();
        scan_environment();
        return ok;
    });
}

/// GUI action: ask the phone to pair so the Trust prompt appears on screen.
public fn pair_ios_device() {
    jobs.run_async("Pair / Trust iPhone", () => {
        let ok = ios_pair_sync();
        scan_environment();
        return ok;
    });
}

/// GUI action: restart usbmuxd and report whether WSL can see the phone.
public fn restart_ios_usbmuxd() {
    jobs.run_async("Restart usbmuxd & re-scan USB", () => {
        ios_usbmuxd_restart_sync();
        let seen = ios_wsl_sees_sync();
        if seen {
            jobs.append_log("ok: WSL now sees the iPhone.");
        } else {
            jobs.append_log(
                "error: WSL still cannot see the iPhone — replug the USB cable, then press Attach iPhone USB."
            );
        }
        scan_environment();
        return seen;
    });
}

/// GUI action: keep the iPhone attached across WSL VM restarts by running
/// usbipd's auto-attach watcher in a persistent terminal window.
public fn auto_attach_ios_usb() {
    let bid = string(state.get_or("ios_busid", ""));
    if bid == "" {
        jobs.append_log("error: no Apple USB device detected — plug the iPhone in, then Rescan.");
        return;
    }
    let ps = "& '$env:ProgramFiles\\usbipd-win\\usbipd.exe' attach --wsl --busid "
    + bid + " --auto-attach";
    jobs.open_terminal("AppStudio iPhone Auto-Attach (keep this window open)", ps);
    jobs.append_log(
        "info: auto-attach keeps the phone connected to WSL even after the WSL VM idles out."
        + " Keep that window open while installing."
    );
    state.set("toast_msg", "Auto-attach started in a terminal window");
}

/// GUI action: report the full device chain (usbipd -> usbmuxd -> pairing).
public fn check_ios_device() {
    jobs.run_async("Check iPhone USB chain", () => {
        let bid = string(state.get_or("ios_busid", ""));
        let usb_state = string(state.get_or("ios_usb_state", ""));
        jobs.append_log("usbipd: busid=" + bid + " state=" + usb_state);
        let mux = jobs.run_wsl_bash(
            "test -S /var/run/usbmuxd && echo 'usbmuxd socket: running' || echo 'usbmuxd socket: stopped'"
        );
        jobs.append_log(
            jobs.first_line(string(mux["stdout"]) + "\n" + string(mux["stderr"]))
        );
        let seen = ios_wsl_sees_sync();
        if seen {
            jobs.append_log("idevice_id: iPhone visible to WSL");
        } else {
            jobs.append_log("idevice_id: no device visible to WSL");
        }
        let val = jobs.run_wsl_bash("idevicepair validate 2>&1 || true");
        let vtxt = jobs.first_line(string(val["stdout"]) + "\n" + string(val["stderr"]));
        if vtxt == "" {
            jobs.append_log("idevicepair validate: (no output)");
        } else {
            jobs.append_log("idevicepair validate: " + vtxt);
        }
        if seen and vtxt.lower().contains("validate") and not vtxt.lower().contains("success")
        and not vtxt.lower().contains("paired") {
            jobs.append_log(
                "next: unlock the iPhone and tap \"Trust\", then press Pair / Trust iPhone."
            );
        }
        return seen;
    });
}

// ---------------------------------------------------------------------------
// Apple ID / xtool authentication actions
//
// `xtool auth` (login), `xtool auth login` and `xtool setup` are interactive:
// they read Apple ID, password, the 2FA code and the team choice from stdin.
// Spawned with a captured pipe and no TTY they print nothing and wait forever,
// which is exactly what a stalled "Install on iPhone" run looks like. So the
// interactive ones get a real terminal window; only the non-interactive ones
// (status / logout / devices) run inside the captured job console.
// ---------------------------------------------------------------------------

fn xtool_terminal(title: string, x_args: string, hint: string) {
    let bin = xtool_bin_expr();
    if bin == "" {
        jobs.append_log("error: xtool is not installed yet — press Install xtool 1.24.0 first.");
        state.set("toast_msg", "Install xtool first");
        return;
    }
    jobs.open_terminal(title, "wsl -e bash -lc '" + bin + " " + x_args + "'");
    jobs.append_log("info: " + hint);
    state.set("toast_msg", "Opened terminal — finish the Apple ID login there");
}

/// GUI action: re-run the Apple ID login so a fresh token + team are cached.
/// `xtool auth login` discards the previous token first, so it always re-prompts
/// (plain `xtool auth` would just print "Logged in." for a stale token).
public fn reauth_apple_id() {
    xtool_terminal(
        "AppStudio Apple ID Re-Auth",
        "auth login",
        "complete the prompts in the terminal: Apple ID -> password -> 2FA code -> pick the"
        + " team that owns this iPhone, then press Rescan."
    );
}

/// GUI action: full `xtool setup` (login + Darwin SDK from Xcode.xip) in a terminal.
public fn xtool_setup_flow() {
    xtool_terminal(
        "AppStudio xtool Setup",
        "setup",
        "xtool setup walks through the Apple ID login and the Xcode.xip Darwin SDK in one pass."
    );
}

/// GUI action: print the cached Apple ID session (account, team, token expiry).
public fn xtool_auth_status() {
    jobs.run_async("xtool auth status", () => {
        let auth = xtool_auth_status_sync();
        jobs.append_log("xtool auth: " + xtool_auth_detail(auth));
        let raw = string(auth["raw"]).trim();
        if raw != "" {
            jobs.append_log(raw);
        }
        state.set("xtool_auth", auth);
        if auth["ok"] != true {
            jobs.append_log(
                "next: press Re-sign in Apple ID — an expired token still reports \"Logged in.\","
                + " so compare the token expiry above with today's date."
            );
        }
        return true;
    });
}

/// GUI action: sign out of Apple Developer Services (non-interactive).
public fn xtool_logout() {
    jobs.run_async("xtool auth logout", () => {
        let bin = xtool_bin_expr();
        if bin == "" {
            jobs.append_log("error: xtool is not installed yet.");
            return false;
        }
        let m = jobs.run_wsl_bash("timeout 45 " + bin + " auth logout 2>&1 || true");
        jobs.append_exec_logs(m);
        jobs.append_log(
            "signed out — press Re-sign in Apple ID to log back in."
            + " If login keeps failing, run this in a terminal: xtool auth logout --reset-2fa"
        );
        scan_environment();
        return true;
    });
}

/// GUI action: `xtool devices` — what xtool itself can see over usbmuxd.
public fn xtool_devices() {
    jobs.run_async("xtool devices", () => {
        let bin = xtool_bin_expr();
        if bin == "" {
            jobs.append_log("error: xtool is not installed yet.");
            return false;
        }
        let m = jobs.run_wsl_bash("timeout 45 " + bin + " devices 2>&1 || true");
        jobs.append_exec_logs(m);
        return true;
    });
}

/// ONE-CLICK: detect → attach USB → restart usbmuxd → pair/trust → Apple ID check →
/// build + sign + install, retrying the whole device chain once on failure.
public fn auto_install_iphone(appdir: string) {
    state.set("need_appdir", appdir);
    jobs.clear_need_user();
    jobs.run_async("One-Click Install on iPhone: " + appdir, () => {
        jobs.append_log("[1/5] scanning USB devices...");
        scan_environment();
        let attempt = 1;
        while attempt <= 2 {
            if attempt == 2 {
                jobs.append_log(
                    "retrying: rebuilding the device chain (usbmuxd restart + re-attach)..."
                );
                scan_environment();
            }
            jobs.append_log("[2/5] attaching the iPhone to WSL...");
            let attached = ios_attach_sync();
            if not attached {
                if attempt == 2 {
                    return false;
                }
                attempt += 1;
                continue;
            }
            jobs.append_log("[3/5] checking the device chain & trust...");
            if not ensure_ios_device_live() {
                if attempt == 2 {
                    return false;
                }
                attempt += 1;
                continue;
            }
            jobs.append_log("[4/5] checking the Apple ID session...");
            let auth = xtool_auth_status_sync();
            state.set("xtool_auth", auth);
            if string(auth["state"]) == "signed-out" {
                jobs.append_log("xtool auth: " + xtool_auth_detail(auth));
                jobs.append_log(
                    "Apple ID login needed — opening a terminal. Finish the login there, then press One-Click Install again."
                );
                reauth_apple_id();
                return false;
            }
            jobs.append_log("[5/5] building, signing & installing...");
            let m = jobs.run_studio_cli_streamed(["ios", "run", appdir]);
            jobs.append_exec_logs(m);
            state.set("proj_info", jobs.project_info(appdir));
            if int(m["code"]) == 0 {
                jobs.append_log("DONE: app installed on the iPhone. Open it from the home screen.");
                jobs.need_user(
                    "Installed on your iPhone",
                    "Open the app from the home screen. If iOS says Untrusted Developer: Settings > General > VPN & Device Management > trust your Apple ID.",
                    "",
                    ""
                );
                return true;
            }
            if attempt == 2 {
                jobs.need_user(
                    "Install failed",
                    "Keep the iPhone unlocked and connected. See the console for details, then press Retry.",
                    "Retry",
                    "retry"
                );
                return false;
            }
            attempt += 1;
        }
        return false;
    });
}

/// Elevated (UAC) one-time `usbipd bind` + attach for the detected iPhone.
public fn bind_ios_admin() {
    let bid = string(state.get_or("ios_busid", ""));
    if bid == "" {
        jobs.need_user(
            "Connect your iPhone",
            "Plug the iPhone in with a USB cable, then press Retry.",
            "Retry",
            "retry"
        );
        return;
    }
    let inner = "& ''C:\\Program Files\\usbipd-win\\usbipd.exe'' bind --busid " + bid + " --force; & ''C:\\Program Files\\usbipd-win\\usbipd.exe'' attach --wsl --busid " + bid;
    jobs.append_log(">>> Requesting admin approval for USB sharing (accept the Windows prompt)...");
    spawn fn() {
        let m = jobs.run_exec(
            "powershell",
            ["-NoProfile",
            "-Command",
            "Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-Command','" + inner + "'"],
            null
        );
        jobs.append_exec_logs(m);
        jobs.append_log("<<< Admin step finished. Press One-Click Install again.");
        jobs.need_user(
            "Admin step finished",
            "Press Retry to continue the iPhone install.",
            "Retry",
            "retry"
        );
    };
}
