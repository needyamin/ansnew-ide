// workspace/fmsp/components/ConnectionCard.mt
// Shared Documents-style saved-connection row. Existing conn_* events and
// connection-id arguments are preserved.

import "studio/Components" as ui;

fn endpoint_label(c: map) -> string {
    let host = string(c["host"]);
    let port = string(c["port"]);
    let endpoint = host;
    if port != "" {
        endpoint += ":" + port;
    }
    let user = string(c["user"]);
    if user != "" {
        if endpoint != "" {
            endpoint += " · ";
        }
        endpoint += user;
    }
    return endpoint;
}

fn connection_action(icon: string, event: string, id: string, label: string) -> map {
    return ui.iconbutton(icon, event, "ghost", {
        "arg": id,
        "cls": "fmsp-action",
        "aria_label": label
    });
}

public fn ConnectionCard(c: map, is_active: bool) -> map {
    let id = string(c["id"]);
    let label = string(c["label"]);
    let endpoint = endpoint_label(c);
    let leading = ui.node("span", {
        "cls": "fmsp-icon-tile",
        "role": "img",
        "aria_label": "FTP server"
    }, [ui.text("🌐", "body")]);
    let actions = [
        connection_action("✏️", "conn_edit", id, "Edit " + label),
        connection_action("🗑️", "conn_delete", id, "Delete " + label)
    ];
    let trailing_kids = [];
    if is_active {
        trailing_kids.push(ui.node("badge", {
            "text": "Connected",
            "color": "primary",
            "cls": "fmsp-status"
        }));
    }
    trailing_kids.push(ui.row(actions, {
        "cls": "fmsp-row-actions",
        "gap": 0
    }));
    return ui.node("listtile", {
        "cls": "fmsp-row",
        "title": label,
        "subtitle": endpoint,
        "onTap": "conn_connect",
        "leading": leading,
        "trailing": ui.row(trailing_kids, {
            "gap": 8
        }),
        "arg": id,
        "key": id,
        "role": "button",
        "tabindex": "0",
        "aria_label": "Connect to " + label + ", " + endpoint
    }, []);
}
