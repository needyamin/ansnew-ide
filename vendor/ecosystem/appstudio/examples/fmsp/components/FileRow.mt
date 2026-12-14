// workspace/fmsp/components/FileRow.mt
// Shared Documents-style file/folder row. Event names and arguments are kept
// unchanged so existing controller handlers continue to work.

import "studio/Components" as ui;
import "models/FileEntry" as entry_model;

fn tone_class(kind: map, is_dir_v: bool) -> string {
    if is_dir_v {
        return "fmsp-icon-tile fmsp-folder";
    }
    let type_name = string(kind["type"]).lower();
    if type_name.contains("pdf") {
        return "fmsp-icon-tile fmsp-pdf";
    }
    if type_name.contains("archive") {
        return "fmsp-icon-tile fmsp-archive";
    }
    if type_name.contains("video") or type_name.contains("audio") {
        return "fmsp-icon-tile fmsp-media";
    }
    if type_name.contains("sheet") or type_name.contains("spreadsheet") or type_name.contains("source") or type_name.contains("text") {
        return "fmsp-icon-tile fmsp-sheet";
    }
    return "fmsp-icon-tile";
}

fn metadata_label(e: map, kind: map, is_dir_v: bool) -> string {
    let size_txt = "";
    if e.has("size_label") {
        size_txt = string(e["size_label"]);
    } else if e.has("size") {
        size_txt = entry_model.format_size(int(e["size"]));
    }
    let label = size_txt;
    if is_dir_v {
        if e.has("item_count") {
            let count = int(e["item_count"]);
            let noun = if count == 1 {
                "item"
            } else {
                "items"
            };
            label = string(count) + " " + noun;
            if size_txt != "" {
                label += " · " + size_txt;
            }
        } else if label == "" {
            label = "Folder";
        }
    } else {
        let type_name = string(kind["type"]);
        if label != "" {
            label += " · ";
        }
        label += type_name;
    }
    let modified = "";
    if e.has("modified_label") {
        modified = string(e["modified_label"]);
    } else if e.has("date_modified") {
        modified = string(e["date_modified"]);
    }
    if modified != "" {
        if label != "" {
            label += " · ";
        }
        label += modified;
    }
    return label;
}

fn action_button(a: map, name: string) -> map {
    let label = string(a["event"]);
    if a.has("label") {
        label = string(a["label"]);
    }
    let extra_cls = "fmsp-action";
    if a.has("cls") and string(a["cls"]) != "" {
        extra_cls += " " + string(a["cls"]);
    }
    return ui.iconbutton(string(a["icon"]), string(a["event"]), string(a["variant"]), {
        "arg": string(a["arg"]),
        "cls": extra_cls,
        "aria_label": label + ": " + name
    });
}

/// actions: list of maps {icon, event, arg, variant, label?}
/// open_event: controller event fired when a folder row is tapped.
public fn FileRow(e: map, actions: list, open_event: string) -> map {
    let name = string(e["name"]);
    let is_dir_v = e.has("is_dir") and e["is_dir"] == true;
    let kind = if e.has("kind") {
        e["kind"]
    } else {
        entry_model.kind_of(name, is_dir_v)
    };
    let meta = metadata_label(e, kind, is_dir_v);
    let glyph = string(kind["glyph"]);
    let tile_label = if is_dir_v {
        "Folder"
    } else {
        string(kind["type"])
    };
    let leading = ui.node("span", {
        "cls": tone_class(kind, is_dir_v),
        "role": "img",
        "aria_label": tile_label
    }, [ui.text(glyph, "body")]);

    let btns = [];
    for a in actions {
        if a.has("icon") {
            btns.push(action_button(a, name));
        }
    }
    let trailing = if btns.len() > 0 {
        ui.row(btns, {
            "cls": "fmsp-row-actions",
            "gap": 0
        })
    } else {
        null
    };
    let tap = if open_event != "" {
        open_event
    } else {
        null
    };
    let tap_arg = "";
    if tap != null and e.has("path") {
        tap_arg = string(e["path"]);
    }
    let props = {
        "cls": "fmsp-row",
        "title": name,
        "subtitle": meta,
        "onTap": tap,
        "leading": leading,
        "trailing": trailing,
        "arg": tap_arg,
        "aria_label": if is_dir_v {
            "Open folder " + name
        } else {
            name + ", " + meta
        }
    };
    if tap != null {
        props["role"] = "button";
        props["tabindex"] = "0";
    }
    if e.has("path") {
        props["key"] = string(e["path"]);
    }
    return ui.node("listtile", props, []);
}

