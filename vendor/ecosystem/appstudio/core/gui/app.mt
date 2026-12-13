// gui/app.mt
// Root SPID3R App Studio Control Panel application with 3 simple views
// (Projects, Build, Setup), dark/light theme persistence, clean server shutdown, and async SDK scan.

import "studio/App" as appkit;
import "studio/State" as state;
import "studio/Storage" as storage;
import "studio/Theme" as theme;
import "studio/Components" as ui;
import "studio/Bridge" as br;
import "gui/Jobs" as jobs;
import "gui/Toolchain" as tc;
import "gui/models/StudioModel" as model;
import "gui/pages/Projects" as p_proj;
import "gui/pages/Platforms" as p_plat;
import "gui/pages/Doctor" as p_doc;

fn is_headless_dry_run() -> bool {
    let d = env("STUDIO_DRY_RUN");
    if string(d) != "none" {
        let sv = string(d.unwrap()).trim().lower();
        if sv == "1" or sv == "true" {
            return true;
        }
    }
    for a in args() {
        let sa = string(a);
        if sa == "--dry-run" or sa == "dry-run" or sa == "--once" or sa == "once" {
            return true;
        }
    }
    return false;
}

fn pick_initial_project() -> string {
    let cli = args();
    for a in cli {
        let s = string(a).trim();
        if s == "" or s.starts_with("-") or s == "once" or s == "dry-run" {
            continue;
        }
        if is_dir(s) {
            return jobs.trim_slash(s);
        }
    }
    let last = string(storage.get("last_project", "")).trim();
    if last != "" and is_dir(last) {
        return last;
    }
    if is_dir("examples/demo") {
        return "examples/demo";
    }
    return ".";
}

fn boot_control_center() {
    model.init_architecture_dirs();
    let saved_theme = string(storage.get("cc_theme", "dark"));
    if saved_theme == "light" {
        theme.mode("light");
    } else {
        theme.mode("dark");
    }
    let proj = pick_initial_project();
    state.set("active_project", proj);
    state.set("custom_project_input", proj);
    state.set("web_host", "0.0.0.0");
    state.set("web_port", "8080");
    state.set("show_console", true);
    state.set("build_release_mode", "0");
    state.set("new_app_kind", "ui_app");
    state.set("show_new_project", false);
    state.set("projects", jobs.discover_projects());
    state.set("proj_info", jobs.project_info(proj));
    state.set("vendor_status", model.check_vendor_update_status(proj));
}

/// Console drawer resize: drag the grip to change height, double-click to reset.
/// Delegated from `document` so it survives every frame re-render, and the height
/// lives in a CSS variable + localStorage so it persists across sessions.
let drawer_resize_js = r#"
(function(){
  if (window.__ccDrawerResize) { return; }
  window.__ccDrawerResize = true;
  var KEY = 'cc_drawer_h';
  var MIN = 48;
  var DEF = 118;
  function maxH() { return Math.max(160, Math.round(window.innerHeight * 0.72)); }
  function apply(h, persist) {
    var v = Math.max(MIN, Math.min(maxH(), Math.round(h)));
    document.documentElement.style.setProperty('--cc-drawer-h', v + 'px');
    if (persist) { try { localStorage.setItem(KEY, String(v)); } catch (e) {} }
    return v;
  }
  var saved = 0;
  try { saved = parseInt(localStorage.getItem(KEY) || '0', 10) || 0; } catch (e) {}
  if (saved > 0) { apply(saved, false); }
  var drag = null;
  document.addEventListener('pointerdown', function (e) {
    var grip = e.target && e.target.closest ? e.target.closest('.cc-drawer-grip') : null;
    if (!grip) { return; }
    var body = document.querySelector('.cc-drawer-body');
    if (!body) { return; }
    drag = { y: e.clientY, h: body.getBoundingClientRect().height, last: 0, grip: grip };
    drag.last = Math.round(drag.h);
    grip.classList.add('cc-dragging');
    try { grip.setPointerCapture(e.pointerId); } catch (_e) {}
    e.preventDefault();
  }, true);
  document.addEventListener('pointermove', function (e) {
    if (!drag) { return; }
    drag.last = apply(drag.h + (drag.y - e.clientY), false);
    e.preventDefault();
  }, true);
  function endDrag() {
    if (!drag) { return; }
    try { drag.grip.classList.remove('cc-dragging'); } catch (_e) {}
    // Persist the value we already clamped — re-measuring the element here would
    // feed the rendered height (padding/border included) back in and drift.
    if (drag.last > 0) { apply(drag.last, true); }
    drag = null;
  }
  document.addEventListener('pointerup', endDrag, true);
  document.addEventListener('pointercancel', endDrag, true);
  document.addEventListener('dblclick', function (e) {
    var grip = e.target && e.target.closest ? e.target.closest('.cc-drawer-grip') : null;
    if (!grip) { return; }
    apply(DEF, true);
  }, true);
  window.addEventListener('resize', function () {
    // Re-clamp against the new viewport without re-measuring the element.
    var cur = parseInt(localStorage.getItem(KEY) || '0', 10) || 0;
    if (cur > 0) { apply(cur, true); }
  });
})();
"#

