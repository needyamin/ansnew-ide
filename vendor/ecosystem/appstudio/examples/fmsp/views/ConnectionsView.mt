// workspace/fmsp/views/ConnectionsView.mt
// Documents by Readdle style Connections screen:
// Saved FTP services, Wi-Fi Transfer, and inline remote FTP file browsing
// (no separate Web Browser tab).

import "studio/Components" as ui;
import "studio/State" as state;
import "components/ConnectionCard" as card_comp;
import "components/FileRow" as row_comp;

public fn ConnectionsView() -> map {
    let conns = state.get_list("conns");
    let caps = state.get_map("caps");
    let active_id = string(state.get_or("active_conn_id", ""));
    let active = state.get_map("active_conn");
    let editing = string(state.get_or("conn_editing", ""));
    let query = string(state.get_or("conn_search", ""));
    let share_link = string(state.get_or("share_link", ""));

    let visible = [];
    for c in conns {
        if query == "" or string(c["label"]).lower().contains(query) or string(c["host"]).lower().contains(query) {
            visible.push(c);
        }
    }

    let kids = [
        ui.navbar("Connections", [
            ui.button(if editing != "" {
                "Editing…" } else {
                "+ Add"
            }, "conn_add_open", "primary", {
                "aria_label": "Add a saved FTP service"
            }),
        ]),
        search_row("Search connections", "conn_search_field", query),
    ];

    if caps != null and caps.has("error") {
        kids.push(ui.card_text("FTP engine unavailable", string(caps["error"])));
    }

    // Wi-Fi Transfer (Documents by Readdle signature card)
    kids.push(section_head("Wi-Fi Transfer", if share_link != "" {
        "Active" } else {
        "Ready"
    }));
    let wifi_row = ui.row([
        ui.node("span", {
            "cls": "fmsp-icon-tile fmsp-folder",
            "role": "img",
            "aria_label": "Wi-Fi Transfer"
        }, [ui.text("📶", "body")]),
        ui.column([
            ui.text("Wi-Fi Transfer", "title"),
            ui.text(if share_link != "" {
                share_link } else {
                "Transfer files wirelessly over your local network"
            }, if share_link != "" {
                "mono" } else {
                "caption"
            }),
        ], {
            "gap": 2
        }),
    ], {
        "gap": 12
    });
    if share_link != "" {
        kids.push(ui.card([
            wifi_row,
            ui.row([
                ui.button("Open", "share_open", "primary"),
                ui.button("Copy Link", "share_copy", "secondary"),
                ui.button("Stop", "share_stop", "danger"),
            ], {
                "gap": 8
            }),
        ], {
            "padding": 14
        }));
    } else {
        kids.push(ui.card([
            wifi_row,
            ui.button("Start Wi-Fi Transfer", "share_start", "primary"),
        ], {
            "padding": 14
        }));
    }

    // Free Worldwide HTTPS Tunnel (Cloudflare Quick Tunnel on Desktop, Pinggy on iOS/Android)
    let tunnel_link = string(state.get_or("tunnel_link", ""));
    let tunnel_busy = state.get_or("tunnel_loading", false) == true;
    let is_mobile = state.get_or("ios_fs_active", false) == true;
    let tunnel_title = if is_mobile {
        "Public Tunnel (Worldwide)" } else {
        "Cloudflare Tunnel (Worldwide)"
    };
    let tunnel_status = if tunnel_link != "" {
        "Public Live"
    } elif tunnel_busy {
        "Connecting…"
    } else {
        "Free Quick Tunnel"
    };
    kids.push(section_head(tunnel_title, tunnel_status));
    let busy_msg = if is_mobile {
        "Opening free public HTTPS tunnel so anyone worldwide can transfer files…"
    } else {
        "Establishing secure *.trycloudflare.com link (downloads cloudflared on first run)…"
    };
    let cf_sub = if tunnel_link != "" {
        tunnel_link
    } elif tunnel_busy {
        busy_msg
    } else {
        "Open a free public link so anyone worldwide can upload & download files"
    };
    let cf_row = ui.row([
        ui.node("span", {
            "cls": "fmsp-icon-tile fmsp-doc",
            "role": "img",
            "aria_label": "Cloudflare Tunnel"
        }, [ui.text("🌐", "body")]),
        ui.column([
            ui.text("Tunnel for Transfer Files", "title"),
            ui.text(cf_sub, if tunnel_link != "" {
                "mono" } else {
                "caption"
            }),
        ], {
            "gap": 2
        }),
    ], {
        "gap": 12
    });
    if tunnel_link != "" {
        kids.push(ui.card([
            cf_row,
            ui.row([
                ui.button("Open", "tunnel_open", "primary"),
                ui.button("Copy Link", "tunnel_copy", "secondary"),
                ui.button("Stop Tunnel", "tunnel_stop", "danger"),
            ], {
                "gap": 8
            }),
        ], {
            "padding": 14
        }));
    } elif tunnel_busy {
        kids.push(ui.card([
            cf_row,
            ui.spinner(20, if is_mobile {
                "Opening Public Tunnel…" } else {
                "Opening Cloudflare Tunnel…"
            }),
        ], {
            "padding": 14
        }));
    } else {
        kids.push(ui.card([
            cf_row,
            ui.button("🌐 Tunnel for Transfer Files", "tunnel_start", "primary"),
        ], {
            "padding": 14
        }));
    }

    // Saved FTP Services
    kids.push(section_head("FTP Servers", string(visible.len()) + " saved"));
    if visible.len() == 0 {
        kids.push(
            ui.empty(
                "☁️",
                "No saved connections",
                "Tap + Add Connection to connect an FTP server."
            )
        );
    } else {
        let rows = [];
        let i = 0;
        for c in visible {
            if i > 0 {
                rows.push(ui.divider());
            }
            rows.push(card_comp.ConnectionCard(c, string(c["id"]) == active_id));
            i += 1;
        }
        kids.push(ui.card(rows, {
            "padding": 8
        }));
    }

    // Inline Remote FTP Explorer when a server is connected
    if active.len() > 0 {
        let rpath = string(state.get_or("remote_path", "/"));
        let rentries = state.get_list("remote_entries");
        let rok = state.get_or("remote_ok", false) == true;
        let rload = state.get_or("remote_loading", false) == true;
        let rlabel = if active.has("label") {
            string(active["label"]) } else {
            "FTP Server"
        };

        kids.push(section_head("Connected · " + rlabel, rpath));
        let rcard_kids = [
            ui.row([
                ui.iconbutton("⬆", "remote_up", "surface", {
                    "aria_label": "Up one remote folder"
                }),
                ui.iconbutton("🔄", "remote_refresh", "surface", {
                    "aria_label": "Refresh remote folder"
                }),
                ui.text(rpath, "mono"),
                ui.flex_spacer(),
                ui.button("+ Upload / Folder", "remote_add_open", "secondary", {
                    "cls": "fmsp-pill"
                }),
            ], {
                "gap": 8
            }),
        ];
        if rload {
            rcard_kids.push(ui.spinner(22, "Listing " + rpath));
        }
        if not rload and state.get_or("remote_error", "") != "" {
            rcard_kids.push(ui.card_text("Listing failed", string(state.get_or("remote_error", ""))));
        }
        if not rload and rok and rentries.len() == 0 {
            rcard_kids.push(ui.empty("📂", "Empty remote folder", "Upload a file or create a folder above."));
        }
        if not rload and rok and rentries.len() > 0 {
            let ri = 0;
            for e in rentries {
                if ri > 0 {
                    rcard_kids.push(ui.divider());
                }
                let acts = [];
                if e["is_dir"] == false {
                    acts.push({
                        "icon": "⬇️", "event": "remote_download", "arg": string(e["path"]), "variant": "secondary", "label": "Download"
                    });
                }
                acts.push({
                    "icon": "✏️", "event": "remote_rename_ask", "arg": string(e["path"]), "variant": "ghost", "label": "Rename"
                });
                acts.push({
                    "icon": "🗑️", "event": "remote_delete_ask", "arg": string(e["path"]), "variant": "ghost", "label": "Delete"
                });
                rcard_kids.push(row_comp.FileRow(e, acts, "remote_enter"));
                ri += 1;
            }
        }
        kids.push(ui.card(rcard_kids, {
            "padding": 12
        }));
    }

    let page_kids = [
        ui.column(kids, {
            "cls": "fmsp-conn-wrap", "gap": 14
        }),
    ];

    if state.get_or("conn_add_open", false) == true or editing != "" {
        page_kids.push(add_form_dialog());
    }

    if state.get_or("remote_add_open", false) == true {
        let rpath = string(state.get_or("remote_path", "/"));
        page_kids.push(
            ui.sheet([
                ui.text("Add to " + rpath, "title"),
                ui.text("Upload a local file or create a folder on the server.", "muted"),
                ui.form([ui.input("Full path of local file", "remote_upload_field", string(state.get_or("remote_upload_path", "")), "text", {
                    "id": "remote-upload-input"
                }), ui.button("Upload File", "remote_upload", "primary")], "remote_upload"),
                ui.form([ui.input("New folder name", "remote_mkdir_field", string(state.get_or("remote_mkdir_name", "")), "text", {
                    "id": "remote-mkdir-input"
                }), ui.button("Create Folder", "remote_mkdir", "secondary")], "remote_mkdir"),
                ui.button("Cancel", "remote_add_close", "ghost"),
            ], {
                "onDismiss": "remote_add_close"
            })
        );
    }

    if state.get_or("confirm_conn_delete", "") != "" {
        page_kids.push(
            ui.confirm(
                "Remove this connection?",
                "The saved server entry will be deleted. Files on the server are not touched.",
                "conn_confirm_delete",
                "conn_cancel_delete",
                "Remove",
                "Cancel"
            )
        );
    }

    if string(state.get_or("confirm_remote_delete", "")) != "" {
        page_kids.push(
            ui.confirm(
                "Delete remote item?",
                string(state.get_or("confirm_remote_delete", "")) + " will be permanently removed from the server.",
                "remote_delete_confirm",
                "remote_delete_cancel",
                "Delete",
                "Cancel"
            )
        );
    }

    if string(state.get_or("rename_target", "")) != "" {
        page_kids.push(ui.dialog("Rename", "New name for " + string(state.get_or("rename_target", "")), [ui.input("New name", "remote_rename_field", string(state.get_or("rename_new_name", "")), "text", {
            "id": "remote-rename-input", "flex": 1
        }), ui.row([ui.button("Rename", "remote_rename_exec", "primary"), ui.button("Cancel", "remote_rename_cancel", "secondary")], {
            "gap": 8
        })], "remote_rename_cancel"));
    }

    let tmsg = string(state.get_or("toast_msg", ""));
    if tmsg != "" {
        page_kids.push(ui.toast(tmsg, string(state.get_or("toast_variant", "info")), "dismiss_toast"));
    }
    return ui.page(page_kids);
}

