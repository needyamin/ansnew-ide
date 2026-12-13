// gui/models/StudioModel.mt
// MVC Model layer for Spid3r Studio Control Panel: manages A-Z directory inventory,
// active project metadata, source file discovery, notifications, updates, and docs.

import "studio/State" as state;
import "gui/Jobs" as jobs;
import "core/Plugins" as plugins;
import "core/Version" as ver_info;
import "Fs" as fs;

public const STUDIO_VERSION = ver_info.STUDIO_VERSION;
public const SPID3R_TARGET_VER = ver_info.SPID3R_TARGET_VERSION;

/// Create the 3-layer layout: SDK source dirs in the repo, toolchain/cache dirs in the SDK home.
public fn init_architecture_dirs() {
    fs.ensure_studio_dirs();
}

fn count_dir_files(dir: string) -> int {
    let ld = list_dir(dir);
    if ld.is_err() {
        return 0;
    }
    let total = 0;
    for item in ld.unwrap() {
        let name = string(item);
        if name == ".git" or name == "build" or name == "dist" or name.starts_with("_test_") {
            continue;
        }
        let p = jobs.join_dir(dir, name);
        if is_dir(p) {
            total += count_dir_files(p);
        } elif is_file(p) {
            total += 1;
        }
    }
    return total;
}

/// Summary of the 3-layer architecture: repo SDK source tiers + per-user SDK home.
public fn architecture_tiers() -> list {
    let fw_n = count_dir_files("frameworks");
    let core_n = count_dir_files("core");
    let pkg_n = count_dir_files("packages");
    let docs_n = count_dir_files("docs");
    let ex_n = count_dir_files("examples");
    let home_n = count_dir_files(fs.toolchains_dir());
    return [
    {
        "id": "frameworks",
        "title": "1. Frameworks & SDKs",
        "path": "frameworks/ (studio, targets, templates)",
        "count": fw_n,
        "summary": "Core UI components, Router, State, Theme, and 6-OS platform templates",
        "nav": "Build",
    }
    ,
    {
        "id": "core",
        "title": "2. Core Engine & CLI",
        "path": "core/ (cli, gui, tools, tests, engine)",
        "count": core_n,
        "summary": "Diagnostics, Recovery, Plugins, FlatKit bundler & Control Panel QA",
        "nav": "Setup",
    }
    ,
    {
        "id": "packages",
        "title": "3. Toolchain Catalog",
        "path": "packages/ (catalog.json + SHA-256 sidecars)",
        "count": pkg_n,
        "summary": "Checksum-pinned catalog driving on-demand toolchain installs",
        "nav": "Setup",
    }
    ,
    {
        "id": "docs",
        "title": "4. Documentation",
        "path": "docs/ (guides, tutorials, references, logs)",
        "count": docs_n,
        "summary": "documentation.html, guides, .mt tutorials, build logs & QA reports",
        "nav": "Setup",
    }
    ,
    {
        "id": "examples",
        "title": "5. Example Apps",
        "path": "examples/ (demo showcase)",
        "count": ex_n,
        "summary": "Canonical MVC demo app; user apps are created anywhere via studio new",
        "nav": "Projects",
    }
    ,
    {
        "id": "sdk-home",
        "title": "6. SDK Home (per-user)",
        "path": fs.toolchains_dir(),
        "count": home_n,
        "summary": "Installed toolchains (xtool, wasm runtime) & caches — kept outside the repo",
        "nav": "Setup",
    }
    ,
    ];
}

fn collect_source_files(dir: string, out: list) {
    let ld = list_dir(dir);
    if ld.is_err() {
        return;
    }
    for item in ld.unwrap() {
        let name = string(item);
        let p = jobs.join_dir(dir, name);
        if is_dir(p) {
            if name == "build" or name == "dist" or name == ".git" or name == "storage" or name == "vendor" {
                continue;
            }
            collect_source_files(p, out);
        } elif is_file(p) {
            if name.ends_with(".mt") or name == "studio.json" or name.ends_with(".toml") or name.ends_with(".md") or name.ends_with(".html") {
                out.push(p);
            }
        }
    }
}

public fn project_source_files(appdir: string) -> list {
    let clean = jobs.trim_slash(appdir);
    let files = [];
    collect_source_files(clean, files);
    files.sort();
    return files;
}

/// Notifications queue (newest first, capped at 25 items).
public fn push_notification(level: string, title: string, detail: string) {
    let existing = state.get_list("notifications");
    let next = [
    {
        "level": level,
        "title": title,
        "detail": detail,
    }
    ,
    ];
    let i = 0;
    while i < existing.len() and next.len() < 25 {
        next.push(existing[i]);
        i += 1;
    }
    state.set("notifications", next);
}

public fn clear_notifications() {
    state.set("notifications", []);
}

