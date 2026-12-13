// gui/Shell.mt
// Minimal 3-tab SPID3R App Studio Control Panel shell:
// core/app_studio.svg brand logo, 3 primary views (Projects, Build, Setup),
// 2 clean topbar actions (Run, Open in VS Code), and minimal collapsible Output drawer.

import "studio/Components" as ui;
import "studio/State" as state;
import "studio/Router" as nav;
import "studio/Theme" as theme;
import "gui/Icons" as ico;
import "gui/Jobs" as jobs;
import "gui/controllers/StudioController" as ctrl;

fn nav_item(
    id: string,
    label: string,
    icon_node: map,
    active_tab: string,
    pill_text: string = "",
    pill_color: string = "primary"
) -> map {
    let cls = "cc-nav-item";
    if id == active_tab {
        cls += " active";
    }
    let kids = [
    ui.row([icon_node], {
        "cls": "cc-nav-ico"
    }),
    ui.text(label, "cc-nav-label"),
    ];
    if pill_text != "" {
        kids.push(ui.badge(pill_text, pill_color));
    }
    return ui.row(kids, {
        "cls": cls, "onTap": (_ev) => nav.replace(id)
    });
}

fn render_drawer() -> map {
    let busy = state.get_or("job_busy", false) == true;
    let status = string(state.get_or("job_status", "idle"));
    let title = string(state.get_or("job_title", "Ready"));
    let show = state.get_or("show_console", true) == true;
    let web_on = state.get_or("web_running", false) == true;

    let dot_cls = "cc-dot ok";
    let b_color = "primary";
    let b_text = "Idle";
    if busy {
        dot_cls = "cc-dot warn";
        b_color = "accent";
        b_text = "Running";
    } elif status == "ok" {
        dot_cls = "cc-dot ok";
        b_color = "success";
        b_text = "Ready";
    } elif status == "error" {
        dot_cls = "cc-dot err";
        b_color = "danger";
        b_text = "Issue";
    }

    let left_kids = [
    ui.row([ico.terminal()], {
        "cls": "cc-nav-ico"
    }),
    ui.node("div", {
        "cls": dot_cls
    }, []),
    ui.badge(b_text, b_color),
    ui.caption(title),
    ];
    if busy {
        left_kids.push(ui.spinner(16, "Running"));
    }

    let right_kids = [];
    if busy {
        right_kids.push(ui.button("Stop Task", (_ev) => jobs.stop_active_job(false), "danger", {
            "cls": "cc-sm"
        }));
    }
    right_kids.push(ui.button("Kill All", (_ev) => jobs.stop_active_job(true), "outline", {
        "cls": "cc-sm"
    }));
    if status == "error" {
        right_kids.push(ui.button("Fix Issues", (_ev) => ctrl.trigger_auto_recovery(), "primary", {
            "cls": "cc-sm", "disabled": busy
        }));
    }
    if web_on {
        let wp = string(state.get_or("web_port", "8080"));
        right_kids.push(ui.button("Stop Server :" + wp, (_ev) => jobs.stop_web_server(), "danger", {
            "cls": "cc-sm"
        }));
    }
    right_kids.push(ui.button("Export Logs", (_ev) => ctrl.export_diagnostic_logs(), "ghost", {
        "cls": "cc-sm"
    }));
    right_kids.push(ui.button("Clear", (_ev) => jobs.clear_logs(), "ghost", {
        "cls": "cc-sm"
    }));
    right_kids.push(ui.button(if show {
        "Hide"
    } else {
        "Show Output"
    }, (_ev) => state.set("show_console", not (state.get_or("show_console", true) == true)), "secondary", {
        "cls": "cc-sm"
    }));

    let drawer_kids = [
    ui.row([ui.row(left_kids, {
        "gap": 8
    }), ui.flex_spacer(), ui.row(right_kids, {
        "gap": 6
    }),], {
        "cls": "cc-drawer-bar"
    }),
    ];
    if show {
        drawer_kids.push(ui.node("div", {
            "cls": "cc-drawer-grip",
            "role": "separator",
            "aria_label": "Drag to resize console, double-click to reset",
            "title": "Drag to resize • double-click to reset"
        }, []));
        drawer_kids.push(ui.column([ui.text(jobs.logs_text(), "mono")], {
            "cls": "cc-drawer-body"
        }));
    }
    return ui.column(drawer_kids, {
        "cls": "cc-drawer"
    });
}

