// workspace/demo/controllers/TaskController.mt
// Thin MVC controller coordinating views, State snapshots, Router, Theme, and TaskService.

import "studio/App" as appkit;
import "studio/Bridge" as br;
import "studio/Errors" as errors;
import "studio/Router" as nav;
import "studio/State" as state;
import "studio/Theme" as theme;

let active_svc = null;

public fn bind(svc) {
    active_svc = svc;
}

public fn sync_state() {
    if active_svc == null {
        return;
    }
    state.set("tasks", active_svc.all_tasks());
    state.set("stats", active_svc.stats());
    state.set("platform_name", br.platform());
}

public fn on_boot() {
    if active_svc == null {
        return;
    }
    active_svc.seed_defaults();
    sync_state();
}

public fn on_set_draft(ev) {
    state.set("draft", string(ev["value"]));
    state.drop("form_error");
}

public fn on_set_filter(ev) {
    state.set("filter", string(ev["arg"]));
}

public fn on_add_task(_ev) {
    if active_svc == null {
        return;
    }
    let draft = string(state.get_or("draft", ""));
    let res = active_svc.create_task(draft, "medium", "General", "");
    if errors.is_ok_result(res) {
        let created = res["value"];
        state.set("draft", "");
        state.drop("form_error");
        state.set("toast_msg", "Added: " + string(created["title"]));
        sync_state();
        br.haptic("light");
    } else {
        let err = res["error"];
        state.set("form_error", err.message);
        state.set("toast_msg", err.message);
    }
}

public fn on_toggle_task(ev) {
    if active_svc == null {
        return;
    }
    let id = if ev.has("arg") {
        string(ev["arg"]) } else {
        ""
    };
    if id != "" and active_svc.toggle_task(id) {
        sync_state();
    }
}

public fn on_delete_task(ev) {
    if active_svc == null {
        return;
    }
    let id = if ev.has("arg") {
        string(ev["arg"]) } else {
        ""
    };
    if id != "" and active_svc.delete_task(id) {
        state.set("toast_msg", "Task removed");
        sync_state();
    }
}

public fn on_open_detail(ev) {
    let id = if ev.has("arg") {
        string(ev["arg"]) } else {
        ""
    };
    if id != "" {
        nav.push("Detail", {
            "id": id
        });
    }
}

public fn on_pop(_ev) {
    nav.pop();
}

fn current_detail_id() -> string {
    let p = nav.params();
    if p.has("id") {
        return string(p["id"]);
    }
    return "";
}

public fn on_detail_toggle_done(ev) {
    if active_svc == null {
        return;
    }
    let id = current_detail_id();
    if id != "" {
        let done = string(ev["value"]) == "true";
        if active_svc.update_task(id, {
            "done": done
        }) {
            sync_state();
        }
    }
}

public fn on_detail_priority(ev) {
    if active_svc == null {
        return;
    }
    let id = current_detail_id();
    if id != "" {
        if active_svc.update_task(id, {
            "priority": string(ev["value"])
        }) {
            sync_state();
        }
    }
}

public fn on_detail_tag(ev) {
    if active_svc == null {
        return;
    }
    let id = current_detail_id();
    let tag_val = if ev.has("arg") {
        string(ev["arg"]) } else {
        ""
    };
    if id != "" and tag_val != "" {
        if active_svc.update_task(id, {
            "tag": tag_val
        }) {
            sync_state();
        }
    }
}

public fn on_detail_notes(ev) {
    if active_svc == null {
        return;
    }
    let id = current_detail_id();
    if id != "" {
        if active_svc.update_task(id, {
            "notes": string(ev["value"])
        }) {
            sync_state();
        }
    }
}

public fn on_set_goal(ev) {
    state.set("goal", int(float(ev["value"])));
}

public fn on_flip_theme(_ev) {
    if string(theme.tokens()["mode"]) == "dark" {
        theme.mode("light");
    } else {
        theme.mode("dark");
    }
    appkit.refresh_theme();
}

public fn on_reset_data(_ev) {
    if active_svc == null {
        return;
    }
    active_svc.reset_demo_data();
    state.set("toast_msg", "Demo data reset");
    sync_state();
}

public fn on_ask_clear(_ev) {
    state.set("confirm_clear", true);
}

public fn on_confirm_clear(_ev) {
    if active_svc == null {
        return;
    }
    active_svc.clear_completed();
    state.set("confirm_clear", false);
    state.set("toast_msg", "Completed tasks cleared");
    sync_state();
}

public fn on_cancel_clear(_ev) {
    state.set("confirm_clear", false);
}

public fn on_dismiss_toast(_ev) {
    state.drop("toast_msg");
}

public fn on_copy_summary(_ev) {
    let t = state.get_list("tasks");
    br.copy_text("AppStudio Demo: " + string(t.len()) + " tasks");
    br.haptic("medium");
    state.set("toast_msg", "Copied summary to clipboard");
}

public fn on_sync_api(_ev) {
    if active_svc == null {
        return;
    }
    state.set("syncing", true);
    let ok = active_svc.sync_remote_async("on_sync");
    if not ok {
        state.set("syncing", false);
        state.set("sync_status", "Sync skipped");
    }
}

public fn on_sync_done(ev) {
    state.set("syncing", false);
    if ev["ok"] == true {
        state.set("sync_status", "Synced (HTTP " + string(ev["status"]) + ")");
    } else {
        state.set("sync_status", "Offline / blocked: " + string(ev["error"]));
    }
}
