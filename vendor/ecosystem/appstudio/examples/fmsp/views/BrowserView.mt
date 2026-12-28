// workspace/fmsp/views/BrowserView.mt
// FTP browser: reference-derived path omnibox, grouped remote listings and a
// functional add/create sheet. Only real transfer controls are shown.

import "studio/Components" as ui;
import "studio/State" as state;
import "components/FileRow" as row_comp;

public fn BrowserView() -> map {
    let active = state.get_map("active_conn");
    let path = string(state.get_or("remote_path", "/"));
    let entries = state.get_list("remote_entries");
    let ok_state = state.get_or("remote_ok", false) == true;
    let loading = state.get_or("remote_loading", false) == true;

    let host_label = "FTP remote";
    if active.len() > 0 and active.has("label") {
        host_label = string(active["label"]);
    }

    let kids = [
    ui.navbar("Browser", [
        ui.iconbutton("⬆", "remote_up", "surface", {
            "aria_label": "Go up one folder"
        }),
        ui.iconbutton("🔄", "remote_refresh", "surface", {
            "aria_label": "Refresh remote folder"
        }),
    ]),
    ui.card([ui.row([
        ui.node("span", {
            "cls": "fmsp-icon-tile",
            "role": "img",
            "aria_label": "FTP server"
        }, [ui.text("🌐", "body")]),
        ui.column([ui.text(host_label, "title"), ui.text(path, "mono")], {
            "gap": 0
        }),
        ui.spacer(0),
        ui.badge("FTP", "primary"),
    ], {
        "gap": 10
    })], {
        "padding": 12
    }),
    ];

    if loading {
        kids.push(ui.spinner(24, "Listing " + path));
    }

    if not loading and state.get_or("remote_error", "") != "" {
        kids.push(
            ui.card_text("Listing failed", string(state.get_or("remote_error", "")))
        );
        kids.push(ui.button("Retry", "remote_refresh", "secondary", {
            "flex": 1
        }));
    }

    if active.len() == 0 {
        kids.push(ui.empty("🌐", "No FTP server connected", "Add a server on the Connections tab, then connect to browse it here."));
        kids.push(ui.button("Go to Connections", "go_services", "primary"));
    }

    if not loading and ok_state and entries.len() == 0 {
        kids.push(
            ui.empty(
                "📂",
                "Empty folder",
                "Use the + button to create a folder or upload a file."
            )
        );
    }

    if not loading and ok_state and entries.len() > 0 {
        let folder_rows = [];
        let file_rows = [];
        for e in entries {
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
            let row = row_comp.FileRow(e, acts, "remote_enter");
            if e["is_dir"] == true {
                folder_rows.push(row);
            } else {
                file_rows.push(row);
            }
        }
        if folder_rows.len() > 0 {
            kids.push(section_head("Folders", string(folder_rows.len()) + " folders"));
            kids.push(bordered_list(folder_rows));
        }
        if file_rows.len() > 0 {
            kids.push(section_head("Files", string(file_rows.len()) + " files"));
            kids.push(bordered_list(file_rows));
        }
    }

    kids.push(ui.fab("＋", "remote_add_open", {
        "aria_label": "Upload a file or create a folder"
    }));

    if state.get_or("remote_add_open", false) == true {
        kids.push(
            ui.sheet([
                ui.text("Add to " + path, "title"),
                ui.text("Upload a local file or create a folder here.", "muted"),
                ui.form([ui.input("Full path of a local file to upload", "remote_upload_field", string(state.get_or("remote_upload_path", "")), "text", {
                    "id": "remote-upload-input", "aria_label": "Local file path"
                }), ui.button("Upload file", "remote_upload", "primary")], "remote_upload"),
                ui.form([ui.input("New folder name", "remote_mkdir_field", string(state.get_or("remote_mkdir_name", "")), "text", {
                    "id": "remote-mkdir-input", "aria_label": "New folder name"
                }), ui.button("Create folder", "remote_mkdir", "secondary")], "remote_mkdir"),
                ui.button("Cancel", "remote_add_close", "ghost"),
            ], {
                "onDismiss": "remote_add_close"
            })
        );
    }

    if string(state.get_or("confirm_remote_delete", "")) != "" {
        kids.push(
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
        kids.push(ui.dialog("Rename", "New name for " + string(state.get_or("rename_target", "")), [ui.input("New name", "remote_rename_field", string(state.get_or("rename_new_name", "")), "text", {
            "id": "remote-rename-input", "flex": 1
        }), ui.row([ui.button("Rename", "remote_rename_exec", "primary"), ui.button("Cancel", "remote_rename_cancel", "secondary")], {
            "gap": 8
        })], "remote_rename_cancel"));
    }

    let tmsg = string(state.get_or("toast_msg", ""));
    if tmsg != "" {
        kids.push(ui.toast(tmsg, string(state.get_or("toast_variant", "info")), "dismiss_toast"));
    }
    return ui.page(kids);
}

fn section_head(title: string, count: string) -> map {
    let kids = [ui.node("text", {
        "text": title, "cls": "fmsp-section-title"
    }, [])];
    if count != "" {
        kids.push(ui.node("text", {
            "text": count, "cls": "fmsp-section-meta"
        }, []));
    }
    return ui.row(kids, {
        "cls": "fmsp-section-head",
        "gap": 8
    });
}

fn bordered_list(rows: list) -> map {
    let list_kids = [];
    let i = 0;
    for r in rows {
        if i > 0 {
            list_kids.push(ui.divider());
        }
        list_kids.push(r);
        i += 1;
    }
    return ui.card(list_kids, {
        "padding": 8
    });
}
