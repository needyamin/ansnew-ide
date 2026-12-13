// gui/pages/Doctor.mt
// Responsive "Setup" View: 2-column SDK checklist, 1-click dependency installer, and essential tools.

import "studio/Components" as ui;
import "studio/State" as state;
import "gui/Jobs" as jobs;
import "gui/Toolchain" as tc;
import "gui/Shell" as shell;
import "gui/controllers/StudioController" as ctrl;

fn check_row(item: map, busy: bool) -> map {
    let st = string(item["status"]);
    let pill_color = "success";
    let pill_label = "Ready";
    let dot_cls = "cc-dot ok";
    if st == "missing" {
        pill_color = "danger";
        pill_label = "Missing";
        dot_cls = "cc-dot err";
    } elif st == "action" {
        pill_color = "accent";
        pill_label = "Needs Setup";
        dot_cls = "cc-dot warn";
    }

    let act_kind = string(item["action_kind"]);
    let act_lbl = string(item["action_label"]);
    let act_arg = string(item["action_arg"]);

    let actions = [ui.badge(pill_label, pill_color)];
    if act_kind != "none" and act_lbl != "" {
        actions.push(ui.button(act_lbl, (_ev) => tc.run_tool_action(act_arg), if st == "missing" {
            "primary"
        } else {
            "secondary"
        }, {
            "cls": "cc-sm", "disabled": busy and act_kind == "install"
        }));
    }

    return ui.row([ui.node("div", {
        "cls": dot_cls
    }, []), ui.column([ui.row([ui.text(string(item["name"]), "subtitle"), ui.badge(string(item["category"]), "primary"),], {
        "gap": 6, "wrap": true
    }), ui.caption(string(item["detail"])),], {
        "flex": 1, "gap": 2
    }), ui.row(actions, {
        "gap": 6
    }),], {
        "cls": "cc-action-row", "key": "doc-" + string(item["id"])
    });
}

