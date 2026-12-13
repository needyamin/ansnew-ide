// gui/pages/Projects.mt
// Responsive 2-column "Projects" Home View:
// Left column: Your Projects list (+ New Project inline creator)
// Right column: Active Project banner + 2x2 Quick Actions grid.

import "studio/Components" as ui;
import "studio/State" as state;
import "studio/Router" as nav;
import "studio/Bridge" as br;
import "gui/Icons" as ico;
import "gui/Jobs" as jobs;
import "gui/Shell" as shell;
import "gui/controllers/StudioController" as ctrl;

fn on_create_project(_ev) {
    let name = string(state.get_or("new_app_name", "")).trim();
    let kind = string(state.get_or("new_app_kind", "ui_app"));
    let outdir = string(state.get_or("new_app_dir", "")).trim();
    ctrl.create_workspace_project(name, outdir, kind);
}

fn on_open_project(_ev) {
    ctrl.open_project_path(string(state.get_or("open_project_path_input", "")));
}

fn render_open_project_card() -> map {
    return ui.column([ui.row([ui.text("Open Project From Any Folder", "subtitle"), ui.flex_spacer(), ui.button("Cancel", (_ev) => state.set("show_open_project", false), "ghost", {
        "cls": "cc-sm"
    }),]), ui.form([ui.row([ui.input("Path to the app folder (contains studio.json)", (_ev) => {
        state.set("open_project_path_input", string(_ev["value"]));
    }, string(state.get_or("open_project_path_input", "")), "text", {
        "flex": 1
    }), ui.button("Open", on_open_project, "primary", {
        "cls": "cc-sm"
    }),], {
        "gap": 8
    }),], on_open_project),], {
        "cls": "cc-new-box", "gap": 8
    });
}

fn render_new_project_card(busy: bool) -> map {
    let kind_str = string(state.get_or("new_app_kind", "ui_app"));
    let kind_idx = if kind_str == "cli" {
        1
    } else {
        0
    };
    return ui.column([ui.row([ui.text("Create New App (in any folder)", "subtitle"), ui.flex_spacer(), ui.button("Cancel", (_ev) => state.set("show_new_project", false), "ghost", {
        "cls": "cc-sm"
    }),]), ui.segmented(["UI App", "CLI Program"], kind_idx, (_ev) => {
        let next_k = if string(_ev["arg"]) == "1" {
            "cli"
        } else {
            "ui_app"
        };
        state.set("new_app_kind", next_k);
    }), ui.form([ui.row([ui.input("Name (e.g. MyApp)", (_ev) => {
        state.set("new_app_name", string(_ev["value"]));
    }, string(state.get_or("new_app_name", "")), "text", {
        "flex": 1
    }), ui.button("Create", on_create_project, "primary", {
        "cls": "cc-sm", "disabled": busy
    }),], {
        "gap": 8
    }), ui.row([ui.input("Folder (optional — default ~/AppStudioApps/<Name>)", (_ev) => {
        state.set("new_app_dir", string(_ev["value"]));
    }, string(state.get_or("new_app_dir", "")), "text", {
        "flex": 1
    }),], {
        "gap": 8
    }),], on_create_project),], {
        "cls": "cc-new-box", "gap": 8
    });
}

fn project_list_item(p: string, active: string) -> map {
    let is_sel = p == active;
    let pinfo = jobs.project_info(p);
    let klbl = if string(pinfo["kind"]) == "cli" {
        "CLI"
    } else {
        "UI"
    };
    let cls = if is_sel {
        "cc-proj-item active"
    } else {
        "cc-proj-item"
    };
    return ui.row([ui.column([ui.text(string(pinfo["name"]), "subtitle"), ui.caption(p),], {
        "flex": 1, "gap": 1
    }), ui.badge(klbl, if is_sel {
        "primary"
    } else {
        "secondary"
    }),], {
        "cls": cls, "onTap": (_ev) => ctrl.switch_project(p)
    });
}

