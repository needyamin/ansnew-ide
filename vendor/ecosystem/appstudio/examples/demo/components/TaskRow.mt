// workspace/demo/components/TaskRow.mt
// Memoized presentation component rendering a single task row.

import "studio/Components" as ui;

public fn TaskRow(item: map) -> map {
    let tid = if item.has("id") {
        string(item["id"]) } else {
        ""
    };
    let done = item.has("done") and item["done"] == true;
    let prio = if item.has("priority") {
        string(item["priority"]) } else {
        "medium"
    };
    let title = if item.has("title") {
        string(item["title"]) } else {
        ""
    };
    return ui.memo("TaskRow", {
        "id": tid, "title": title, "done": done, "priority": prio
    }, (props) => {
        let p_id = string(props["id"]);
        let p_done = props["done"] == true;
        let p_prio = string(props["priority"]);
        let p_title = string(props["title"]);
        return ui.row([ui.button(if p_done {
            "\u{2713}" } else {
            "\u{25cb}"
        }, "toggle_task", if p_done {
            "secondary" } else {
            "outline"
        }, {
            "aria_label": "Toggle task", "arg": p_id
        }), ui.column([ui.text(p_title, if p_done {
            "tile-title done" } else {
            "tile-title"
        }), ui.caption("Priority: " + p_prio),], {
            "flex": 1,
            "onTap": "open_detail",
            "arg": p_id,
        }), ui.iconbutton("&#128465;", "delete_task", "surface", {
            "aria_label": "Delete task",
            "arg": p_id,
        }),], {
            "key": p_id,
            "gap": 10,
            "cls": "tile",
            "style": "border:1px solid var(--border);border-radius:var(--radius-sm);padding:12px 14px;background:var(--surface);",
        });
    }, tid);
}