public fn Doctor() -> map {
    let busy = state.get_or("job_busy", false) == true;
    let checks = state.get_list("env_checks");
    let filt_s = string(state.get_or("doc_filter", "0"));
    let filt = 0;
    if filt_s == "1" {
        filt = 1;
    } elif filt_s == "2" {
        filt = 2;
    }

    let rd = state.get_or("readiness", {
        "total_ok": 0, "total_issues": 0
    });
    if type_of(rd) != "map" {
        rd = {
            "total_ok": 0, "total_issues": 0
        };
    }
    let ok_n = int(rd["total_ok"]);
    let iss_n = int(rd["total_issues"]);
    let total_n = ok_n + iss_n;

    let filtered = [];
    for c in checks {
        if type_of(c) != "map" {
            continue;
        }
        let is_ok = string(c["status"]) == "ok";
        if filt == 0 or (filt == 1 and not is_ok) or (filt == 2 and is_ok) {
            filtered.push(c);
        }
    }

    let body = [
    ui.card([ui.row([ui.column([ui.title("SDK Setup"), ui.caption(
        "Desktop & Web work automatically. Install mobile SDKs below when needed."
    ),], {
        "flex": 1
    }), ui.row([ui.badge(string(ok_n) + " / " + string(total_n) + " Ready", if iss_n == 0 {
        "success"
    } else {
        "accent"
    }), ui.button("Rescan", (_ev) => tc.trigger_rescan(), "primary", {
        "cls": "cc-sm", "disabled": busy
    }),], {
        "gap": 8
    }),], {
        "gap": 10, "wrap": true
    }), ui.segmented(
        ["All",
        "Missing",
        "Ready"],
        filt,
        (_ev) => state.set(
            "doc_filter",
            string(_ev["arg"])
        )
    ),]),
    ];

    if checks.len() == 0 {
        body.push(ui.card([ui.row([ui.spinner(20, "Scanning"), ui.text("Checking local tools...", "subtitle"),], {
            "gap": 10
        }),]));
    } elif filtered.len() == 0 {
        body.push(
            ui.card([ui.empty("&#9989;", "All clear", "Nothing missing in this view."),])
        );
    } else {
        let rows = [];
        for item in filtered {
            rows.push(check_row(item, busy));
        }
        body.push(ui.card([ui.row(rows, {
            "cls": "cc-setup-grid"
        })]));
    }

    let xip_val = string(state.get_or("ios_xip_path", ""));
    let show_xip = false;
    for c in checks {
        if type_of(c) == "map" and string(c["id"]) == "darwin_sdk" and string(c["status"]) != "ok" {
            show_xip = true;
        }
    }

    let tool_kids = [
    ui.row([ui.column([ui.title("Tools"), ui.caption(
        "Open managed toolchains or run AppStudio self-tests."
    ),], {
        "flex": 1
    }), ui.row([ui.button("Open toolchains/", (_ev) => ctrl.open_toolchains(), "outline", {
        "cls": "cc-sm"
    }), ui.button("Run Studio Tests", (_ev) => {
        jobs.run_async("Run Studio Tests", () => {
            let m = jobs.run_studio_cli(["test"]);
            jobs.append_exec_logs(m);
            return int(m["code"]) == 0;
        });
    }, "secondary", {
        "cls": "cc-sm", "disabled": busy
    }),], {
        "gap": 8, "wrap": true
    }),], {
        "gap": 10, "wrap": true
    }),
    ];
    if show_xip {
        tool_kids.push(ui.divider());
        tool_kids.push(ui.row([ui.input("Optional path to Xcode.xip (for iOS SDK)", (_ev) => state.set(
            "ios_xip_path",
            string(_ev["value"])
        ), xip_val, "text", {
            "flex": 1
        }), ui.button("Install iOS SDK", (_ev) => tc.run_tool_action(
            "install_darwin_sdk",
            string(state.get_or("ios_xip_path", ""))
        ), "outline", {
            "cls": "cc-sm", "disabled": busy
        }),], {
            "gap": 8, "wrap": true
        }));
    }
    body.push(ui.card(tool_kids));

    // iPhone deploy card — every step of the USB chain as a one-click button,
    // so no terminal round-trips are needed to get an app onto the phone.
    let ios_busid = string(state.get_or("ios_busid", ""));
    let ios_state = string(state.get_or("ios_usb_state", ""));
    let ios_udid = string(state.get_or("ios_udid", ""));
    let mux_on = state.get_or("usbmuxd_running", false) == true;
    let step_txt = if ios_udid != "" {
        "Ready — WSL sees the iPhone. Press Install on iPhone on the Build page."
    } elif ios_busid == "" {
        "No iPhone detected on USB — plug it in with a data cable, then press Rescan."
    } elif ios_state == "Shared" {
        "Step 1 of 2 — the phone is shared with usbipd but not handed to WSL. Press Attach iPhone USB."
    } elif ios_state == "Not shared" {
        "One-time step — bind the phone with Bind BUSID (Admin), then press Attach iPhone USB."
    } elif mux_on {
        "Step 1 of 2 — Windows says Attached but WSL sees nothing. Press Fix Visibility (restart usbmuxd)."
    } else {
        "usbmuxd is not running in WSL. Press Start usbmuxd & Pair."
    };
    let ios_kids = [
    ui.row([ui.column([ui.title("iPhone Deploy"), ui.caption(
        "Attach, pair and install — no terminal needed."
    ),], {
        "flex": 1
    }), ui.badge(if ios_udid != "" {
        "Phone ready"
    } else {
        "Needs setup"
    }, if ios_udid != "" {
        "success"
    } else {
        "accent"
    }),], {
        "gap": 10, "wrap": true
    }),
    ui.row([ui.text(step_txt, "cc-code-text")], {
        "cls": "cc-code-box"
    }),
    ui.row([ui.button("Attach iPhone USB", (_ev) => tc.attach_ios_usb(), "primary", {
        "cls": "cc-sm", "disabled": busy or ios_busid == ""
    }), ui.button("Pair / Trust iPhone", (_ev) => tc.pair_ios_device(), "secondary", {
        "cls": "cc-sm", "disabled": busy or ios_busid == ""
    }), ui.button("Fix Visibility", (_ev) => tc.restart_ios_usbmuxd(), "outline", {
        "cls": "cc-sm", "disabled": busy or ios_busid == ""
    }), ui.button("Auto Re-attach", (_ev) => tc.auto_attach_ios_usb(), "outline", {
        "cls": "cc-sm", "disabled": busy or ios_busid == ""
    }), ui.button("Check Device", (_ev) => tc.check_ios_device(), "ghost", {
        "cls": "cc-sm", "disabled": busy
    }), ui.button("Rescan", (_ev) => tc.trigger_rescan(), "ghost", {
        "cls": "cc-sm", "disabled": busy
    }),], {
        "gap": 8, "wrap": true
    }),
    ];

    // Apple ID / xtool session. A stale token does not fail loudly: xtool just
    // re-asks for credentials on stdin, which a spawned (TTY-less) build can
    // never answer — so surface the session state and the re-auth buttons here.
    let auth = state.get_or("xtool_auth", {
        "ok": false, "state": "unknown", "user": "", "team": "", "expiry": "", "raw": ""
    });
    if type_of(auth) != "map" {
        auth = {
            "ok": false, "state": "unknown", "user": "", "team": "", "expiry": "", "raw": ""
        };
    }
    let auth_ok = auth["ok"] == true;
    let auth_state = string(auth["state"]);
    let auth_txt = if auth_state == "missing" {
        "xtool is not installed yet — install it from the checklist above."
    } elif auth_ok {
        "Signed in" + (if string(auth["user"]) != "" {
            " as " + string(auth["user"]) } else {
            ""
        }) + (if string(auth["team"]) != "" {
            " · team " + string(auth["team"]) } else {
            ""
        }) + (if string(auth["expiry"]) != "" {
            " · token expires " + string(auth["expiry"]) } else {
            ""
        })
    } elif auth_state == "signed-out" {
        "Logged out — builds will stall on the credential prompt. Re-sign in."
    } else {
        "Session state unknown — run Auth status."
    };
    ios_kids.push(ui.divider());
    ios_kids.push(ui.row([ui.column([ui.title("Apple ID Signing"), ui.caption(auth_txt),], {
        "flex": 1
    }), ui.badge(if auth_ok {
        "Signed in"
    } elif auth_state == "missing" {
        "No xtool"
    } else {
        "Needs login"
    }, if auth_ok {
        "success"
    } else {
        "accent"
    }),], {
        "gap": 10, "wrap": true
    }));
    ios_kids.push(ui.row([ui.button("Re-sign in Apple ID", (_ev) => tc.reauth_apple_id(), if auth_ok {
        "secondary"
    } else {
        "primary"
    }, {
        "cls": "cc-sm"
    }), ui.button("Auth status", (_ev) => tc.xtool_auth_status(), "outline", {
        "cls": "cc-sm", "disabled": busy
    }), ui.button("Logout", (_ev) => tc.xtool_logout(), "outline", {
        "cls": "cc-sm", "disabled": busy
    }), ui.button("xtool devices", (_ev) => tc.xtool_devices(), "outline", {
        "cls": "cc-sm", "disabled": busy
    }), ui.button("Full xtool setup", (_ev) => tc.xtool_setup_flow(), "ghost", {
        "cls": "cc-sm"
    }),], {
        "gap": 8, "wrap": true
    }));
    if ios_busid != "" {
        ios_kids.push(ui.caption("Bus " + ios_busid + " · usbipd: " + ios_state + " · usbmuxd: " + (if mux_on {
            "running" } else {
            "stopped"
        }) + " · WSL sees phone: " + (if ios_udid != "" {
            "yes" } else {
            "no"
        })));
    }
    body.push(ui.card(ios_kids));

    return shell.render_shell(
        "Setup",
        "SDK Setup",
        "Toolchains & dependencies",
        body
    );
}
