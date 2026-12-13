// gui/pages/Platforms.mt
// Minimal "Build" View: simple Debug/Release switch + balanced 2x2 cards for
// Desktop, Web & PWA, Android APK, and iOS iPhone (.ipa).

import "studio/Components" as ui;
import "studio/State" as state;
import "studio/Router" as nav;
import "gui/Icons" as ico;
import "gui/Jobs" as jobs;
import "gui/Shell" as shell;
import "gui/Toolchain" as tc;
import "gui/controllers/StudioController" as ctrl;

fn desktop_card(appdir: string, ready: bool, busy: bool, is_rel: bool) -> map {
    let info = state.get_or("proj_info", null);
    let built = info != null and type_of(info) == "map" and info["built_desktop"] == true;
    let badge = if built {
        ui.badge("Built", "success")
    } elif ready {
        ui.badge("Ready", "primary")
    } else {
        ui.badge("Missing spid3r", "danger")
    };
    let out_txt = if built {
        appdir + "/build/desktop"
    } else {
        "Not built yet — outputs standalone executable"
    };
    let foot = [
    ui.button("Build Desktop", (_ev) => ctrl.build_platform_target(
        appdir,
        "desktop",
        "Desktop",
        is_rel
    ), "primary", {
        "flex": 1, "disabled": busy or not ready
    }),
    ];
    if built {
        foot.push(ui.button("Open Output", (_ev) => ctrl.open_folder(
            jobs.join_dir(appdir, "build/desktop")
        ), "outline", {
            "cls": "cc-sm"
        }));
    }
    return ui.card([ui.row([ui.row([ico.desktop()], {
        "cls": "cc-icon-box indigo"
    }), ui.column([ui.title("Desktop"), ui.caption("Windows, macOS & Linux app"),], {
        "flex": 1
    }), badge,], {
        "gap": 10
    }), ui.row([ui.text(out_txt, "cc-code-text")], {
        "cls": "cc-code-box"
    }), ui.row(foot, {
        "gap": 8, "wrap": true
    }),], {
        "cls": "cc-plat-card cc-accent-indigo"
    });
}

fn web_card(appdir: string, ready: bool, busy: bool, is_rel: bool) -> map {
    let info = state.get_or("proj_info", null);
    let built = info != null and type_of(info) == "map" and info["built_web"] == true;
    let badge = if built {
        ui.badge("Built", "success")
    } elif ready {
        ui.badge("Ready", "primary")
    } else {
        ui.badge("Missing spid3r", "danger")
    };
    let out_txt = if built {
        appdir + "/build/web/index.html"
    } else {
        "Not built yet — outputs offline PWA bundle"
    };
    let foot = [
    ui.button("Build Web", (_ev) => ctrl.build_platform_target(
        appdir,
        "web",
        "Web",
        is_rel
    ), "primary", {
        "flex": 1, "disabled": busy or not ready
    }),
    ];
    if built {
        foot.push(ui.button("Open Output", (_ev) => ctrl.open_folder(
            jobs.join_dir(appdir, "build/web")
        ), "outline", {
            "cls": "cc-sm"
        }));
    }
    return ui.card([ui.row([ui.row([ico.web()], {
        "cls": "cc-icon-box cyan"
    }), ui.column([ui.title("Web & PWA"), ui.caption("Browser & mobile home-screen bundle"),], {
        "flex": 1
    }), badge,], {
        "gap": 10
    }), ui.row([ui.text(out_txt, "cc-code-text")], {
        "cls": "cc-code-box"
    }), ui.row(foot, {
        "gap": 8, "wrap": true
    }),], {
        "cls": "cc-plat-card cc-accent-cyan"
    });
}

fn android_card(appdir: string, rd: map, busy: bool, is_rel: bool) -> map {
    let missing = int(rd["android_missing"]);
    let info = state.get_or("proj_info", null);
    let built = info != null and type_of(info) == "map" and info["built_android"] == true;
    let badge = if missing == 0 {
        ui.badge("Ready", "success")
    } else {
        ui.badge("Needs Setup", "accent")
    };
    let out_txt = if built {
        appdir + "/build/android/AndroidApp"
    } elif missing > 0 {
        "Requires Java JDK & Android SDK (see Setup)"
    } else {
        "Ready to export Gradle project & APK"
    };
    let gradle_task = if is_rel {
        "assembleRelease"
    } else {
        "assembleDebug"
    };
    let foot = [
    ui.button("Build Android", (_ev) => ctrl.build_platform_target(
        appdir,
        "android",
        "Android",
        is_rel
    ), "primary", {
        "flex": 1, "disabled": busy
    }),
    ];
    if missing == 0 {
        foot.push(ui.button("Build APK", (_ev) => {
            jobs.run_async("Gradle " + gradle_task + ": " + appdir, () => {
                let gdir = jobs.join_dir(appdir, "build/android/AndroidApp");
                if not is_dir(gdir) {
                    let b_args = ["build", appdir, "--target", "android"];
                    if is_rel {
                        b_args.push("--release");
                    }
                    let bm = jobs.run_studio_cli(b_args);
                    jobs.append_exec_logs(bm);
                    if int(bm["code"]) != 0 or not is_dir(gdir) {
                        jobs.append_log(
                            "error: exporting the Gradle project failed — see the log above."
                        );
                        return false;
                    }
                }
                // Always drive the project's own Gradle wrapper: it pins the exact
                // Gradle version the build files expect and needs no system install.
                let wrapper = if jobs.is_windows() {
                    jobs.join_dir(gdir, "gradlew.bat")
                } else {
                    jobs.join_dir(gdir, "gradlew")
                };
                let gm = {
                    "code": 1, "stdout": "", "stderr": ""
                };
                if file_exists(wrapper) {
                    gm = jobs.run_exec(wrapper, [gradle_task], gdir);
                } else {
                    gm = jobs.run_exec("gradle", [gradle_task], gdir);
                }
                jobs.append_exec_logs(gm);
                return int(gm["code"]) == 0;
            });
        }, "secondary", {
            "disabled": busy
        }));
    } else {
        foot.push(ui.button("Setup Android ->", (_ev) => nav.replace("Setup"), "outline", {
            "cls": "cc-sm"
        }));
    }
    if built {
        foot.push(ui.button("Output", (_ev) => ctrl.open_folder(
            jobs.join_dir(appdir, "build/android")
        ), "ghost", {
            "cls": "cc-sm"
        }));
    }
    return ui.card([ui.row([ui.row([ico.android()], {
        "cls": "cc-icon-box emerald"
    }), ui.column([ui.title("Android"), ui.caption("Android project & APK package"),], {
        "flex": 1
    }), badge,], {
        "gap": 10
    }), ui.row([ui.text(out_txt, "cc-code-text")], {
        "cls": "cc-code-box"
    }), ui.row(foot, {
        "gap": 8, "wrap": true
    }),], {
        "cls": "cc-plat-card cc-accent-emerald"
    });
}

