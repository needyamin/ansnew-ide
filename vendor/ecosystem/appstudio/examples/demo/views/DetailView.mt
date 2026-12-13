// workspace/demo/views/DetailView.mt
// Pure declarative task detail view (reads State + Router params, emits controller actions).

import "studio/Components" as ui;
import "studio/Router" as nav;
import "studio/State" as state;

fn find_task_by_id(tasks: list, tid: string) -> any {
    for item in tasks {
        if string(item["id"]) == tid {
            return item;
        }
    }
    return null;
}

public fn DetailView() -> map {
    let p = nav.params();
    let tid = if p.has("id") {
        string(p["id"]) } else {
        ""
    };
    let tasks = state.get_list("tasks");
    let item = find_task_by_id(tasks, tid);
    if item == null {
        return ui.page(
            [
            ui.navbar("Task Detail"),
            ui.empty("&#128269;", "Task not found", "Return to the task list."),
            ui.button("Back", "pop_nav", "secondary"),
            ]
        );
    }
    let done = item.has("done") and item["done"] == true;
    let prio = if item.has("priority") {
        string(item["priority"]) } else {
        "medium"
    };
    let tag = if item.has("tag") {
        string(item["tag"]) } else {
        "General"
    };
    let notes = if item.has("notes") {
        string(item["notes"]) } else {
        ""
    };

    let tag_chips = [];
    for opt in ["General", "Work", "Urgent"] {
        let choice = opt;
        tag_chips.push(ui.chip(choice, "set_tag", tag == choice, {
            "arg": choice
        }));
    }

    return ui.page([ui.navbar("Task Detail"), ui.card([ui.title(string(item["title"])), ui.spacer(6), ui.checkbox(done, "detail_done", "Mark completed"), ui.spacer(8), ui.caption("Priority"), ui.spacer(4), ui.select([{
        "value": "low", "label": "Low priority"
    }, {
        "value": "medium", "label": "Medium priority"
    }, {
        "value": "high", "label": "High priority"
    },], prio, "set_priority"), ui.spacer(10), ui.caption("Category Tag"), ui.spacer(4), ui.row(tag_chips, {
        "gap": 8, "wrap": true
    }), ui.spacer(10), ui.caption("Notes"), ui.spacer(4), ui.textarea("Add task notes...", "set_notes", notes),]), ui.spacer(12), ui.button("Back to Tasks", "pop_nav", "secondary"),]);
}