fn preview_visual(
    e: map,
    kind: map,
    is_dir_v: bool,
    thumb_url: string,
    is_grid: bool
) -> map {
    let name = string(e["name"]);
    let glyph = string(kind["glyph"]);
    let type_lbl = if is_dir_v {
        "File folder" } else {
        string(kind["type"])
    };
    let vthumb = if e.has("video_thumb_src") {
        string(e["video_thumb_src"]) } else {
        ""
    };
    let pkind = if e.has("preview_kind") {
        string(e["preview_kind"]) } else {
        ""
    };
    let badge = if e.has("ext_badge") {
        string(e["ext_badge"]) } else {
        ""
    };
    let snippet = if e.has("text_snippet") {
        string(e["text_snippet"]) } else {
        ""
    };

    if thumb_url != "" {
        return ui.image(thumb_url, {
            "cls": if is_grid {
                "fmsp-tile-thumb" } else {
                "fmsp-row-thumb"
            }
            ,
            "alt": name
        });
    }
    if vthumb != "" {
        let wrap_cls = if is_grid {
            "fmsp-vid-wrap fmsp-vid-wrap-tile" } else {
            "fmsp-vid-wrap fmsp-vid-wrap-row"
        };
        let vid_cls = if is_grid {
            "fmsp-tile-thumb" } else {
            "fmsp-row-thumb"
        };
        return ui.html(
            "<div class=\"" + wrap_cls + "\"><video class=\"" + vid_cls + "\" muted playsinline preload=\"metadata\" src=\"" + vthumb + "#t=2.5\"></video><span class=\"fmsp-vid-play\">&#9654;</span></div>"
        );
    }
    if not is_dir_v and is_grid and snippet != "" {
        let pill_cls = if pkind == "code" {
            "fmsp-thumb-pill fmsp-pill-code" } else {
            "fmsp-thumb-pill fmsp-pill-text"
        };
        let kids = [
        ui.node("text", {
            "text": snippet, "cls": "fmsp-doc-lines"
        }, []),
        ];
        if badge != "" {
            kids.push(ui.node("span", {
                "cls": pill_cls
            }, [ui.text(badge, "caption")]));
        }
        return ui.column(kids, {
            "cls": "fmsp-doc-thumb",
            "role": "img",
            "aria_label": type_lbl,
            "gap": 0
        });
    }
    if not is_dir_v and pkind != "" and pkind != "image" and pkind != "video" {
        let card_tone = "fmsp-thumb-" + pkind;
        let sz_cls = if is_grid {
            "fmsp-thumb-card fmsp-thumb-card-lg " + card_tone
        } else {
            "fmsp-thumb-card fmsp-thumb-card-sm " + card_tone
        };
        let card_kids = [ui.text(glyph, "body")];
        if badge != "" {
            card_kids.push(ui.node("span", {
                "cls": "fmsp-thumb-ext"
            }, [ui.text(badge, "caption")]));
        }
        return ui.node("span", {
            "cls": sz_cls,
            "role": "img",
            "aria_label": type_lbl
        }, card_kids);
    }
    return ui.node("span", {
        "cls": tone_class(kind, is_dir_v) + if is_grid {
            " fmsp-icon-lg" } else {
            " fmsp-icon-sm"
        }
        ,
        "role": "img",
        "aria_label": type_lbl
    }, [ui.text(glyph, "body")]);
}