fn ios_card(appdir: string, rd: map, busy: bool, is_rel: bool) -> map {
    let missing = int(rd["ios_missing"]);
    let info = state.get_or("proj_info", null);
    let built = info != null and type_of(info) == "map" and info["built_ios"] == true;
    let badge = if missing == 0 {
        ui.badge("Ready", "success")
    } else {
        ui.badge("Needs Setup", "accent")
    };
    let udid = string(state.get_or("ios_udid", ""));
    let out_txt = if udid != "" {
        "iPhone USB paired: " + udid
    } elif built {
        appdir + "/build/ios"
    } elif missing > 0 {
        "Requires iOS toolchain setup (see Setup)"
    } else {
        "Ready to package & install .ipa over USB"
    };
    let foot = [
    ui.button("Build iOS", (_ev) => ctrl.build_platform_target(
        appdir,
        "ios",
        "iOS",
        is_rel
    ), "secondary", {
        "flex": 1, "disabled": busy
    }),
    ];
    if missing == 0 {
        foot.push(ui.button("One-Click Install on iPhone", (_ev) => {
            tc.auto_install_iphone(appdir);
        }, "primary", {
            "flex": 1, "disabled": busy
        }));
        let auth = state.get_or("xtool_auth", {
            "ok": false, "state": "unknown"
        });
        if type_of(auth) != "map" {
            auth = {
                "ok": false, "state": "unknown"
            };
        }
        let auth_ok = auth["ok"] == true;
        if not auth_ok {
            foot.push(ui.button("Re-sign in", (_ev) => tc.reauth_apple_id(), "outline", {
                "cls": "cc-sm"
            }));
        }
    } else {
        foot.push(ui.button("Setup iOS ->", (_ev) => nav.replace("Setup"), "outline", {
            "cls": "cc-sm"
        }));
    }
    if built {
        foot.push(ui.button("Output", (_ev) => ctrl.open_folder(
            jobs.join_dir(appdir, "build/ios")
        ), "ghost", {
            "cls": "cc-sm"
        }));
    }
    return ui.card([ui.row([ui.row([ico.phone()], {
        "cls": "cc-icon-box indigo"
    }), ui.column([ui.title("iOS (iPhone)"), ui.caption("SwiftPM package & .ipa USB install"),], {
        "flex": 1
    }), badge,], {
        "gap": 10
    }), ui.row([ui.text(out_txt, "cc-code-text")], {
        "cls": "cc-code-box"
    }), ui.row(foot, {
        "gap": 8, "wrap": true
    }),], {
        "cls": "cc-plat-card cc-accent-violet"
    });
}

public fn Platforms() -> map {
    let appdir = string(state.get_or("active_project", "workspace/demo"));
    let busy = state.get_or("job_busy", false) == true;
    let rd = state.get_or("readiness", {
        "desktop_ok": true, "web_ok": true, "ios_missing": 0, "android_missing": 4
    });
    if type_of(rd) != "map" {
        rd = {
            "desktop_ok": true, "web_ok": true, "ios_missing": 0, "android_missing": 4
        };
    }

    let rel_s = string(state.get_or("build_release_mode", "0"));
    let rel_idx = if rel_s == "1" {
        1
    } else {
        0
    };
    let is_rel = rel_idx == 1;

    let profile_bar = ui.card([ui.row([ui.column([ui.title("Build Mode"), ui.caption(if is_rel {
        "Release build (--release) for shipping"
    } else {
        "Debug build for fast local testing"
    }),], {
        "flex": 1
    }), ui.segmented(["Debug", "Release"], rel_idx, (_ev) => {
        state.set("build_release_mode", string(_ev["arg"]));
    }),], {
        "gap": 10, "wrap": true
    }),]);

    let grid = ui.grid([desktop_card(appdir, rd["desktop_ok"] == true, busy, is_rel), web_card(appdir, rd["web_ok"] == true, busy, is_rel), android_card(appdir, rd, busy, is_rel), ios_card(appdir, rd, busy, is_rel),], 2, 16, {
        "cls": "cc-plat-grid"
    });

    return shell.render_shell(
        "Build",
        "Build & Export",
        appdir,
        [profile_bar,
        grid]
    );
}