public fn Projects() -> map {
    let active = string(state.get_or("active_project", "examples/demo"));
    let info = state.get_or("proj_info", null);
    if info == null or type_of(info) != "map" {
        info = jobs.project_info(active);
    }
    let projects = state.get_list("projects");
    if projects.len() == 0 {
        projects = ["examples/demo"];
    }
    let busy = state.get_or("job_busy", false) == true;
    let show_new = state.get_or("show_new_project", false) == true;
    let show_new_next = not show_new;
    let show_open = state.get_or("show_open_project", false) == true;
    let show_open_next = not show_open;

    let kind = string(info["kind"]);
    let kind_lbl = string(info["kind_label"]);

    // Left Column: Your Projects list
    let proj_rows = [];
    for p in projects {
        proj_rows.push(project_list_item(string(p), active));
    }
    let left_kids = [
    ui.row([ui.title("Your Projects"), ui.flex_spacer(), ui.button(if show_open {
        "Close"
    } else {
        "Open Project…"
    }, (_ev) => state.set("show_open_project", show_open_next), "outline", {
        "cls": "cc-sm"
    }), ui.button(if show_new {
        "Close"
    } else {
        "+ New"
    }, (_ev) => state.set("show_new_project", show_new_next), "primary", {
        "cls": "cc-sm"
    }),]),
    ];
    if show_open {
        left_kids.push(render_open_project_card());
    }
    if show_new {
        left_kids.push(render_new_project_card(busy));
    }
    left_kids.push(ui.column(proj_rows, {
        "cls": "cc-proj-list"
    }));
    let left_card = ui.card(left_kids);

    // Right Column: Active Project Banner + 2x2 Quick Actions
    let banner_card = ui.card([ui.row([ui.column([ui.row([ui.title(string(info["name"])), ui.badge(kind_lbl, "primary"),], {
        "gap": 8, "wrap": true
    }), ui.caption(active + "/" + string(info["entry"])),], {
        "flex": 1, "gap": 3
    }), ui.row([ui.button("Open in VS Code", (_ev) => ctrl.open_in_vscode(active), "secondary", {
        "cls": "cc-sm"
    }), ui.button("Open Folder", (_ev) => ctrl.open_folder(active), "outline", {
        "cls": "cc-sm"
    }),], {
        "gap": 8, "wrap": true
    }),], {
        "gap": 12, "wrap": true
    }),]);

    let web_on = state.get_or("web_running", false) == true;
    let host = string(state.get_or("web_host", "0.0.0.0"));
    let port = string(state.get_or("web_port", "8080"));
    let lan_ip = string(state.get_or("lan_ip", "127.0.0.1"));
    let local_url = "http://127.0.0.1:" + port + "/index.html";
    let lan_url = "http://" + lan_ip + ":" + port + "/index.html";

    let tile_run = if kind == "cli" {
        ui.column([ui.row([ui.row([ico.terminal()], {
            "cls": "cc-icon-box indigo"
        }), ui.column([ui.text("CLI Program", "subtitle"), ui.caption(
            "Run " + string(info["entry"]) + " in Output"
        ),], {
            "flex": 1, "gap": 2
        }),], {
            "gap": 10
        }), ui.row([ui.button("Run CLI", (_ev) => ctrl.run_active_project(active), "primary", {
            "flex": 1, "disabled": busy
        }),], {
            "gap": 8
        }),], {
            "cls": "cc-action-tile"
        })
    } else {
        ui.column([ui.row([ui.row([ico.desktop()], {
            "cls": "cc-icon-box indigo"
        }), ui.column([ui.text("Desktop App", "subtitle"), ui.caption("Native window or auto-reload"),], {
            "flex": 1, "gap": 2
        }),], {
            "gap": 10
        }), ui.row([ui.button("Run", (_ev) => jobs.launch_native_preview(active), "primary", {
            "flex": 1
        }), ui.button("Hot Reload", (_ev) => jobs.launch_native_dev(active), "secondary", {
            "flex": 1
        }),], {
            "gap": 8
        }),], {
            "cls": "cc-action-tile"
        })
    };

    let web_ready = state.get_or("web_ready", false) == true;
    let tile_web = ui.column([ui.row([ui.row([ico.web()], {
        "cls": "cc-icon-box cyan"
    }), ui.column([ui.row([ui.text("Web / Phone Preview", "subtitle"), if web_on and web_ready {
        ui.badge("Live :" + port, "success")
    } elif web_on {
        ui.badge("Starting…", "warning")
    } else {
        ui.badge("Off", "primary")
    },], {
        "gap": 6
    }), ui.caption(lan_url),], {
        "flex": 1, "gap": 2
    }),], {
        "gap": 10
    }), ui.row([ui.button("Open", (_ev) => {
        if web_on and web_ready {
            jobs.open_external_url(local_url);
        } elif web_on {
            state.set(
                "toast_msg",
                "Building web bundle — browser will open automatically in a few seconds…"
            );
        } else {
            jobs.start_web_server(active, host, port);
        }
    }, "outline", {
        "flex": 1
    }), if web_on {
        ui.button("Stop", (_ev) => jobs.stop_web_server(), "danger", {
            "flex": 1
        })
    } else {
        ui.button("Start Server", (_ev) => jobs.start_web_server(active, host, port), "primary", {
            "flex": 1
        })
    },], {
        "gap": 8
    }),], {
        "cls": "cc-action-tile"
    });

    let test_cnt = int(info["test_count"]);
    let test_desc = if test_cnt > 0 {
        string(test_cnt) + " test file(s) ready"
    } else {
        "Verify syntax & build health"
    };

    let tile_test = ui.column([ui.row([ui.row([ico.tests()], {
        "cls": "cc-icon-box emerald"
    }), ui.column([ui.text("Check & Test", "subtitle"), ui.caption(test_desc),], {
        "flex": 1, "gap": 2
    }),], {
        "gap": 10
    }), ui.row([ui.button("Run Tests", (_ev) => ctrl.run_project_tests(active), "primary", {
        "flex": 1, "disabled": busy
    }), ui.button("Check Code", (_ev) => ctrl.compile_and_diagnose_project(active), "secondary", {
        "flex": 1, "disabled": busy
    }), ui.button("Format", (_ev) => ctrl.format_project(active), "outline", {
        "cls": "cc-sm", "disabled": busy
    }),], {
        "gap": 8, "wrap": true
    }),], {
        "cls": "cc-action-tile"
    });

    let tile_build = ui.column([ui.row([ui.row([ico.platforms()], {
        "cls": "cc-icon-box warn"
    }), ui.column([ui.text("Build & Export", "subtitle"), ui.caption("Desktop, Web, Android & iOS"),], {
        "flex": 1, "gap": 2
    }),], {
        "gap": 10
    }), ui.row([ui.button("Open Build ->", (_ev) => nav.replace("Build"), "secondary", {
        "flex": 1
    }),], {
        "gap": 8
    }),], {
        "cls": "cc-action-tile"
    });

    let actions_card = ui.card([ui.title("Quick Actions"), ui.row([tile_run, tile_web, tile_test, tile_build,], {
        "cls": "cc-actions-grid"
    }),]);

    let right_col = ui.column([banner_card, actions_card], {
        "gap": 14
    });

    let body = [
    ui.row([left_card, right_col], {
        "cls": "cc-home-grid"
    }),
    ];

    return shell.render_shell(
        "Projects",
        "Projects",
        active,
        body
    );
}