/// Windows Explorer-style Details row: Icon/Thumb + Name | Type | Size | Modified | Actions.
public fn WinDetailsRow(
    e: map,
    actions: list,
    open_event: string,
    thumb_url: string = "",
    select_mode: bool = false,
    is_selected: bool = false
) -> map {
    let name = string(e["name"]);
    let path = if e.has("path") {
        string(e["path"]) } else {
        ""
    };
    let is_dir_v = e.has("is_dir") and e["is_dir"] == true;
    let kind = if e.has("kind") {
        e["kind"] } else {
        entry_model.kind_of(name, is_dir_v)
    };
    let type_lbl = if is_dir_v {
        "File folder" } else {
        string(kind["type"])
    };
    let size_lbl = if is_dir_v {
        "—"
    } else if e.has("size_label") and string(e["size_label"]) != "" {
        string(e["size_label"])
    } else if e.has("size") {
        entry_model.format_size(int(e["size"]))
    } else {
        "—"
    };
    let mod_lbl = if e.has("modified_label") and string(e["modified_label"]) != "" {
        string(e["modified_label"])
    } else {
        "—"
    };
    let icon_tile = preview_visual(e, kind, is_dir_v, thumb_url, false);

    let btns = [];
    for a in actions {
        if a.has("icon") {
            btns.push(action_button(a, name));
        }
    }
    let name_kids = [];
    if select_mode {
        name_kids.push(ui.node("span", {
            "cls": if is_selected {
                "fmsp-chk fmsp-chk-on" } else {
                "fmsp-chk"
            }
            ,
            "aria_label": if is_selected {
                "Selected" } else {
                "Not selected"
            }
        }, [ui.text(if is_selected {
            "✓" } else {
            ""
        }, "caption")]));
    }
    name_kids.push(icon_tile);
    name_kids.push(ui.column([ui.node("text", {
        "text": name, "cls": "fmsp-win-name"
    }, []), ui.node("text", {
        "text": metadata_label(e, kind, is_dir_v), "cls": "fmsp-win-sub-mobile"
    }, []),], {
        "gap": 0, "cls": "fmsp-win-name-col"
    }));
    let tap_ev = if select_mode {
        "sel_toggle" } else {
        open_event
    };
    let name_cell = ui.row(name_kids, {
        "cls": "fmsp-win-cell-name",
        "gap": 10,
        "onTap": tap_ev,
        "arg": path,
        "role": "button",
        "tabindex": "0",
        "aria_label": if select_mode {
            "Select " + name } elif is_dir_v {
            "Open folder " + name } else {
            "Open " + name
        }
    });

    let cells = [
    name_cell,
    ui.node("text", {
        "text": type_lbl, "cls": "fmsp-win-col fmsp-win-col-type"
    }, []),
    ui.node("text", {
        "text": size_lbl, "cls": "fmsp-win-col fmsp-win-col-size"
    }, []),
    ui.node("text", {
        "text": mod_lbl, "cls": "fmsp-win-col fmsp-win-col-date"
    }, []),
    ui.row(btns, {
        "cls": "fmsp-row-actions fmsp-win-col-acts", "gap": 2
    }),
    ];
    let row_props = {
        "cls": if is_selected {
            "fmsp-win-row fmsp-row-selected" } else {
            "fmsp-win-row"
        }
    };
    if path != "" {
        row_props["key"] = path;
    }
    return ui.row(cells, row_props);
}

/// Windows Explorer-style Large Icons grid tile (shows real thumbnail for images).
public fn WinGridTile(
    e: map,
    actions: list,
    open_event: string,
    thumb_url: string = "",
    select_mode: bool = false,
    is_selected: bool = false
) -> map {
    let name = string(e["name"]);
    let path = if e.has("path") {
        string(e["path"]) } else {
        ""
    };
    let is_dir_v = e.has("is_dir") and e["is_dir"] == true;
    let kind = if e.has("kind") {
        e["kind"] } else {
        entry_model.kind_of(name, is_dir_v)
    };
    let sub = if is_dir_v {
        "Folder"
    } else if e.has("size_label") and string(e["size_label"]) != "" {
        string(e["size_label"])
    } else {
        string(kind["type"])
    };
    let btns = [];
    for a in actions {
        if a.has("icon") {
            btns.push(action_button(a, name));
        }
    }
    let visual = preview_visual(e, kind, is_dir_v, thumb_url, true);
    let body_kids = [];
    if select_mode {
        body_kids.push(ui.row([ui.node("span", {
            "cls": if is_selected {
                "fmsp-chk fmsp-chk-on" } else {
                "fmsp-chk"
            }
        }, [ui.text(if is_selected {
            "✓" } else {
            ""
        }, "caption")]), ui.flex_spacer(),], {
            "cls": "fmsp-tile-chk-row"
        }));
    }
    body_kids.push(visual);
    body_kids.push(ui.node("text", {
        "text": name, "cls": "fmsp-tile-name"
    }, []));
    body_kids.push(ui.node("text", {
        "text": sub, "cls": "fmsp-tile-sub"
    }, []));
    let tap_ev = if select_mode {
        "sel_toggle" } else {
        open_event
    };
    let body = ui.column(body_kids, {
        "cls": "fmsp-tile-hit",
        "gap": 6,
        "onTap": tap_ev,
        "arg": path,
        "role": "button",
        "tabindex": "0",
        "aria_label": if select_mode {
            "Select " + name } elif is_dir_v {
            "Open folder " + name } else {
            "Open " + name
        }
    });
    let kids = [body];
    if btns.len() > 0 {
        kids.push(ui.row(btns, {
            "cls": "fmsp-tile-actions", "gap": 2
        }));
    }
    let props = {
        "cls": if is_selected {
            "fmsp-win-tile fmsp-tile-selected" } else {
            "fmsp-win-tile"
        }
        ,
        "padding": 10
    };
    if path != "" {
        props["key"] = path;
    }
    return ui.card(kids, props);
}
