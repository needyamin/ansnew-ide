// cli/Toolchain.mt
// Managed toolchain commands driven by packages/catalog.json (checksum-pinned where applicable).
//   studio toolchain list              Show catalog entries and their install state
//   studio toolchain install <id>      Install a toolchain into <sdk_home>/toolchains/
//   studio toolchain remove <id>       Remove an installed copy
// Installs land in the per-user SDK home — never inside the repo or a user app.

import "Fs" as fs;
import "Exec" as ex;
import "IosToolchain" as ios_tc;

fn pad(s: string, width: int) -> string {
    let t = string(s);
    while t.len() < width {
        t += " ";
    }
    return t;
}

fn catalog_packages() -> list {
    let cat = ex.read_catalog();
    if not cat.has("packages") or type_of(cat["packages"]) != "list" {
        return [];
    }
    return cat["packages"];
}

fn entry_id(e: map) -> string {
    if e.has("id") {
        return string(e["id"]);
    }
    return "";
}

fn find_entry(id: string) -> map {
    for e in catalog_packages() {
        if type_of(e) == "map" and entry_id(e) == id {
            return e;
        }
    }
    return {
    };
}

/// Install location for a catalog entry (catalog targetDir is SDK-home relative).
fn target_dir(e: map) -> string {
    if e.has("targetDir") {
        return fs.join_dir(fs.sdk_home(), fs.trim_slash(string(e["targetDir"])));
    }
    return fs.join_dir(fs.toolchains_dir(), entry_id(e));
}

fn count_files(dir: string) -> int {
    let ld = list_dir(dir);
    if ld.is_err() {
        return 0;
    }
    let n = 0;
    for item in ld.unwrap() {
        let p = fs.join_dir(dir, string(item));
        if is_dir(p) {
            n += count_files(p);
        } elif is_file(p) {
            n += 1;
        }
    }
    return n;
}

fn has_xip(dir: string) -> bool {
    let ld = list_dir(dir);
    if ld.is_err() {
        return false;
    }
    for item in ld.unwrap() {
        if string(item).ends_with(".xip") {
            return true;
        }
    }
    return false;
}

fn winget_probe_cmd(id: string) -> string {
    if id == "openjdk-17" {
        return "java";
    }
    if id == "gradle-build" {
        return "gradle";
    }
    if id == "android-platform-tools" {
        return "adb";
    }
    if id == "usbipd-win" {
        return "usbipd";
    }
    return "";
}

/// Human-readable install state for a catalog entry.
fn install_state(e: map) -> string {
    let id = entry_id(e);
    if e.has("packageId") {
        let cmd = winget_probe_cmd(id);
        if cmd == "" {
            return "manual";
        }
        let args_l = if cmd == "java" {
            ["-version"]
        } else {
            ["--version"]
        };
        if ex.probe_version(cmd, args_l) != "" {
            return "installed";
        }
        return "missing";
    }
    let tgt = target_dir(e);
    if id == "spid3r-wasm-runtime" {
        if count_files(tgt) >= 2 {
            return "cached";
        }
        return "on-demand";
    }
    if id == "xtool-ios" {
        if file_exists(fs.join_dir(tgt, "xtool.AppImage")) or file_exists(fs.join_dir(tgt, "squashfs-root/AppRun")) {
            return "cached";
        }
        return "missing";
    }
    if id == "darwin-ios-sdk" {
        if has_xip(tgt) {
            return "cached";
        }
        return "external";
    }
    if is_dir(tgt) {
        return "cached";
    }
    return "missing";
}

fn cmd_list() -> int {
    let pkgs = catalog_packages();
    if pkgs.len() == 0 {
        println(
            "error: cannot read packages/catalog.json (run from the SDK root or set APPSTUDIO_HOME)"
        );
        return 1;
    }
    println("AppStudio SDK home: " + fs.sdk_home());
    println("");
    println("MANAGED TOOLCHAINS");
    for e in pkgs {
        if type_of(e) != "map" or not e.has("id") {
            continue;
        }
        let id = entry_id(e);
        let name = if e.has("name") {
            string(e["name"])
        } else {
            id
        };
        let cat = if e.has("category") {
            string(e["category"])
        } else {
            "-"
        };
        let req = if e.has("requiredFor") {
            string(e["requiredFor"])
        } else {
            ""
        };
        let st = install_state(e);
        println("  " + pad(id, 24) + pad(cat, 14) + pad(st, 12) + name);
        if req != "" {
            println("      required for: " + req);
        }
        if st == "missing" {
            println("      install: studio toolchain install " + id);
        }
    }
    return 0;
}

