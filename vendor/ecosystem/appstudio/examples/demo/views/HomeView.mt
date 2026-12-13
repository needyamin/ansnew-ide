// workspace/demo/views/HomeView.mt
// Pure declarative tasks list view (reads State snapshots + emits named controller events).

import "studio/Components" as ui;
import "studio/State" as state;
import "components/TaskRow" as row_comp;

public fn HomeView() -> map {
    let tasks = state.get_list("tasks");
    let filt = string(state.get_or("filter", "0"));
    let filter_idx = 0;
    if filt == "1" {
        filter_idx = 1;
    } elif filt == "2" {
        filter_idx = 2;
    }

    let kids = [
    ui.navbar("Tasks", [ui.badge(string(tasks.len()), "primary")]),
    ui.form([ui.row([ui.input("What needs doing?", "set_draft", string(state.get_or("draft", "")), "text", {
        "id": "draft-input", "flex": 1
    }), ui.button("Add", "add_task"),], {
        "gap": 10
    }),], "add_task"),
    ui.spacer(6),
    ui.segmented(["All", "Active", "Done"], filter_idx, "set_filter"),
    ui.spacer(8),
    ];

    let visible = [];
    for t in tasks {
        let is_done = t.has("done") and t["done"] == true;
        if filter_idx == 0 or (filter_idx == 1 and not is_done) or (filter_idx == 2 and is_done) {
            visible.push(t);
        }
    }

    if visible.len() == 0 {
        kids.push(ui.empty("&#128203;", "No tasks shown", "Add one above or switch filters."));
    } else {
        let rows = [];
        for v in visible {
            rows.push(row_comp.TaskRow(v));
        }
        kids.push(ui.column(rows, {
            "gap": 8
        }));
    }

    let tmsg = string(state.get_or("toast_msg", ""));
    if tmsg != "" {
        kids.push(ui.toast(tmsg, "info", "dismiss_toast"));
    }
    if state.get_or("confirm_clear", false) == true {
        kids.push(
            ui.confirm(
                "Clear completed tasks?",
                "Completed tasks will be permanently removed.",
                "confirm_clear",
                "cancel_clear",
                "Clear",
                "Cancel"
            )
        );
    }
    return ui.page(kids);
}