/// Check if project's vendor/studio is outdated compared to root studio/.
public fn check_vendor_update_status(appdir: string) -> map {
    let clean = jobs.trim_slash(appdir);
    let vdir = jobs.join_dir(clean, "vendor/studio");
    if not is_dir(vdir) {
        return {
            "mode": "linked",
            "needs_update": false,
            "detail": "Uses live root studio/ framework directly (always up to date)",
        };
    }
    let ld = list_dir("frameworks/studio");
    if ld.is_err() {
        return {
            "mode": "vendored",
            "needs_update": false,
            "detail": "Vendored runtime present",
        };
    }
    let outdated = 0;
    let total = 0;
    for item in ld.unwrap() {
        let fname = string(item);
        if fname.ends_with(".mt") {
            total += 1;
            let src_p = jobs.join_dir("frameworks/studio", fname);
            let dst_p = jobs.join_dir(vdir, fname);
            if not file_exists(dst_p) or file_size(src_p) != file_size(dst_p) {
                outdated += 1;
            }
        }
    }
    let detail_s = "All " + string(total) + " vendored studio/ modules match v" + STUDIO_VERSION;
    if outdated > 0 {
        detail_s = string(outdated) + " of " + string(total) + " vendored studio/ module(s) differ from core framework";
    }
    return {
        "mode": "vendored",
        "needs_update": outdated > 0,
        "outdated_count": outdated,
        "total_count": total,
        "detail": detail_s,
    };
}

/// Inspect managed toolchains in the per-user SDK home for cached packages and installers.
public fn downloads_inventory() -> list {
    let items = [];
    let xtool_dl = fs.join_dir(fs.toolchains_dir(), "xtool/1.24.0/xtool.AppImage");
    let has_xtool = file_exists(xtool_dl);
    let xtool_p = if has_xtool {
        xtool_dl
    } else {
        fs.join_dir(fs.toolchains_dir(), "xtool/1.24.0/")
    };
    let xt_status = if has_xtool {
        "cached"
    } else {
        "missing"
    };
    let xt_lbl = if has_xtool {
        "Verify xtool"
    } else {
        "Download xtool 1.24.0"
    };
    items.push({
        "id": "xtool",
        "name": "xtool 1.24.0 AppImage & SquashFS",
        "category": "iOS Toolchain",
        "path": xtool_p,
        "status": xt_status,
        "action": "install_xtool",
        "action_label": xt_lbl,
    });

    let wasm_dl = fs.join_dir(fs.toolchains_dir(), "wasm-runtime");
    let dl_count = count_dir_files(wasm_dl);
    let has_wasm = dl_count >= 2;
    let wasm_st = if has_wasm {
        "cached"
    } else {
        "on-demand"
    };
    let wasm_lbl = if has_wasm {
        "Refresh WASM Cache"
    } else {
        "Extract WASM Runtime"
    };
    items.push({
        "id": "wasm-runtime",
        "name": "Spid3r WASM Runtime (spid3r.wasm + spid3r.js)",
        "category": "Web / Mobile WASM",
        "path": wasm_dl,
        "status": wasm_st,
        "action": "cache_wasm_runtime",
        "action_label": wasm_lbl,
    });

    let xip = string(state.get_or("ios_xip_path", ""));
    if xip == "" {
        let cip = fs.join_dir(fs.toolchains_dir(), "installers/Xcode_27.2.xip");
        if file_exists(cip) {
            xip = cip;
        }
    }
    let xip_p = if xip != "" {
        xip
    } else {
        fs.join_dir(fs.toolchains_dir(), "installers/Xcode.xip")
    };
    let xip_st = if xip != "" {
        "cached"
    } else {
        "external"
    };
    items.push({
        "id": "xcode-xip",
        "name": "Apple Xcode.xip (Darwin iOS SDK Source)",
        "category": "iOS Darwin SDK",
        "path": xip_p,
        "status": xip_st,
        "action": "https://developer.apple.com/download/all/?q=Xcode",
        "action_label": "Apple Developer Portal",
    });

    return items;
}

/// Built-in documentation catalog from docs/.
public fn documentation_catalog() -> list {
    return [
    {
        "id": "getting-started",
        "title": "Getting Started & 3-Layer Architecture",
        "category": "Guide",
        "path": "docs/guides/getting-started.md",
    }
    ,
    {
        "id": "dev-workflow",
        "title": "Development Workflow & Release Guide",
        "category": "Guide",
        "path": "docs/guides/development-workflow.md",
    }
    ,
    {
        "id": "matrix-tutorial",
        "title": "Spid3r v" + SPID3R_TARGET_VER + " & .mt Authoring Tutorial",
        "category": "Tutorial",
        "path": "docs/tutorials/matrix-language-tutorial.md",
    }
    ,
    {
        "id": "config-reference",
        "title": "studio.json & CLI Reference",
        "category": "Reference",
        "path": "docs/references/configuration-reference.md",
    }
    ,
    ];
}

public fn load_doc_content(path: string) -> string {
    let r = read_file(path);
    if r.is_err() {
        return "Document not found: " + path;
    }
    return string(r.unwrap());
}

public fn list_extensions() -> list {
    return plugins.core_extensions();
}