/// Warm the WASM runtime cache (extracts spid3r.js/wasm via a scratch bundle).
fn warm_wasm_runtime() -> int {
    let tmp = fs.join_dir(fs.sdk_home(), "cache/_wasm_" + string(unix_time()));
    let dir = ex.wasm_runtime_assets(tmp);
    if dir != "" {
        if is_dir(tmp) {
            dir_remove(tmp);
        }
        println("[ok] WASM runtime cached at " + dir);
        return 0;
    }
    if is_dir(tmp) {
        dir_remove(tmp);
    }
    println("error: could not extract the WASM runtime (is spid3r on PATH?)");
    return 1;
}

fn install_winget(e: map) -> int {
    let id = entry_id(e);
    let pid = string(e["packageId"]);
    if not fs.is_windows() {
        println(
            "'" + id + "' is a Windows winget package; install it with your platform package manager."
        );
        return 0;
    }
    println("installing " + id + " via winget (" + pid + ")...");
    let r = exec_capture(
        "winget",
        ["install",
        "--exact",
        "--accept-package-agreements",
        "--accept-source-agreements",
        pid],
        null
    );
    if r.is_err() or int(r.unwrap()["code"]) != 0 {
        if r.is_ok() {
            ex.flush_child_output(r.unwrap());
        }
        println("error: winget install failed for " + pid);
        return 1;
    }
    println("[ok] " + id + " installed. Open a new terminal so PATH updates take effect.");
    return 0;
}

fn cmd_install_pkg(id: string) -> int {
    let e = find_entry(id);
    if type_of(e) != "map" {
        println("error: unknown toolchain id '" + id + "' (see: studio toolchain list)");
        return 2;
    }
    if e.has("packageId") {
        return install_winget(e);
    }
    if id == "xtool-ios" {
        println("installing xtool via the iOS toolchain manager...");
        return ios_tc.cmd_ios(["install-tools"], (_ad) => 0);
    }
    if id == "spid3r-wasm-runtime" {
        return warm_wasm_runtime();
    }
    if id == "darwin-ios-sdk" {
        println("The Darwin iOS SDK ships as an Apple-licensed Xcode.xip (manual download).");
        println("  1. download from https://developer.apple.com/download/all/?q=Xcode");
        println(
            "  2. place it in " + fs.join_dir(fs.toolchains_dir(), "installers") + " (or anywhere)"
        );
        println("  3. run: studio ios sdk-install <path/to/Xcode.xip>");
        return 0;
    }
    println("error: no installer available for '" + id + "'");
    return 2;
}

fn cmd_remove_pkg(id: string) -> int {
    let e = find_entry(id);
    if type_of(e) != "map" {
        println("error: unknown toolchain id '" + id + "' (see: studio toolchain list)");
        return 2;
    }
    if e.has("packageId") {
        println(
            "'" + id + "' was installed via winget — remove with: winget uninstall " + string(e["packageId"])
        );
        return 0;
    }
    let tgt = target_dir(e);
    if not is_dir(tgt) {
        println("'" + id + "' is not installed at " + tgt);
        return 0;
    }
    dir_remove(tgt);
    println("removed " + tgt);
    return 0;
}

public fn cmd_toolchain(rest: list) -> int {
    fs.migrate_legacy_downloads();
    let action = if rest.len() > 0 {
        string(rest[0])
    } else {
        "list"
    };
    if action == "list" {
        return cmd_list();
    }
    if action == "install" {
        if rest.len() < 2 {
            println("error: toolchain install requires a package id (see: studio toolchain list)");
            return 2;
        }
        return cmd_install_pkg(string(rest[1]));
    }
    if action == "remove" {
        if rest.len() < 2 {
            println("error: toolchain remove requires a package id (see: studio toolchain list)");
            return 2;
        }
        return cmd_remove_pkg(string(rest[1]));
    }
    println("error: unknown toolchain action '" + action + "' (list | install | remove)");
    return 2;
}