;

fn ready_control_center() {
    if is_headless_dry_run() {
        return;
    }
    br.eval(drawer_resize_js);
    if br.platform() != "web" {
        tc.trigger_rescan(true);
    }
}

fn before_close_control_center(_ev) {
    if state.get_or("web_running", false) == true {
        jobs.stop_web_server();
    }
}

fn flip_theme(_ev) {
    let next = if string(theme.tokens()["mode"]) == "dark" {
        "light"
    } else {
        "dark"
    };
    theme.mode(next);
    storage.set("cc_theme", next);
    appkit.refresh_theme();
}

fn dismiss_toast(_ev) {
    state.drop("toast_msg");
}

fn dismiss_need(_ev) {
    state.drop("need_user");
}

fn need_action(_ev) {
    let nu = state.get_or("need_user", null);
    state.drop("need_user");
    if nu == null or type_of(nu) != "map" {
        return;
    }
    let a = string(nu["action"]);
    if a == "reauth" {
        tc.reauth_apple_id();
    } elif a == "bind" {
        tc.bind_ios_admin();
    } elif a == "retry" {
        tc.auto_install_iphone(string(state.get_or("need_appdir", "")));
    }
}

fn wrap_with_toast(p: map) -> map {
    let nu = state.get_or("need_user", null);
    if nu != null and type_of(nu) == "map" and p.has("children") and type_of(p["children"]) == "list" {
        let shell0 = p["children"][0];
        if type_of(shell0) == "map" and shell0.has("children") and type_of(shell0["children"]) == "list" {
            let btns = [];
            if string(nu["action"]) != "" {
                btns.push(ui.button(string(nu["label"]), "need_action", "primary"));
            }
            btns.push(ui.button(if string(nu["action"]) == "" {
                "OK" } else {
                "Dismiss"
            }, "dismiss_need", "secondary"));
            shell0["children"].push(
                ui.dialog(
                    string(nu["title"]),
                    string(nu["body"]),
                    btns,
                    "dismiss_need"
                )
            );
        }
    }
    let msg = string(state.get_or("toast_msg", ""));
    if msg != "" and p.has("children") and type_of(p["children"]) == "list" {
        let shell_node = p["children"][0];
        if type_of(shell_node) == "map" and shell_node.has("children") and type_of(shell_node["children"]) == "list" {
            shell_node["children"].push({
                "el": "toast", "text": msg, "variant": "info", "onDismiss": "dismiss_toast", "children": []
            });
        }
    }
    return p;
}

fn page_projects() -> map {
    return wrap_with_toast(p_proj.Projects());
}

fn page_build() -> map {
    return wrap_with_toast(p_plat.Platforms());
}

fn page_setup() -> map {
    return wrap_with_toast(p_doc.Doctor());
}

public fn studio_app() {
    return appkit.App("SPID3R App Studio", "sh.spid3r.studio", model.STUDIO_VERSION)
    .data_dir("core/gui/storage")
    .window_size(1060, 680)
    .window_min_size(640, 520)
    .window_bg("#090d16")
    .page("Projects", page_projects)
    .page("Build", page_build)
    .page("Setup", page_setup)
    .handler("flip_theme", flip_theme)
    .handler("dismiss_toast", dismiss_toast)
    .handler("dismiss_need", dismiss_need)
    .handler("need_action", need_action)
    .boot(boot_control_center)
    .on_ready(ready_control_center)
    .on_before_close(before_close_control_center);
}