fn search_row(placeholder: string, event: string, value: string) -> map {
    return ui.row([ui.text("🔍", "caption"), ui.input(placeholder, event, value, "search", {
        "aria_label": placeholder
    })], {
        "cls": "fmsp-search",
        "gap": 6
    });
}

fn section_head(title: string, count: string) -> map {
    return ui.row([ui.node("text", {
        "text": title, "cls": "fmsp-section-title"
    }, []), ui.node("text", {
        "text": count, "cls": "fmsp-section-meta"
    }, [])], {
        "cls": "fmsp-section-head",
        "gap": 8
    });
}

fn add_form_dialog() -> map {
    let editing = string(state.get_or("conn_editing", ""));
    let draft = state.get_map("conn_draft");
    let dlabel = "";
    let dhost = "";
    let dport = "";
    let duser = "";
    let dpass = "";
    if draft.len() > 0 {
        dlabel = string(draft["label"]);
        dhost = string(draft["host"]);
        dport = string(draft["port"]);
        duser = string(draft["user"]);
        dpass = string(draft["pass"]);
    }
    let actions = [
        ui.form([ui.input("Name", "conn_field", dlabel, "text", {
            "arg": "label", "id": "conn-label-input"
        }), ui.input("Host", "conn_field", dhost, "text", {
            "arg": "host", "id": "conn-host-input"
        }), ui.input("Port (optional, default 21)", "conn_field", dport, "text", {
            "arg": "port"
        }), ui.input("Username (optional)", "conn_field", duser, "text", {
            "arg": "user"
        }), ui.input("Password (optional)", "conn_field", dpass, "password", {
            "arg": "pass"
        }), ui.row([ui.button(if editing != "" {
            "Save Changes" } else {
            "Save Connection"
        }, "conn_save", "primary", {
            "flex": 1
        }), if editing != "" {
            ui.button("Cancel", "conn_cancel_edit", "secondary") } else {
            ui.button("Close", "conn_add_close", "ghost")
        }], {
            "gap": 8
        })], "conn_save"),
    ];
    let ferr = string(state.get_or("conn_form_error", ""));
    if ferr != "" {
        actions.push(ui.text(ferr, "muted"));
    }
    return ui.dialog(
        if editing != "" {
            "Edit Connection" } else {
            "Add Connection"
        },
        "FTP server details. FTP transfers are unencrypted; use a trusted network.",
        actions,
        if editing != "" {
            "conn_cancel_edit" } else {
            "conn_add_close"
        }
    );
}