public fn render_shell(
    active_tab: string,
    heading: string,
    subheading: string,
    body_kids: list
) -> map {
    let mode = string(theme.tokens()["mode"]);
    let shell_cls = if mode == "light" {
        "cc-shell cc-light"
    } else {
        "cc-shell cc-dark"
    };

    let active_proj = string(state.get_or("active_project", "examples/demo"));
    let info = state.get_or("proj_info", null);
    if info == null or type_of(info) != "map" {
        info = jobs.project_info(active_proj);
    }

    let rd = state.get_or("readiness", {
        "total_issues": 0
    });
    let iss_n = if type_of(rd) == "map" and rd.has("total_issues") {
        int(rd["total_issues"])
    } else {
        0
    };
    let setup_pill = if iss_n > 0 {
        string(iss_n)
    } else {
        ""
    };

    let theme_lbl = if mode == "dark" {
        "Light Mode"
    } else {
        "Dark Mode"
    };
    let kind_lbl = if info.has("kind_label") {
        string(info["kind_label"])
    } else {
        "UI App"
    };
    let run_btn_lbl = if info.has("kind") and string(info["kind"]) == "cli" {
        "Run CLI"
    } else {
        "Run"
    };
    let busy = state.get_or("job_busy", false) == true;
    let _ = subheading;

    // Minimal Left Sidebar: Official Logo + 3 Clear Tabs + Theme Toggle
    let sidebar = ui.column([ico.brand_logo(), ui.column([ui.text("ACTIVE PROJECT", "cc-proj-label"), ui.text(
        string(info["name"]) + "  (" + kind_lbl + ")",
        "cc-proj-name"
    ), ui.text(active_proj, "cc-proj-path"),], {
        "cls": "cc-proj-pill"
    }), ui.column([nav_item("Projects", "Projects", ico.workspace(), active_tab), nav_item(
        "Build",
        "Build",
        ico.platforms(),
        active_tab
    ), nav_item(
        "Setup",
        "Setup",
        ico.doctor(),
        active_tab,
        setup_pill,
        "accent"
    ),], {
        "cls": "cc-nav-list"
    }), ui.column([ui.button(theme_lbl, "flip_theme", "secondary", {
        "cls": "cc-sm", "width": "100%"
    }),], {
        "cls": "cc-sidebar-foot"
    }),], {
        "cls": "cc-sidebar"
    });

    // Clean Top Bar: Page Title + 2 Essential Actions
    let topbar = ui.row([ui.column([ui.text(heading, "cc-top-title"), ui.text(
        string(info["name"]) + "  •  " + active_proj,
        "cc-top-sub"
    ),], {
        "gap": 1, "flex": 1
    }), ui.row([ui.button(run_btn_lbl, (_ev) => ctrl.run_active_project(active_proj), "primary", {
        "cls": "cc-sm", "disabled": busy
    }), ui.button("Open in VS Code", (_ev) => ctrl.open_in_vscode(active_proj), "outline", {
        "cls": "cc-sm"
    }),], {
        "gap": 8
    }),], {
        "cls": "cc-topbar"
    });

    // Main Content + Bottom Output Drawer
    let main_area = ui.column([ui.column(body_kids, {
        "cls": "cc-container"
    }),], {
        "cls": "cc-main"
    });

    let right_col = ui.column([topbar, main_area, render_drawer(),], {
        "cls": "cc-workspace"
    });

    let shell = ui.row([sidebar, right_col], {
        "cls": shell_cls
    });

    return ui.node("page", {
        "cls": "cc-root flush"
    }, [shell]);
}
