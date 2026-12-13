// cli/IosToolchain.mt
// Managed xtool (1.24.0) toolchain installer, WSL2 bridge, and iOS device commands.

import "Fs" as fs;
import "Exec" as ex;
import "Manifest" as man;

const XTOOL_VERSION = "1.24.0";
const XTOOL_URL_X64 = "https://github.com/xtool-org/xtool/releases/download/1.24.0/xtool-x86_64.AppImage";
const XTOOL_URL_ARM64 = "https://github.com/xtool-org/xtool/releases/download/1.24.0/xtool-aarch64.AppImage";

public fn win_to_wsl_path(p: string) -> string {
    let ap = fs.abs_path(p);
    if fs.is_windows() and ap.len() >= 2 and ap[1] == ":" {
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

fn sh_quote(s: string) -> string {
    return "'" + string(s).replace("'", "'\"'\"'") + "'";
}

public fn managed_dir() -> string {
    return fs.abs_path(fs.join_dir(fs.toolchains_dir(), "xtool/" + XTOOL_VERSION));
}

public fn managed_apprun() -> string {
    return fs.join_dir(managed_dir(), "squashfs-root/AppRun");
}

public fn managed_appimage() -> string {
    return fs.join_dir(managed_dir(), "xtool.AppImage");
}

public fn has_wsl() -> bool {
    if not fs.is_windows() {
        return false;
    }
    let r = exec_capture("wsl", ["-e", "true"], null);
    if r.is_err() {
        return false;
    }
    return int(r.unwrap()["code"]) == 0;
}

fn run_bash(cmd: string) -> map {
    let prefix = "if [ -d \"$HOME/.local/share/swiftly/bin\" ]; then PATH=\"$HOME/.local/share/swiftly/bin:$PATH\"; fi; "
    + "if [ -d \"$HOME/.local/bin\" ]; then PATH=\"$HOME/.local/bin:$PATH\"; fi; export PATH; ";
    let full = prefix + cmd;
    let r = null;
    if fs.is_windows() {
        r = exec_capture("wsl", ["-e", "bash", "-lc", full], null);
    } else {
        r = exec_capture("bash", ["-lc", full], null);
    }
    if r.is_err() {
        return {
            "code": 1, "stdout": "", "stderr": string(r.unwrap_err())
        };
    }
    return r.unwrap();
}

fn resolve_xtool_cmd() -> string {
    if ex.probe_version("xtool", ["--version"]) != "" {
        return "native:xtool";
    }
    let apprun = managed_apprun();
    if file_exists(apprun) {
        if fs.is_windows() {
            if has_wsl() {
                return "wsl:" + win_to_wsl_path(apprun);
            }
        } else {
            return "local:" + apprun;
        }
    }
    let appimg = managed_appimage();
    if file_exists(appimg) {
        if fs.is_windows() {
            if has_wsl() {
                return "wsl-appimage:" + win_to_wsl_path(appimg);
            }
        } else {
            return "local-appimage:" + appimg;
        }
    }
    if fs.is_windows() and has_wsl() {
        let rm = run_bash("command -v xtool || command -v \"$HOME/.local/bin/xtool\" || true");
        if int(rm["code"]) == 0 {
            let found = string(rm["stdout"]).trim();
            if found != "" {
                return "wsl:" + found;
            }
        }
    }
    return "";
}

fn exec_xtool_capture(cwd_win: string, x_args: list) -> map {
    let spec = resolve_xtool_cmd();
    if spec == "" {
        return {
            "code": 127, "stdout": "", "stderr": "xtool not found"
        };
    }
    if spec == "native:xtool" {
        let r = exec_capture("xtool", x_args, cwd_win);
        if r.is_err() {
            return {
                "code": 1, "stdout": "", "stderr": string(r.unwrap_err())
            };
        }
        return r.unwrap();
    }
    if spec.starts_with("local:") {
        let bin = spec.slice(6, spec.len());
        let r2 = exec_capture(bin, x_args, cwd_win);
        if r2.is_err() {
            return {
                "code": 1, "stdout": "", "stderr": string(r2.unwrap_err())
            };
        }
        return r2.unwrap();
    }
    let args_s = "";
    for a in x_args {
        args_s += " " + sh_quote(string(a));
    }
    let dir_s = if fs.is_windows() {
        win_to_wsl_path(cwd_win)
    } else {
        fs.abs_path(cwd_win)
    };
    // `exec_capture` gives xtool a pipe, not a TTY. When the Apple ID session is
    // missing or expired xtool falls back to its interactive login prompts
    // ("Select login mode", "Apple ID:") and then blocks on a stdin nobody can
    // write to — the build hangs forever with no output. Closing stdin makes
    // those prompts fail immediately so we can report an auth error instead.
    let no_stdin = " < /dev/null";
    let stage_prep = "";
    let stage_post = "";
    if dir_s.starts_with("/mnt/") and x_args.len() > 0 and string(x_args[0]) == "dev" {
        stage_prep = "SRC=" + sh_quote(dir_s) + "; "
        + "KEY=$(printf '%s' \"$SRC\" | sha256sum | cut -c1-12); "
        + "STAGE=\"$HOME/.cache/appstudio-xtool/$KEY\"; "
        + "mkdir -p \"$STAGE\"; "
        + "rm -rf \"$STAGE/Sources\" \"$STAGE/Assets.xcassets\" \"$STAGE/xtool\"; "
        + "cp -a \"$SRC/Sources\" \"$SRC/Assets.xcassets\" \"$SRC/Package.swift\" \"$SRC/Info.plist\" \"$SRC/LaunchScreen.storyboard\" \"$SRC/Entitlements.plist\" \"$SRC/xtool.yml\" \"$STAGE/\"; "
        + "[ -f \"$SRC/icon.png\" ] && cp -a \"$SRC/icon.png\" \"$STAGE/\"; "
        + "[ -f \"$SRC/Package.resolved\" ] && [ ! -f \"$STAGE/Package.resolved\" ] && cp -a \"$SRC/Package.resolved\" \"$STAGE/\"; "
        + "cd \"$STAGE\" && ";
        stage_post = "; RC=$?; "
        + "if [ -d \"$STAGE/xtool\" ]; then mkdir -p \"$SRC/xtool\" && cp -a \"$STAGE/xtool/.\" \"$SRC/xtool/\"; fi; "
        + "if [ -f \"$STAGE/Package.resolved\" ]; then cp -a \"$STAGE/Package.resolved\" \"$SRC/\"; fi; "
        + "exit $RC";
    }
    let cd_prefix = if stage_prep != "" {
        stage_prep
    } else {
        "cd " + sh_quote(dir_s) + " && "
    };
    if spec.starts_with("wsl-appimage:") {
        let wbin = spec.slice(13, spec.len());
        return run_bash(
            cd_prefix + "APPIMAGE_EXTRACT_AND_RUN=1 " + sh_quote(wbin) + args_s
            + no_stdin + stage_post
        );
    }
    if spec.starts_with("local-appimage:") {
        let lbin = spec.slice(15, spec.len());
        return run_bash(
            cd_prefix + "APPIMAGE_EXTRACT_AND_RUN=1 " + sh_quote(lbin) + args_s
            + no_stdin + stage_post
        );
    }
    let cmd_path = spec.slice(4, spec.len());
    return run_bash(
        cd_prefix + sh_quote(cmd_path) + args_s + no_stdin + stage_post
    );
}

fn run_xtool(cwd_win: string, x_args: list) -> int {
    let m = xtool_out(cwd_win, x_args);
    ex.flush_child_output(m);
    return int(m["code"]);
}

/// Same as run_xtool but keeps the output so callers can classify the failure.
fn xtool_out(cwd_win: string, x_args: list) -> map {
    let spec = resolve_xtool_cmd();
    if spec == "" {
        return {
            "code": 1, "stdout": "", "stderr": "xtool not found"
        };
    }
    return exec_xtool_capture(cwd_win, x_args);
}

fn first_non_empty_line(s: string) -> string {
    for row in string(s).split("\n") {
        let t = string(row).trim();
        if t != "" {
            return t;
        }
    }
    return "";
}

public fn probe_xtool_status() -> string {
    let spec = resolve_xtool_cmd();
    if spec == "" {
        return "";
    }
    let m = exec_xtool_capture(".", ["--version"]);
    if int(m["code"]) != 0 {
        // The AppImage may be cached but unrunnable from here (no WSL, no FUSE).
        // Report it as cached instead of claiming xtool is missing.
        if file_exists(managed_appimage()) {
            return XTOOL_VERSION + " (cached, not runnable right now)";
        }
        return "";
    }
    let ver = first_non_empty_line(string(m["stdout"]));
    if ver == "" {
        ver = first_non_empty_line(string(m["stderr"]));
    }
    if ver == "" {
        ver = XTOOL_VERSION;
    }
    if spec.contains("toolchains/xtool/") or spec.contains("downloads/xtool/") or spec.contains(".studio-cache/xtool/") {
        return ver + " (managed toolchains/xtool)";
    }
    if spec.starts_with("wsl") {
        return ver + " (WSL)";
    }
    return ver;
}

public fn probe_swift_wsl_status() -> string {
    let sw = run_bash("swift --version 2>/dev/null | head -n 1 || true");
    return first_non_empty_line(string(sw["stdout"]));
}

public fn probe_darwin_sdk_status() -> string {
    let sdks = run_bash("swift sdk list 2>/dev/null || true");
    let sdk_s = string(sdks["stdout"]).trim();
    if sdk_s == "" or sdk_s.contains("No Swift SDKs") {
        return "";
    }
    return first_non_empty_line(sdk_s);
}

public fn usage() {
    println("AppStudio iOS Toolchain Manager (xtool " + XTOOL_VERSION + ")");
    println("");
    println("Usage: spid3r run studio.mt ios <subcommand>");
    println("");
    println("Subcommands:");
    println("  install-tools               Download & cache xtool AppImage into .studio-cache/xtool");
    println("  sdk-install <Xcode.xip>     Install Darwin iOS Swift SDK from Xcode.xip");
    println("  status                      Check xtool, WSL, Swift SDK, usbmuxd, and USB status");
    println("  setup [path/to/Xcode.xip]   Show/prepare interactive xtool setup command");
    println("  devices                     List connected iOS devices (and Windows usbipd)");
    println("  auth-status                 Show the cached Apple ID session (team + token expiry)");
    println("  auth                        Print the interactive Apple ID login command");
    println("  logout [--reset-2fa]        Drop the cached Apple ID token");
    println("  run <appdir>                Build, sign & install .ipa onto connected iPhone");
    println("  install <appdir>            Build, sign & install .ipa onto connected iPhone");
    println("  uninstall <appdir>          Uninstall app by bundleID from connected iPhone");
    println("  launch <appdir>             Launch installed app on connected iPhone");
    println("  help                        This message");
}

public fn cmd_install_tools() -> int {
    if fs.is_windows() and not has_wsl() {
        println("error: WSL2 is required on Windows to run xtool.");
        println("Install Ubuntu on WSL first:  wsl --install -d Ubuntu");
        return 1;
    }

    let arch_m = run_bash("uname -m");
    let arch = first_non_empty_line(string(arch_m["stdout"]));
    let url = if arch == "aarch64" or arch == "arm64" {
        XTOOL_URL_ARM64
    } else {
        XTOOL_URL_X64
    };

    let mdir = managed_dir();
    fs.ensure_dir(fs.toolchains_dir());
    fs.ensure_dir(fs.join_dir(fs.toolchains_dir(), "xtool"));
    fs.ensure_dir(mdir);

    let appimg = managed_appimage();
    let wdir = if fs.is_windows() {
        win_to_wsl_path(mdir)
    } else {
        fs.abs_path(mdir)
    };
    let wapp = if fs.is_windows() {
        win_to_wsl_path(appimg)
    } else {
        fs.abs_path(appimg)
    };

    let arch_key = if arch == "aarch64" or arch == "arm64" {
        "aarch64"
    } else {
        "x86_64"
    };
    let expected_sha = ex.catalog_sha256("xtool-ios", arch_key);

    if not file_exists(appimg) or file_size(appimg) < 1000000 {
        println("downloading xtool " + XTOOL_VERSION + " (" + arch + ") -> " + appimg);
        let dl = run_bash("curl -fL " + sh_quote(url) + " -o " + sh_quote(wapp));
        if int(dl["code"]) != 0 {
            ex.flush_child_output(dl);
            println("error: failed to download xtool " + XTOOL_VERSION);
            return 1;
        }
        if expected_sha != "" {
            if not ex.verify_sha256(
                appimg,
                expected_sha,
                "xtool " + XTOOL_VERSION + " (" + arch_key + ")"
            ) {
                let _rm = remove_file(appimg);
                return 1;
            }
            println("[ok] SHA-256 verified for downloaded xtool AppImage");
        }
    } else {
        println("using cached xtool AppImage: " + appimg);
        if expected_sha != "" {
            if not ex.verify_sha256(
                appimg,
                expected_sha,
                "cached xtool " + XTOOL_VERSION + " (" + arch_key + ")"
            ) {
                println("hint: delete " + appimg + " and re-run install-tools.");
                return 1;
            }
            println("[ok] SHA-256 verified for cached xtool AppImage");
        }
    }

    let apprun = managed_apprun();
    if not file_exists(apprun) {
        println("extracting AppImage for FUSE-free execution...");
        let ex_r = run_bash(
            "chmod +x " + sh_quote(wapp) + " && cd " + sh_quote(wdir) + " && ./xtool.AppImage --appimage-extract >/dev/null"
        );
        if int(ex_r["code"]) != 0 {
            ex.flush_child_output(ex_r);
            println("warning: --appimage-extract failed; will run via APPIMAGE_EXTRACT_AND_RUN=1");
        }
    }

    let st = probe_xtool_status();
    if st == "" {
        println("error: xtool installed in cache but failed --version probe.");
        return 1;
    }
    println("[ok] xtool ready: " + st);
    println("");
    return cmd_status();
}

public fn cmd_status() -> int {
    println("AppStudio iOS Toolchain Status");
    println("------------------------------");

    let win = fs.is_windows();
    if win {
        if has_wsl() {
            println("[ok] WSL2         available");
        } else {
            println("[x] WSL2          not found (run: wsl --install -d Ubuntu)");
            return 0;
        }
    }

    let xt = probe_xtool_status();
    if xt == "" {
        println("[!] xtool         not installed");
        println("    run: spid3r run studio.mt ios install-tools");
    } else {
        println("[ok] xtool        " + xt);
    }

    let sw_v = probe_swift_wsl_status();
    if sw_v == "" {
        println(
            "[!] swift (WSL)   not found (install via swiftly: https://www.swift.org/install/linux/)"
        );
    } else {
        println("[ok] swift (WSL)  " + sw_v);
        let sdk_v = probe_darwin_sdk_status();
        if sdk_v == "" {
            println("[!] Darwin SDK    not configured yet (run: spid3r run studio.mt ios setup)");
        } else {
            println("[ok] Swift SDKs   " + sdk_v);
        }
    }

    let um = run_bash("command -v usbmuxd || true");
    if first_non_empty_line(string(um["stdout"])) == "" {
        println(
            "[!] usbmuxd       not found in WSL (install: sudo apt install -y usbmuxd libimobiledevice-utils)"
        );
    } else {
        println("[ok] usbmuxd      " + first_non_empty_line(string(um["stdout"])));
    }

    if win {
        let uip = ex.probe_version("usbipd", ["--version"]);
        if uip == "" {
            println(
                "[!] usbipd (Win)  not found (install: winget install --exact dorssel.usbipd-win)"
            );
        } else {
            println("[ok] usbipd (Win) " + uip);
        }
    }
    return 0;
}

/// Human-readable command that runs the managed xtool binary in the same place
/// `ios run` uses it (WSL AppImage, PATH install, or native).
fn xtool_invocation() -> string {
    let xt = resolve_xtool_cmd();
    if xt == "native:xtool" {
        return "xtool";
    }
    if xt.starts_with("wsl-appimage:") {
        return "APPIMAGE_EXTRACT_AND_RUN=1 " + sh_quote(xt.slice(13, xt.len()));
    }
    if xt.starts_with("wsl:") {
        return sh_quote(xt.slice(4, xt.len()));
    }
    if xt.starts_with("local-appimage:") {
        return "APPIMAGE_EXTRACT_AND_RUN=1 " + sh_quote(xt.slice(15, xt.len()));
    }
    if xt.starts_with("local:") {
        return sh_quote(xt.slice(6, xt.len()));
    }
    return "";
}

/// `ios auth-status` — non-interactive read of the cached Apple ID session.
public fn cmd_auth_status() -> int {
    println("=== Apple Developer Services (xtool auth status) ===");
    let m = xtool_out(".", ["auth", "status"]);
    ex.flush_child_output(m);
    let raw = (string(m["stdout"]) + " " + string(m["stderr"])).lower();
    if raw.contains("logged in") and not raw.contains("logged out") {
        println("[ok] cached session found — check the Token expiry line above.");
        return 0;
    }
    println("[!] not signed in — run: spid3r run studio.mt ios auth");
    return 1;
}

/// `ios auth` — explain the interactive login. It must NOT be run through
/// exec_capture: xtool prompts for mode, Apple ID, password and 2FA, and a
/// captured pipe makes it wait forever (the classic "it just hangs" report).
public fn cmd_auth() -> int {
    let bin = xtool_invocation();
    if bin == "" {
        println("xtool is not installed yet. Run first:");
        println("  spid3r run studio.mt ios install-tools");
        return 1;
    }
    println("Apple ID login is interactive (login mode, Apple ID, password, 2FA, team choice),");
    println(
        "so it has to run in a live terminal — a captured pipe would hang on the first prompt."
    );
    if fs.is_windows() {
        println("  wsl -e bash -lc \"" + bin + " auth login\"");
    } else {
        println("  " + bin + " auth login");
    }
    println("");
    println("Control Panel equivalent: Setup -> Apple ID Signing -> Re-sign in Apple ID.");
    return 0;
}

/// `ios logout [--reset-2fa]` — drop the cached Apple ID token.
public fn cmd_logout(rest: list) -> int {
    let args = ["auth", "logout"];
    for r in rest {
        if string(r) == "--reset-2fa" or string(r) == "-r" {
            args.push("--reset-2fa");
        }
    }
    return run_xtool(".", args);
}

public fn cmd_devices() -> int {
    if fs.is_windows() {
        let u = exec_capture("usbipd", ["list"], null);
        if u.is_ok() and int(u.unwrap()["code"]) == 0 {
            println("=== Windows USB Devices (usbipd list) ===");
            ex.flush_child_output(u.unwrap());
            println("");
        }
    }
    println("=== Connected iOS Devices (xtool devices) ===");
    let xt = resolve_xtool_cmd();
    if xt != "" and xt != "native:xtool" {
        let sock = run_bash("test -S /var/run/usbmuxd && echo ok || true");
        if first_non_empty_line(string(sock["stdout"])) != "ok" {
            if fs.is_windows() {
                println(
                    "usbmuxd daemon is not running in WSL yet. Start it with: wsl -u root usbmuxd"
                );
            } else {
                println("usbmuxd daemon is not running yet. Start it with: sudo usbmuxd");
            }
            return 0;
        }
    }
    return run_xtool(".", ["devices"]);
}

public fn cmd_setup(rest: list) -> int {
    let xt = resolve_xtool_cmd();
    if xt == "" {
        println("xtool is not installed yet. Run first:");
        println("  spid3r run studio.mt ios install-tools");
        return 1;
    }
    let prefix_env = "";
    let raw_bin = managed_apprun();
    if xt == "native:xtool" {
        raw_bin = "xtool";
    } elif xt.starts_with("wsl:") {
        raw_bin = xt.slice(4, xt.len());
    } elif xt.starts_with("wsl-appimage:") {
        prefix_env = "APPIMAGE_EXTRACT_AND_RUN=1 ";
        raw_bin = xt.slice(13, xt.len());
    } elif xt.starts_with("local:") {
        let lp = xt.slice(6, xt.len());
        raw_bin = if fs.is_windows() {
            win_to_wsl_path(lp)
        } else {
            lp
        };
    } elif xt.starts_with("local-appimage:") {
        prefix_env = "APPIMAGE_EXTRACT_AND_RUN=1 ";
        let la = xt.slice(15, xt.len());
        raw_bin = if fs.is_windows() {
            win_to_wsl_path(la)
        } else {
            la
        };
    }
    let bin = prefix_env + (if raw_bin.contains(" ") {
        sh_quote(raw_bin)
    } else {
        raw_bin
    });
    println("Interactive Apple ID + Xcode.xip setup must run in a live terminal prompt.");
    if fs.is_windows() {
        println("Run inside WSL Ubuntu:");
        if rest.len() > 0 and string(rest[0]).trim() != "" {
            println("  Xcode.xip WSL path: " + win_to_wsl_path(string(rest[0])));
        } else {
            println("  (Download Xcode.xip from https://developer.apple.com/download/all/?q=Xcode)");
        }
        println("  wsl -e bash -lc " + sh_quote(bin + " setup"));
    } else {
        println("Run in your shell:");
        println("  " + bin + " setup");
    }
    return 0;
}

fn ios_pkg_dir(appdir: string) -> string {
    let clean = fs.trim_slash(appdir);
    let name = man.app_name_of(clean);
    let swift_name = fs.sanitize_swift_ident(name);
    return fs.join_dir(clean, "build/ios/" + swift_name);
}

public fn cmd_sdk_install(rest: list) -> int {
    if rest.len() == 0 or string(rest[0]).trim() == "" {
        println("error: ios sdk-install requires <path/to/Xcode.xip>");
        return 2;
    }
    let raw_p = string(rest[0]).trim();
    if not file_exists(raw_p) and not is_dir(raw_p) {
        println("error: path not found: " + raw_p);
        return 2;
    }
    let wpath = if fs.is_windows() {
        win_to_wsl_path(raw_p)
    } else {
        fs.abs_path(raw_p)
    };
    println("installing Darwin SDK from " + raw_p + "...");
    let rc = run_xtool(".", ["sdk", "install", wpath]);
    if rc == 0 {
        let sdk_v = probe_darwin_sdk_status();
        if sdk_v != "" {
            println("[ok] Swift SDK ready: " + sdk_v);
        }
    }
    return rc;
}

/// Troubleshooting block printed when signing/provisioning fails.
/// `xtool dev build --sign` never runs the device phase, so the phone is not
/// registered with the team; only the full `xtool dev` flow detects, registers,
/// provisions, signs and installs in one pass.
fn print_ios_sign_hint(pkg: string) {
    println("");
    println("hint: [Provisioning] failed — Apple found no enabled device on the signing team.");
    println("      `xtool dev build --sign` skips device registration; the full flow does it.");
    println("      Run the full flow inside the generated package:");
    println("        cd " + pkg);
    println("        xtool dev");
    println("      If it still fails:");
    println("        - xtool auth           re-pick the team that owns this iPhone");
    println("        - add/enable the UDID at developer.apple.com -> Certificates,");
    println("          Identifiers & Profiles -> Devices");
    println("        - rm -rf ~/.xtool      clear the cached profile, then retry");
}

/// Number of devices usbmuxd inside WSL can currently see.
fn usbmuxd_device_count() -> int {
    let m = run_bash("idevice_id -l 2>/dev/null || true");
    if int(m["code"]) != 0 {
        return 0;
    }
    let n = 0;
    for row in string(m["stdout"]).split("\n") {
        if string(row).trim() != "" {
            n += 1;
        }
    }
    return n;
}

fn restart_usbmuxd() {
    if not fs.is_windows() {
        return;
    }
    exec_capture("wsl", ["-u", "root", "killall", "usbmuxd"], null);
    sleep_ms(800);
    exec_capture("wsl", ["-u", "root", "usbmuxd"], null);
    sleep_ms(1800);
}

/// BUSID of the first Apple mobile device shown by `usbipd list`, or "".
/// Attachments silently drop when the WSL VM idles out and restarts, so the
/// installer re-attaches by itself instead of asking the user to do it.
fn detect_apple_busid_win() -> string {
    if not fs.is_windows() {
        return "";
    }
    let uip_exe = "C:/Program Files/usbipd-win/usbipd.exe";
    let cmd_u = if file_exists(uip_exe) {
        uip_exe
    } else {
        "usbipd"
    };
    let ul = exec_capture(cmd_u, ["list"], null);
    if ul.is_err() {
        return "";
    }
    let m = ul.unwrap();
    let out = string(m["stdout"]) + "\n" + string(m["stderr"]);
    let busid = "";
    let in_conn = true;
    for row in out.split("\n") {
        let r = string(row).trim();
        if r.starts_with("Connected:") {
            in_conn = true;
            continue;
        }
        if r.starts_with("Persisted:") {
            in_conn = false;
            continue;
        }
        if in_conn and (r.contains("05ac:") or r.contains("Apple Mobile Device")) {
            let cols = r.split(" ");
            if cols.len() > 0 {
                busid = string(cols[0]).trim();
            }
            break;
        }
    }
    return busid;
}

/// Self-heal: if usbmuxd lists no device, re-attach the iPhone to WSL and
/// restart the daemon before giving up. Returns true when a device is visible.
fn ensure_ios_device_attached() -> bool {
    if usbmuxd_device_count() > 0 {
        return true;
    }
    let bid = detect_apple_busid_win();
    if bid == "" {
        return false;
    }
    println("no device visible to usbmuxd — re-attaching the iPhone (" + bid + ") to WSL...");
    let uip_exe = "C:/Program Files/usbipd-win/usbipd.exe";
    let cmd_u = if file_exists(uip_exe) {
        uip_exe
    } else {
        "usbipd"
    };
    exec_capture(cmd_u, ["attach", "--wsl", "--busid", bid], null);
    sleep_ms(1500);
    restart_usbmuxd();
    return usbmuxd_device_count() > 0;
}

/// UDID of the visible device, for the registered-device marker (best effort).
fn ios_udid_marker() -> string {
    let m = run_bash("idevice_id -l 2>/dev/null || true");
    return first_non_empty_line(string(m["stdout"]));
}

/// Best-effort pairing: makes the phone raise its "Trust this computer?" prompt
/// now, while we are still before the build, instead of failing mid-deploy.
/// Returns false only when the device is definitely not usable.
fn ensure_ios_device_ready() -> bool {
    let sock = run_bash("test -S /var/run/usbmuxd && echo ok || true");
    if first_non_empty_line(string(sock["stdout"])) != "ok" {
        println("starting usbmuxd...");
        if fs.is_windows() {
            exec_capture("wsl", ["-u", "root", "usbmuxd"], null);
        } else {
            exec_capture("usbmuxd", [], null);
        }
        sleep_ms(1500);
    }
    if usbmuxd_device_count() == 0 {
        // usbmuxd may have started before the phone was attached; restarting it
        // forces a rescan of the USB bus.
        println("no device visible to usbmuxd — restarting it and re-scanning...");
        restart_usbmuxd();
    }
    if not ensure_ios_device_attached() {
        println("");
        println(
            "error: no iPhone is visible to usbmuxd inside WSL, and no Apple USB device is shared."
        );
        println("  1. plug the iPhone in via USB and unlock it");
        println("  2. share it once (Admin PowerShell):");
        println("       usbipd bind --busid <BUSID> --force");
        println("  3. or press Attach iPhone USB on the Setup page, then try again");
        return false;
    }
    // Fast path: `idevicepair validate` succeeds only when the phone is paired
    // AND trusted. When it is — the normal case after a first successful pair —
    // this returns in a couple of seconds and never shows a prompt.
    let v = run_bash("timeout 15 idevicepair validate 2>&1");
    ex.flush_child_output(v);
    if int(v["code"]) == 0 {
        println("[ok] iPhone pairing validated.");
        return true;
    }
    // The dialog only shows while the iPhone is unlocked, and a single attempt
    // gives up in ~2s — faster than a human can unlock a phone — so retry ~30s.
    println("unlock the iPhone and watch for \"Trust This Computer?\" — tap Trust...");
    let tries = 8;
    let i = 1;
    let lower = "";
    let saw_lockdown_drop = false;
    while i <= tries {
        let p = run_bash("timeout 15 idevicepair pair 2>&1 || true");
        let out = string(p["stdout"]) + " " + string(p["stderr"]);
        lower = out.lower();
        if lower.contains("paired with device") {
            println("[ok] paired with the iPhone.");
            return true;
        }
        if lower.contains("already paired") {
            println("[ok] the iPhone is already paired with this computer.");
            return true;
        }
        if lower.contains("no device found") or lower.contains("no device attached") {
            break;
        }
        if lower.contains("could not connect to lockdownd") {
            saw_lockdown_drop = true;
        }
        if i == 1 {
            println("  waiting for you to tap Trust on the iPhone... (unlock the screen first)");
        } else {
            println("  still waiting for Trust... attempt " + string(i) + "/" + string(tries));
        }
        sleep_ms(3500);
        i += 1;
    }
    println("");
    if saw_lockdown_drop {
        // Pairing exists but the connection itself died — this is iOS cutting
        // USB data on lock, not an untrusted device.
        print_ios_usb_accessories_hint();
        return false;
    }
    println("error: the iPhone has not granted trust to this computer.");
    println("  unlock the iPhone, then tap \"Trust\" on the");
    println("  \"Trust This Computer?\" dialog and enter the passcode.");
    println("  If no dialog ever appears, unplug the cable, unlock the phone, plug it back in.");
    println("  Verify pairing with:  wsl -e bash -lc \"idevicepair pair\"");
    return false;
}

/// True when the xtool output points at a lockdown/usbmuxd trust problem rather
/// than a build or provisioning problem.
fn looks_like_trust_failure(out: string) -> bool {
    let lower = string(out).lower();
    return lower.contains("muxerror") or lower.contains("lockdownd handshake")
    or lower.contains("not trusted") or lower.contains("trust this computer")
    or lower.contains("could not connect to lockdownd");
}

/// True when the xtool output points at a missing/expired Apple ID session
/// rather than a build, device, or provisioning problem. A stale token makes
/// xtool drop back to its interactive login prompts, which cannot be answered
/// from a captured pipe — so this is the "it just sits there" failure mode.
fn looks_like_auth_failure(out: string) -> bool {
    let lower = string(out).lower();
    return lower.contains("please log in with `xtool auth`")
    or lower.contains("select login mode") or lower.contains("mode selection is required")
    or lower.contains("no development teams found") or lower.contains("password cannot be empty")
    or lower.contains("logged out");
}

fn print_ios_auth_hint() {
    println("");
    println("hint: xtool has no usable Apple ID session — auth, not a build error.");
    println("  An expired token still reports \"Logged in.\", so re-authenticate explicitly:");
    println("    xtool auth login      Apple ID -> password -> 2FA -> pick your team");
    println("    xtool auth status     expect: Logged in. + Team ID + Token expiry");
    println("    xtool auth logout     sign out (add --reset-2fa if login keeps failing)");
    println("  Then re-run the install. In the Control Panel: Setup -> Re-sign in Apple ID.");
    println("");
}

/// iOS cuts USB data connections when the screen is locked unless "USB
/// Accessories" is allowed — which produces exactly "Could not connect to
/// lockdownd" from a device that validated fine seconds earlier.
fn print_ios_usb_accessories_hint() {
    println("");
    println("hint: the phone dropped its USB data connection mid-run.");
    println("  iOS does this when the screen locks and \"USB Accessories\" is off.");
    println("  1. Settings -> Face ID & Passcode -> (passcode) -> Allow Access When Locked");
    println("     -> turn ON \"USB Accessories\"");
    println("  2. Settings -> Display & Brightness -> Auto-Lock -> set to \"Never\" for the install");
    println("  3. keep the iPhone unlocked while the build and install run");
    println("  Your pairing is fine — nothing needs to be re-paired.");
    println("");
}

fn print_ios_trust_hint(pkg: string) {
    println("");
    println("hint: the phone refused the connection — a device prompt, not a build error.");
    println("  1. unlock the iPhone and keep the screen on");
    println("  2. tap \"Trust\" on the \"Trust This Computer?\" dialog, then enter the passcode");
    println("  3. Settings -> Face ID & Passcode -> Allow Access When Locked -> turn ON");
    println("     \"USB Accessories\" — iOS cuts USB data while the screen is locked otherwise");
    println("  4. if no dialog appears, restart the daemon and re-pair:");
    println("       wsl -u root killall usbmuxd && wsl -u root usbmuxd");
    println("       wsl -e bash -lc \"idevicepair pair\"      (then accept the prompt)");
    println("  5. re-run the install:");
    println("        cd " + pkg);
    println("        xtool dev");
    println("");
}

public fn cmd_ios_run(appdir: string, build_ios_fn) -> int {
    let clean = fs.trim_slash(appdir);
    let rc = build_ios_fn();
    if rc != 0 {
        return rc;
    }
    let pkg = ios_pkg_dir(clean);
    if not is_dir(pkg) {
        println("error: expected iOS package not found at " + pkg);
        return 1;
    }
    if fs.is_windows() {
        let name = man.app_name_of(clean);
        let swift_name = fs.sanitize_swift_ident(name);
        let installer = fs.join_dir(
            fs.abs_path(fs.fw_root()),
            "core/tools/ios_install_ipa.py"
        );
        // Full `xtool dev` is the only path that registers the device with the
        // Apple ID before creating the provisioning profile. Fail before the
        // build when the phone is not visible or has not granted trust — those
        // are device prompts, not compiler problems.
        if not ensure_ios_device_ready() {
            return 1;
        }
        println("building, provisioning & installing " + swift_name + " via xtool dev...");
        // The first-run reassurance is only shown once: after a successful
        // `xtool dev`, a marker records that the device is registered with the
        // Apple ID team, so the note does not confuse later runs.
        let marker = fs.join_dir(fs.toolchains_dir(), "xtool/device_registered.txt");
        if not file_exists(marker) {
            println("  (first run: registers this iPhone with your Apple ID — one time only)");
        }
        // `xtool dev` uploads the .ipa with 1 MB AFC writes, which stall/fail over
        // usbip-in-WSL ("AFC Write error: 30", hang after [Connecting] 100%). So the
        // default path signs an .ipa and installs it with the paced 16 KB uploader.
        // `xtool dev` is only used once, to register the iPhone with the Apple ID.
        let ipa_first = fs.join_dir(fs.abs_path(pkg), "xtool/" + swift_name + ".ipa");
        if file_exists(ipa_first) {
            let _rm_first = remove_file(ipa_first);
        }
        let b0 = xtool_out(pkg, ["dev", "build", "--sign", "--ipa"]);
        ex.flush_child_output(b0);
        if (int(b0["code"]) != 0 or not file_exists(ipa_first)) and not file_exists(marker) {
            println("  (registering this iPhone with your Apple ID via xtool dev — one time only)");
            let d1 = xtool_out(pkg, ["dev"]);
            ex.flush_child_output(d1);
            if int(d1["code"]) == 0 {
                println("done: installed on iPhone.");
                return 0;
            }
            if looks_like_trust_failure(
                string(d1["stdout"]) + " " + string(d1["stderr"])
            ) {
                print_ios_trust_hint(pkg);
                return 1;
            }
            if looks_like_auth_failure(string(d1["stdout"]) + " " + string(d1["stderr"])) {
                print_ios_auth_hint();
                return 1;
            }
            let b0r = xtool_out(pkg, ["dev", "build", "--sign", "--ipa"]);
            ex.flush_child_output(b0r);
        }
        if file_exists(ipa_first) and file_exists(installer) {
            let _wm0 = write_file(marker, "registered");
            if not ensure_ios_device_ready() {
                println(
                    "signed .ipa ready at " + ipa_first + " — install it once the phone is trusted."
                );
                return 1;
            }
            let inst0 = run_bash(
                "python3 " + sh_quote(win_to_wsl_path(installer)) + " " + sh_quote(win_to_wsl_path(ipa_first))
            );
            ex.flush_child_output(inst0);
            if int(inst0["code"]) == 0 {
                println("done: installed on iPhone.");
                return 0;
            }
            if looks_like_trust_failure(
                string(inst0["stdout"]) + " " + string(inst0["stderr"])
            ) {
                print_ios_trust_hint(pkg);
            }
            return int(inst0["code"]);
        }
        println("xtool could not produce a signed .ipa — retrying...");
        let ipa = fs.join_dir(fs.abs_path(pkg), "xtool/" + swift_name + ".ipa");
        // Drop any previous .ipa so a failed re-sign can never install a stale binary.
        if file_exists(ipa) {
            let _rm_old_ipa = remove_file(ipa);
        }
        let b1 = xtool_out(pkg, ["dev", "build", "--sign", "--ipa"]);
        ex.flush_child_output(b1);
        if int(b1["code"]) != 0 {
            print_ios_sign_hint(pkg);
            return int(b1["code"]);
        }
        if file_exists(ipa) and file_exists(installer) {
            if not ensure_ios_device_ready() {
                println("signed .ipa ready at " + ipa + " — install it once the phone is trusted.");
                return 1;
            }
            let inst_r = run_bash(
                "python3 " + sh_quote(win_to_wsl_path(installer)) + " " + sh_quote(win_to_wsl_path(ipa))
            );
            ex.flush_child_output(inst_r);
            let irc = int(inst_r["code"]);
            if irc != 0 and looks_like_trust_failure(
                string(inst_r["stdout"]) + " " + string(inst_r["stderr"])
            ) {
                print_ios_trust_hint(pkg);
            }
            return irc;
        }
        print_ios_sign_hint(pkg);
        return 1;
    }
    println("deploying " + man.app_name_of(clean) + " to connected iPhone via xtool dev...");
    let d2 = xtool_out(pkg, ["dev"]);
    ex.flush_child_output(d2);
    let drc2 = int(d2["code"]);
    if drc2 != 0 {
        if looks_like_trust_failure(string(d2["stdout"]) + " " + string(d2["stderr"])) {
            print_ios_trust_hint(pkg);
        } else {
            print_ios_sign_hint(pkg);
        }
    }
    return drc2;
}

public fn cmd_ios(rest: list, build_ios_fn_for_dir) -> int {
    if rest.len() == 0 {
        usage();
        return 0;
    }
    let sub = string(rest[0]);
    let sub_rest = [];
    let i = 1;
    while i < rest.len() {
        sub_rest.push(rest[i]);
        i += 1;
    }

    if sub == "help" or sub == "--help" or sub == "-h" {
        usage();
        return 0;
    }
    if sub == "install-tools" {
        return cmd_install_tools();
    }
    if sub == "sdk-install" {
        return cmd_sdk_install(sub_rest);
    }
    if sub == "status" {
        return cmd_status();
    }
    if sub == "devices" {
        return cmd_devices();
    }
    if sub == "auth" or sub == "login" {
        return cmd_auth();
    }
    if sub == "auth-status" {
        return cmd_auth_status();
    }
    if sub == "logout" {
        return cmd_logout(sub_rest);
    }
    if sub == "setup" {
        return cmd_setup(sub_rest);
    }
    if sub == "run" or sub == "dev" {
        if sub_rest.len() == 0 {
            println("error: ios " + sub + " requires <appdir>");
            return 2;
        }
        let ad = string(sub_rest[0]);
        return cmd_ios_run(ad, () => build_ios_fn_for_dir(ad));
    }
    if sub == "install" {
        if sub_rest.len() == 0 {
            println("error: ios install requires <appdir>");
            return 2;
        }
        let ad = string(sub_rest[0]);
        return cmd_ios_run(ad, () => build_ios_fn_for_dir(ad));
    }
    if sub == "uninstall" or sub == "launch" {
        if sub_rest.len() == 0 {
            println("error: ios " + sub + " requires <appdir>");
            return 2;
        }
        let ad = string(sub_rest[0]);
        let bid = man.app_bundle_id_of(fs.trim_slash(ad));
        return run_xtool(".", [sub, bid]);
    }

    println("error: unknown ios subcommand '" + sub + "'");
    usage();
    return 2;
}
