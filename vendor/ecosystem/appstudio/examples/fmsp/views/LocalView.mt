// workspace/fmsp/views/LocalView.mt
// Authentic "Documents by Readdle" 2-pane File Manager UI:
//   Left rail:  Quiet Readdle sidebar (My Files, Recents, Favorites, Folders,
//               Places & Drives, Connections, Wi-Fi Transfer).
//   Right pane: Crisp white Documents sheet with Windows-style File & Folder view
//               (Breadcrumbs, Back/Forward/Up, Search, Readdle segmented Grid/List
//               toggle, Sort, Clipboard, and inline Document Viewer/Editor).

import "studio/Components" as ui;
import "studio/State" as state;
import "components/FileRow" as row_comp;
import "models/FileEntry" as entry_model;

public fn LocalView() -> map {
    let path = entry_model.normalize_path(
        string(state.get_or("local_path", state.get_or("download_dir", "storage")))
    );
    let entries = state.peek_list("local_entries");
    let ok_state = state.get_or("local_ok", false) == true;
    let loading = state.get_or("local_loading", false) == true;
    let has_remote = state.get_map("active_conn").len() > 0;
    let query = string(state.get_or("local_search", ""));
    let filter = string(state.get_or("local_filter", "all"));
    let is_mobile = state.get_or("ios_fs_active", false) == true;
    let default_vm = if is_mobile {
        "grid" } else {
        "details"
    };
    let view_mode = string(state.get_or("local_view_mode", default_vm));
    let search_open = state.get_or("search_open", false) == true;
    let top_menu_open = state.get_or("top_menu_open", false) == true;
    let sort_key = string(state.get_or("local_sort_key", "name"));
    let sort_asc = state.get_or("local_sort_asc", true) == true;
    let share_link = string(state.get_or("share_link", ""));
    let tunnel_link = string(state.get_or("tunnel_link", ""));
    let tunnel_busy = state.get_or("tunnel_loading", false) == true;
    let tunnel_label = if is_mobile {
        "Public Tunnel" } else {
        "Cloudflare Tunnel"
    };
    let clip_path = string(state.get_or("clip_path", ""));
    let clip_paths = state.get_list("clip_paths");
    let clip_mode = string(state.get_or("clip_mode", ""));
    let photos_clip_ids = state.get_list("photos_clip_ids");
    let photos_clip_mode = string(state.get_or("photos_clip_mode", "copy"));
    let select_mode = state.get_or("select_mode", false) == true;
    let selected_paths = state.get_list("selected_paths");
    let selected_set = {
    };
    for sp in selected_paths {
        selected_set[entry_model.normalize_path(string(sp))] = true;
    }
    let places = state.peek_list("places");
    let favorites = state.peek_list("favorites");
    let recents = state.peek_list("recents");
    let sidebar_open = state.get_or("sidebar_open", false) == true;

    let folders_n = 0;
    let images_n = 0;
    let videos_n = 0;
    let audio_n = 0;
    let docs_n = 0;
    for e in entries {
        let is_d = e["is_dir"] == true;
        if is_d {
            folders_n += 1;
        } else {
            let cat = entry_model.media_category(string(e["name"]), false);
            if cat == "image" {
                images_n += 1;
            } elif cat == "video" {
                videos_n += 1;
            } elif cat == "audio" {
                audio_n += 1;
            } elif cat == "doc" {
                docs_n += 1;
            }
        }
    }

    let os_filter_active = state.get_or("os_filter_active", false) == true;
    let source_entries = if os_filter_active {
        state.peek_list("os_filter_entries")
    } else {
        entries
    };
    let visible = [];
    for e in source_entries {
        if not os_filter_active {
            let is_d = e["is_dir"] == true;
            let cat = entry_model.media_category(string(e["name"]), is_d);
            if filter == "folders" and not is_d {
                continue;
            }
            if filter == "files" and is_d {
                continue;
            }
            if filter == "images" and cat != "image" {
                continue;
            }
            if filter == "videos" and cat != "video" {
                continue;
            }
            if filter == "audio" and cat != "audio" {
                continue;
            }
            if filter == "docs" and cat != "doc" {
                continue;
            }
        }
        if query == "" or string(e["name"]).lower().contains(query) {
            visible.push(e);
        }
    }

    let is_fav = false;
    for f in favorites {
        if entry_model.normalize_path(string(f)) == path {
            is_fav = true;
        }
    }

    let folder_title = entry_model.base_name(path);
    if folder_title == "" {
        folder_title = path;
    }
    if filter == "recents" {
        folder_title = "Recents";
    } elif filter == "favorites" {
        folder_title = "Favorites";
    } elif os_filter_active and filter == "folders" {
        folder_title = "All Folders";
    } elif os_filter_active and filter == "images" {
        folder_title = "All Images";
    } elif os_filter_active and filter == "videos" {
        folder_title = "All Videos";
    } elif os_filter_active and filter == "audio" {
        folder_title = "All Audio";
    } elif os_filter_active and filter == "docs" {
        folder_title = "All Documents";
    } elif filter == "folders" {
        folder_title = folder_title + " · Folders";
    } elif filter == "images" {
        folder_title = folder_title + " · Images";
    } elif filter == "videos" {
        folder_title = folder_title + " · Videos";
    } elif filter == "audio" {
        folder_title = folder_title + " · Audio";
    } elif filter == "docs" {
        folder_title = folder_title + " · Documents";
    }

    // =========================================================================
    // LEFT SIDEBAR: Authentic Documents by Readdle Navigation Rail
    // =========================================================================
    let left_kids = [
    ui.row([ui.node("span", {
        "cls": "fmsp-brand-icon", "role": "img", "aria_label": "Documents"
    }, [ui.text("📁", "body")]), ui.column([ui.node("text", {
        "text": "My Files", "cls": "fmsp-brand-title"
    }, []), ui.node("text", {
        "text": "FMSP Documents", "cls": "fmsp-brand-sub"
    }, []),], {
        "gap": 0
    }), ui.flex_spacer(), ui.iconbutton("✕", "sidebar_close", "surface", {
        "cls": "fmsp-drawer-close",
        "aria_label": "Close sidebar"
    }),], {
        "cls": "fmsp-brand-bar", "gap": 10
    }),
    ];

    // Group 1: MY FILES + MULTIMEDIA FILTERS
    left_kids.push(
        build_my_files_group(
            entries.len(),
            recents.len(),
            favorites.len(),
            folders_n,
            images_n,
            videos_n,
            audio_n,
            docs_n,
            filter,
            is_mobile
        )
    );

    // Group 2: PLACES & DRIVES
    if places.len() > 0 {
        let pl_items = [side_head("Places & Drives")];
        for pl in places {
            let ppath = entry_model.normalize_path(string(pl["path"]));
            let is_cur = (filter == "all" or filter == "folders" or filter == "files") and ppath == path;
            pl_items.push(
                side_item(
                    string(pl["icon"]),
                    string(pl["label"]),
                    "",
                    "local_goto",
                    ppath,
                    is_cur
                )
            );
        }
        if is_mobile {
            pl_items.push(
                side_item("🖼", "iPhone Photos", "Gallery", "photos_open", "", false)
            );
        }
        left_kids.push(ui.column(pl_items, {
            "cls": "fmsp-side-group", "gap": 2
        }));
    }

    // Group 3: CLOUD & NETWORK (no Browser tab — Connections + Wi-Fi Transfer only)
    let net_items = [
    side_head("Cloud & Network"),
    side_item("☁️", "Connections", if has_remote {
        "On" } else {
        ""
    }, "go_services", "", false),
    side_item("📶", "Wi-Fi Transfer", if share_link != "" {
        "Live" } else {
        ""
    }, if share_link != "" {
        "share_stop" } else {
        "share_start"
    }, "", share_link != ""),
    side_item("🌐", tunnel_label, if tunnel_link != "" {
        "Live"
    } elif tunnel_busy {
        "…"
    } else {
        ""
    }, if tunnel_link != "" {
        "tunnel_stop" } else {
        "tunnel_start"
    }, "", tunnel_link != ""),
    ];
    left_kids.push(ui.column(net_items, {
        "cls": "fmsp-side-group", "gap": 2
    }));

    if share_link != "" {
        left_kids.push(ui.card([ui.text("Wi-Fi Transfer Active", "title"), ui.text(share_link, "mono"), ui.row([ui.button("Open", "share_open", "primary"), ui.button("Copy", "share_copy", "secondary"), ui.button("Stop", "share_stop", "danger"),], {
            "gap": 6
        }),], {
            "padding": 10
        }));
    }

    if tunnel_link != "" {
        left_kids.push(ui.card([ui.text(tunnel_label + " Live", "title"), ui.text(tunnel_link, "mono"), ui.row([ui.button("Open", "tunnel_open", "primary"), ui.button("Copy", "tunnel_copy", "secondary"), ui.button("Stop", "tunnel_stop", "danger"),], {
            "gap": 6
        }),], {
            "padding": 10
        }));
    } elif tunnel_busy {
        left_kids.push(ui.card([ui.spinner(18, "Opening " + tunnel_label + "…"),], {
            "padding": 10
        }));
    }

    // =========================================================================
    // RIGHT PANE: Crisp Documents by Readdle Sheet + Windows File/Folder View
    // =========================================================================
    let right_kids = [];

    // 1a. Mobile Documents-by-Readdle Floating Header (Screenshot 1 & 4)
    let is_root = path == "FMSP" or path == "/";
    let doc_title = if is_root and filter == "all" {
        "My Files" } else {
        folder_title
    };
    let left_nav_btn = if is_root {
        ui.iconbutton("∷", "sidebar_toggle", "surface", {
            "cls": "fmsp-glass-circle",
            "aria_label": "Open menu"
        })
    } else {
        ui.iconbutton("‹", "local_up", "surface", {
            "cls": "fmsp-glass-circle",
            "aria_label": "Back"
        })
    };
    right_kids.push(ui.row([left_nav_btn, ui.node("text", {
        "text": doc_title, "cls": "fmsp-doc-title"
    }, []), ui.row([ui.iconbutton("🔍", "search_toggle", "ghost", {
        "cls": "fmsp-glass-pill-btn",
        "aria_label": "Search files"
    }), ui.iconbutton("⋯", "top_menu_toggle", "ghost", {
        "cls": "fmsp-glass-pill-btn",
        "aria_label": "View and folder options"
    }),], {
        "cls": "fmsp-glass-pill", "gap": 2
    }),], {
        "cls": "fmsp-doc-header", "gap": 10
    }));

    if search_open or query != "" {
        right_kids.push(ui.row([search_row("Search in " + doc_title, "local_search_field", query), ui.iconbutton("✕", "search_toggle", "surface", {
            "aria_label": "Close search"
        }),], {
            "cls": "fmsp-mobile-search-wrap", "gap": 6
        }));
    }

    // 1b. Desktop Top Header: Navigation + Title + Search + Actions
    right_kids.push(ui.row([ui.row([ui.iconbutton("☰", "sidebar_toggle", "surface", {
        "cls": "fmsp-menu-btn",
        "aria_label": "Toggle sidebar"
    }), ui.iconbutton("←", "local_back", "surface", {
        "aria_label": "Back"
    }), ui.iconbutton("→", "local_forward", "surface", {
        "aria_label": "Forward"
    }), ui.iconbutton("⬆", "local_up", "surface", {
        "aria_label": "Up one folder"
    }), ui.node("text", {
        "text": folder_title, "cls": "fmsp-exp-title"
    }, []),], {
        "gap": 8
    }), ui.row([search_row("Search", "local_search_field", query), ui.iconbutton("🔄", "local_refresh", "surface", {
        "aria_label": "Refresh folder"
    }), ui.iconbutton(if is_fav {
        "★" } else {
        "☆"
    }, "local_fav_toggle", if is_fav {
        "primary" } else {
        "surface"
    }, {
        "arg": path,
        "aria_label": if is_fav {
            "Remove from favorites" } else {
            "Add to favorites"
        }
    }),], {
        "gap": 6
    }),], {
        "cls": "fmsp-exp-top fmsp-desktop-only", "gap": 10
    }));

    // 2. Clickable Windows-Style Breadcrumbs
    let crumbs = entry_model.breadcrumbs_of(path);
    let crumb_nodes = [];
    let ci = 0;
    for c in crumbs {
        if ci > 0 {
            crumb_nodes.push(ui.node("text", {
                "text": "›", "cls": "fmsp-crumb-sep"
            }, []));
        }
        crumb_nodes.push(ui.button(string(c["label"]), "local_crumb", "ghost", {
            "arg": string(c["path"]),
            "cls": "fmsp-crumb",
            "aria_label": "Go to " + string(c["label"])
        }));
        ci += 1;
    }
    right_kids.push(ui.row(crumb_nodes, {
        "cls": "fmsp-breadcrumbs fmsp-desktop-only", "gap": 2
    }));

    // 3. Readdle Toolbar: + New · Select · Paste · Sort · Segmented Grid/List Switcher
    let tool_left = [
    ui.button("+ New", "quick_open", "primary", {
        "cls": "fmsp-pill fmsp-pill-active",
        "aria_label": "Create new folder or document"
    }),
    ui.button(if is_mobile {
        "🖼 Photos" } else {
        "🖼 Pictures"
    }, "photos_open", "secondary", {
        "cls": "fmsp-pill",
        "aria_label": if is_mobile {
            "Browse iPhone Photos library" } else {
            "Open Pictures folder"
        }
    }),
    ui.button(if select_mode {
        "Done" } else {
        "☑ Select"
    }, "sel_mode_toggle", if select_mode {
        "primary" } else {
        "secondary"
    }, {
        "cls": if select_mode {
            "fmsp-pill fmsp-pill-active" } else {
            "fmsp-pill"
        }
        ,
        "aria_label": "Toggle multi-select mode"
    }),
    ];
    let clip_count = if clip_paths.len() > 0 {
        clip_paths.len()
    } elif clip_path != "" {
        1
    } else {
        0
    };

    let arrow = if sort_asc {
        " ↑" } else {
        " ↓"
    };
    let view_seg = ui.row([ui.button("☰ List", "local_view_mode", "ghost", {
        "arg": "details",
        "cls": if view_mode == "details" {
            "fmsp-seg-item fmsp-seg-active" } else {
            "fmsp-seg-item"
        }
        ,
        "aria_label": "Details list view"
    }), ui.button("⊞ Grid", "local_view_mode", "ghost", {
        "arg": "grid",
        "cls": if view_mode == "grid" {
            "fmsp-seg-item fmsp-seg-active" } else {
            "fmsp-seg-item"
        }
        ,
        "aria_label": "Icons grid view"
    }),], {
        "cls": "fmsp-seg", "gap": 2
    });

    let tool_right = [
    sort_pill("Name", "name", sort_key, arrow),
    sort_pill("Kind", "type", sort_key, arrow),
    sort_pill("Size", "size", sort_key, arrow),
    sort_pill("Date", "mtime", sort_key, arrow),
    view_seg,
    ];

    right_kids.push(ui.row([ui.row(tool_left, {
        "cls": "fmsp-toolbar-group", "gap": 6
    }), ui.row(tool_right, {
        "cls": "fmsp-toolbar-group", "gap": 6
    }),], {
        "cls": "fmsp-toolbar fmsp-desktop-only", "gap": 8
    }));

    // 3b. Sticky Clipboard Banner (Photos Gallery OR File Manager Copy/Move)
    let photos_clip_n = photos_clip_ids.len();
    if photos_clip_n > 0 or clip_count > 0 {
        let cb_title = "";
        let cb_btn = "📋 Paste Here";
        if photos_clip_n > 0 {
            let p_is_mv = photos_clip_mode == "move";
            cb_title = string(photos_clip_n) + " photo(s) from Photos ready";
            cb_btn = if p_is_mv {
                "📂 Move Here (" + string(photos_clip_n) + ")"
            } else {
                "📋 Paste Here (" + string(photos_clip_n) + ")"
            };
        } else {
            let first_clip = if clip_paths.len() > 0 {
                string(clip_paths[0]) } else {
                clip_path
            };
            cb_title = if clip_count > 1 {
                string(clip_count) + " items on clipboard"
            } else {
                entry_model.base_name(first_clip)
            };
            cb_btn = if clip_mode == "cut" {
                "📂 Move Here" } else {
                "📋 Paste Here"
            };
        }
        let cb_btns = [
        ui.node("text", {
            "text": cb_title, "cls": "fmsp-sel-count"
        }, []),
        ui.button(cb_btn, "local_paste", "primary", {
            "cls": "fmsp-pill fmsp-pill-active"
        }),
        ui.button("📁 Pick Folder", "clip_pick_folder", "secondary", {
            "cls": "fmsp-pill"
        }),
        ];
        if photos_clip_n == 0 {
            cb_btns.push(ui.button(if is_mobile {
                "🖼 To Photos" } else {
                "🖼 To Pictures"
            }, "picker_to_photos", "secondary", {
                "cls": "fmsp-pill"
            }));
        }
        cb_btns.push(ui.button("✕", "clip_clear", "ghost", {
            "cls": "fmsp-pill",
            "aria_label": "Clear clipboard"
        }));
        right_kids.push(ui.row(cb_btns, {
            "cls": "fmsp-sel-bar", "gap": 6
        }));
    }

    // 3c. Multi-Select Bulk Action Bar (Move, Copy, Photos Gallery, iPhone Files, Share, Delete)
    if select_mode {
        let sel_n = selected_paths.len();
        let sel_btns = [
        ui.node("text", {
            "text": string(sel_n) + " selected", "cls": "fmsp-sel-count"
        }, []),
        ui.button("All", "sel_all", "secondary", {
            "cls": "fmsp-pill"
        }),
        ];
        if sel_n > 0 {
            sel_btns.push(ui.button("Clear", "sel_clear", "ghost", {
                "cls": "fmsp-pill"
            }));
            sel_btns.push(ui.button("📂 Move", "sel_move_start", "primary", {
                "cls": "fmsp-pill fmsp-pill-active"
            }));
            sel_btns.push(ui.button("📋 Copy", "sel_copy_start", "secondary", {
                "cls": "fmsp-pill"
            }));
            sel_btns.push(ui.button(if is_mobile {
                "🖼 Copy to Photos" } else {
                "🖼 Copy to Pictures"
            }, "sel_photos_open", "primary", {
                "cls": "fmsp-pill fmsp-pill-active"
            }));
            sel_btns.push(ui.button("📁 Files", "sel_files_open", "secondary", {
                "cls": "fmsp-pill"
            }));
            sel_btns.push(ui.button("📤 Share", "sel_export", "secondary", {
                "cls": "fmsp-pill"
            }));
            sel_btns.push(ui.button("🗑 (" + string(sel_n) + ")", "sel_delete_ask", "danger", {
                "cls": "fmsp-pill fmsp-pill-danger"
            }));
        }
        right_kids.push(ui.row(sel_btns, {
            "cls": "fmsp-sel-bar", "gap": 6
        }));
    }

    // 4. Inline Document Viewer / Editor (when a document is open)
    let viewer_panel = build_viewer_panel();
    if viewer_panel != null {
        right_kids.push(viewer_panel);
    }

    // 5. Special Sidebar Views: Recents or Favorites
    if filter == "recents" {
        if recents.len() == 0 {
            right_kids.push(
                ui.empty(
                    "🕒",
                    "No recent documents",
                    "Files you open or edit will appear here for quick access."
                )
            );
        } else {
            let rrows = [];
            for rp in recents {
                let rs = string(rp);
                let rname = entry_model.base_name(rs);
                let re = entry_model.make_entry(rname, false, 0, rs, 0);
                rrows.push(row_comp.FileRow(re, [], "recent_open"));
            }
            right_kids.push(ui.column(rrows, {
                "cls": "fmsp-win-list", "gap": 2
            }));
        }
    } elif filter == "favorites" {
        if favorites.len() == 0 {
            right_kids.push(
                ui.empty(
                    "⭐",
                    "No favorites yet",
                    "Tap the star button in any folder to pin it here."
                )
            );
        } else {
            let frows = [];
            for fav in favorites {
                let fp = entry_model.normalize_path(string(fav));
                let flbl = entry_model.base_name(fp);
                if flbl == "" {
                    flbl = fp;
                }
                let fe = entry_model.make_entry(flbl, true, 0, fp, 0);
                frows.push(row_comp.FileRow(fe, [{
                    "icon": "★", "event": "local_fav_toggle", "arg": fp, "variant": "ghost", "label": "Unstar"
                }
                ], "local_goto"));
            }
            right_kids.push(ui.column(frows, {
                "cls": "fmsp-win-list", "gap": 2
            }));
        }
    } else {
        // 6. Standard Windows-Style File & Folder View
        if loading {
            right_kids.push(ui.spinner(24, "Reading " + path));
        }

        if not loading and state.get_or("local_error", "") != "" {
            right_kids.push(
                ui.card_text("Cannot read folder", string(state.get_or("local_error", "")))
            );
            right_kids.push(ui.button("Retry", "local_refresh", "secondary"));
        }

        if not loading and ok_state and visible.len() == 0 {
            if query != "" {
                right_kids.push(
                    ui.empty("🔍", "No matches", "Nothing matches \"" + query + "\".")
                );
            } elif filter != "all" {
                right_kids.push(
                    ui.empty(
                        "📂",
                        "No " + filter + " in this folder",
                        "Try another folder or switch back to All Files."
                    )
                );
                right_kids.push(ui.button("Show All Files", "local_filter", "secondary", {
                    "arg": "all"
                }));
            } else {
                right_kids.push(
                    ui.empty(
                        "📂",
                        "This folder is empty",
                        "Tap + to create a folder or document, or drag files here."
                    )
                );
            }
        }

        if not loading and ok_state and (
            visible.len() > 0 or (
                is_root and filter == "all" and query == "" and view_mode == "grid"
            )
        ) {
            if view_mode == "grid" {
                let tiles = [];
                if is_root and filter == "all" and query == "" and not select_mode {
                    tiles.push(doc_hub_tile("🌸", if is_mobile {
                        "Photo Albums" } else {
                        "Pictures"
                    }, if is_mobile {
                        "iPhone Photos" } else {
                        "System Folder"
                    }, "photos_open", "fmsp-hub-photos"));
                    tiles.push(doc_hub_tile("☁️", "Connections", if has_remote {
                        "Connected" } else {
                        "Wi-Fi & FTP"
                    }, "go_services", "fmsp-hub-cloud"));
                }
                for e in visible {
                    let turl = thumb_for(e);
                    let ep = entry_model.normalize_path(string(e["path"]));
                    let is_sel = selected_set.has(ep);
                    let tile_acts = if select_mode {
                        []
                    } else {
                        build_entry_actions(e, has_remote, true)
                    };
                    tiles.push(
                        row_comp.WinGridTile(
                            e,
                            tile_acts,
                            "local_open",
                            turl,
                            select_mode,
                            is_sel
                        )
                    );
                }
                right_kids.push(ui.node("column", {
                    "cls": "fmsp-win-grid"
                }, tiles));
            } else {
                right_kids.push(ui.row([ui.node("text", {
                    "text": "Name" + if sort_key == "name" {
                        arrow } else {
                        ""
                    }
                    , "cls": "fmsp-win-head-col"
                }, []), ui.node("text", {
                    "text": "Kind" + if sort_key == "type" {
                        arrow } else {
                        ""
                    }
                    , "cls": "fmsp-win-head-col"
                }, []), ui.node("text", {
                    "text": "Size" + if sort_key == "size" {
                        arrow } else {
                        ""
                    }
                    , "cls": "fmsp-win-head-col fmsp-win-col-size"
                }, []), ui.node("text", {
                    "text": "Date Modified" + if sort_key == "mtime" {
                        arrow } else {
                        ""
                    }
                    , "cls": "fmsp-win-head-col"
                }, []), ui.node("text", {
                    "text": "Actions", "cls": "fmsp-win-head-col"
                }, []),], {
                    "cls": "fmsp-details-head", "gap": 8
                }));
                let rows = [];
                for e in visible {
                    let turl = thumb_for(e);
                    let ep = entry_model.normalize_path(string(e["path"]));
                    let is_sel = selected_set.has(ep);
                    let row_acts = if select_mode {
                        []
                    } else {
                        build_entry_actions(e, has_remote, false)
                    };
                    rows.push(
                        row_comp.WinDetailsRow(
                            e,
                            row_acts,
                            "local_open",
                            turl,
                            select_mode,
                            is_sel
                        )
                    );
                }
                right_kids.push(ui.column(rows, {
                    "cls": "fmsp-win-list", "gap": 0
                }));
            }
        }
    }

    // 7. Quiet Status Footer
    right_kids.push(build_status_footer(visible, path));

    // =========================================================================
    // COMBINE 2-PANE WORKSPACE + FLOATING + BUTTON + MODALS
    // =========================================================================
    let ws_kids = [];
    if sidebar_open {
        ws_kids.push(ui.button("", "sidebar_close", "ghost", {
            "cls": "fmsp-drawer-backdrop",
            "aria_label": "Close sidebar"
        }));
    }
    ws_kids.push(ui.column(left_kids, {
        "cls": if sidebar_open {
            "fmsp-sidebar fmsp-sidebar-open"
        } else {
            "fmsp-sidebar"
        }
        ,
        "gap": 10
    }));
    ws_kids.push(ui.column(right_kids, {
        "cls": "fmsp-explorer", "gap": 12
    }));
    let workspace = ui.node("column", {
        "cls": "fmsp-workspace"
    }, ws_kids);

    let page_kids = [
    workspace,
    ui.fab("＋", "quick_open", {
        "aria_label": "Create a folder or document"
    }),
    ];

    if top_menu_open {
        let sort_lbl = if sort_key == "type" {
            "Kind"
        } elif sort_key == "size" {
            "Size"
        } elif sort_key == "mtime" {
            "Date"
        } else {
            "Name"
        };
        let vm_lbl = if view_mode == "grid" {
            "Grid" } else {
            "List"
        };
        page_kids.push(ui.button("", "top_menu_close", "ghost", {
            "cls": "fmsp-top-menu-backdrop",
            "aria_label": "Close menu"
        }));
        page_kids.push(ui.column([top_menu_row("☑", if select_mode {
            "Done Selecting" } else {
            "Select"
        }, "", "sel_mode_toggle", ""), top_menu_row(
            "📁",
            "Create Folder",
            "",
            "quick_open_kind",
            "folder"
        ), top_menu_row("📄", "Create File", "", "quick_open_kind", "file"), top_menu_row(if view_mode == "grid" {
            "⊞" } else {
            "☰"
        }, "View", vm_lbl, "local_view_toggle", ""), top_menu_row(
            "⇅",
            "Sorting",
            sort_lbl,
            "local_sort_cycle",
            ""
        ), top_menu_row("📶", "Wi-Fi Transfer", if share_link != "" {
            "Live" } else {
            ""
        }, if share_link != "" {
            "share_stop" } else {
            "share_start"
        }, ""), top_menu_row("🌐", tunnel_label, if tunnel_link != "" {
            "Live" } else {
            ""
        }, if tunnel_link != "" {
            "tunnel_stop" } else {
            "tunnel_start"
        }, ""),], {
            "cls": "fmsp-top-menu", "gap": 2
        }));
    }

    if state.get_or("quick_open", false) == true {
        let qkind = string(state.get_or("quick_kind", "folder"));
        let is_f = qkind == "file";
        let q_kids = [
        ui.text("Create New", "title"),
        ui.text("In: " + path, "mono"),
        ui.row([ui.button("📁 Folder", "quick_kind_set", if not is_f {
            "primary" } else {
            "secondary"
        }, {
            "arg": "folder",
            "cls": if not is_f {
                "fmsp-pill fmsp-pill-active grow" } else {
                "fmsp-pill grow"
            }
        }), ui.button("📄 File", "quick_kind_set", if is_f {
            "primary" } else {
            "secondary"
        }, {
            "arg": "file",
            "cls": if is_f {
                "fmsp-pill fmsp-pill-active grow" } else {
                "fmsp-pill grow"
            }
        }),], {
            "cls": "fmsp-quick-seg", "gap": 6
        }),
        ui.form([ui.input(if is_f {
            "File name (e.g. notes.txt)" } else {
            "Folder name"
        }, "quick_name_field", string(state.get_or("quick_name", "")), "text", {
            "id": "quick-name-input"
        }),], "quick_exec"),
        ];
        if is_f {
            q_kids.push(ui.row([ui.text("Quick ext:", "caption"), ui.button(".txt", "quick_ext_set", "ghost", {
                "arg": ".txt", "cls": "fmsp-pill"
            }), ui.button(".md", "quick_ext_set", "ghost", {
                "arg": ".md", "cls": "fmsp-pill"
            }), ui.button(".json", "quick_ext_set", "ghost", {
                "arg": ".json", "cls": "fmsp-pill"
            }),], {
                "gap": 6
            }));
        }
        q_kids.push(ui.row([ui.button(if is_f {
            "Create File" } else {
            "Create Folder"
        }, "quick_exec", "primary", {
            "arg": qkind, "cls": "grow"
        }), ui.button("Cancel", "quick_close", "ghost"),], {
            "gap": 8
        }));
        page_kids.push(ui.sheet(q_kids, {
            "onDismiss": "quick_close"
        }));
    }

    let act_item = state.get_map("action_item");
    if act_item.len() > 0 {
        page_kids.push(build_item_actions_sheet(act_item, is_mobile, has_remote));
    }

    let dshare = state.get_map("desktop_share_item");
    if dshare.len() > 0 {
        page_kids.push(build_desktop_share_sheet(dshare, tunnel_label));
    }

    if state.get_or("photos_sheet_open", false) == true {
        let ep_list = state.get_list("export_paths");
        let media_n = int(state.get_or("export_media_count", ep_list.len()));
        let skip_n = int(state.get_or("export_skip_count", 0));
        let sub_txt = string(media_n) + " photo/video item(s) ready to save into iPhone Photos.";
        if skip_n > 0 {
            sub_txt = string(media_n) + " photo/video item(s) ready (" + string(skip_n) + " non-media file(s) will be skipped).";
        }
        page_kids.push(ui.sheet([ui.text("Save to Photos Gallery", "title"), ui.text(sub_txt, "muted"), ui.button("🖼 Save Copy to Photos Gallery", "sel_photos_exec", "primary", {
            "arg": "copy"
        }), ui.button("🖼 Move to Photos Gallery", "sel_photos_exec", "secondary", {
            "arg": "move"
        }), ui.button("Cancel", "sel_photos_close", "ghost"),], {
            "onDismiss": "sel_photos_close"
        }));
    }

    if state.get_or("photos_browser_open", false) == true {
        page_kids.push(build_photos_panel());
    }

    if state.get_or("files_sheet_open", false) == true {
        let fp_list = state.get_list("export_paths");
        let fp_n = fp_list.len();
        page_kids.push(ui.sheet([ui.text("Save or Move to iPhone Files", "title"), ui.text(
            "Pick any folder in Apple Files (On My iPhone / iCloud Drive) for " + string(fp_n) + " item(s).",
            "muted"
        ), ui.button("📁 Move to iPhone Files", "sel_files_exec", "primary", {
            "arg": "move"
        }), ui.button("📁 Save Copy to iPhone Files", "sel_files_exec", "secondary", {
            "arg": "copy"
        }), ui.button("Cancel", "sel_files_close", "ghost"),], {
            "onDismiss": "sel_files_close"
        }));
    }

    if state.get_or("move_picker_open", false) == true {
        let p_path = string(state.get_or("picker_path", "FMSP"));
        let p_dirs = state.get_list("picker_dirs");
        let p_loading = state.get_or("picker_loading", false) == true;
        let p_mode = string(state.get_or("picker_mode", ""));
        let p_mkdir_open = state.get_or("picker_mkdir_open", false) == true;
        let is_pick_dest = p_mode == "pick_dest";
        let is_photos_paste = p_mode == "photos_paste";
        let is_cut_mode = if is_photos_paste {
            photos_clip_mode == "move"
        } else {
            string(state.get_or("clip_mode", "cut")) == "cut"
        };
        let p_title = if is_pick_dest {
            "Choose Folder"
        } elif is_cut_mode {
            "Move to"
        } elif is_photos_paste {
            "Paste to"
        } else {
            "Copy to"
        };
        let p_btn = if is_pick_dest {
            "Select"
        } elif is_cut_mode {
            "Move"
        } elif is_photos_paste {
            "Paste"
        } else {
            "Copy"
        };
        let p_is_root = p_path == "FMSP" or p_path == "/";
        let root_card_rows = [];
        if not p_is_root {
            root_card_rows.push(ui.row([ui.node("text", {
                "text": "‹", "cls": "fmsp-move-chev"
            }, []), ui.node("span", {
                "cls": "fmsp-move-ic fmsp-move-ic-root"
            }, [ui.text("📁", "body")]), ui.column([ui.node("text", {
                "text": entry_model.base_name(p_path), "cls": "fmsp-move-row-title"
            }, []), ui.node("text", {
                "text": p_path, "cls": "fmsp-move-row-sub"
            }, []),], {
                "cls": "grow", "gap": 0
            }),], {
                "cls": "fmsp-move-row",
                "gap": 12,
                "onTap": "picker_up",
                "role": "button",
                "tabindex": "0",
                "aria_label": "Parent folder"
            }));
        } else {
            root_card_rows.push(ui.row([ui.node("text", {
                "text": "›", "cls": "fmsp-move-chev"
            }, []), ui.node("span", {
                "cls": "fmsp-move-ic fmsp-move-ic-root"
            }, [ui.text("📁", "body")]), ui.node("text", {
                "text": "My Files", "cls": "fmsp-move-row-title"
            }, []),], {
                "cls": "fmsp-move-row",
                "gap": 12,
                "onTap": "picker_goto",
                "arg": p_path,
                "role": "button",
                "tabindex": "0",
                "aria_label": "My Files"
            }));
        }
        if not is_pick_dest and not is_photos_paste {
            let photos_dest_lbl = if is_mobile {
                "iPhone Photos Gallery" } else {
                "Pictures Folder"
            };
            root_card_rows.push(ui.row([ui.node("text", {
                "text": "›", "cls": "fmsp-move-chev"
            }, []), ui.node("span", {
                "cls": "fmsp-move-ic fmsp-move-ic-photos"
            }, [ui.text("🖼", "body")]), ui.node("text", {
                "text": photos_dest_lbl, "cls": "fmsp-move-row-title"
            }, []),], {
                "cls": "fmsp-move-row",
                "gap": 12,
                "onTap": "picker_to_photos",
                "role": "button",
                "tabindex": "0",
                "aria_label": photos_dest_lbl
            }));
            if is_mobile {
                root_card_rows.push(ui.row([ui.node("text", {
                    "text": "›", "cls": "fmsp-move-chev"
                }, []), ui.node("span", {
                    "cls": "fmsp-move-ic"
                }, [ui.text("📱", "body")]), ui.node("text", {
                    "text": "Apple Files", "cls": "fmsp-move-row-title"
                }, []),], {
                    "cls": "fmsp-move-row",
                    "gap": 12,
                    "onTap": "picker_to_apple_files",
                    "role": "button",
                    "tabindex": "0",
                    "aria_label": "Apple Files"
                }));
            }
        }

        let folder_card_rows = [];
        if p_loading {
            folder_card_rows.push(ui.spinner(20, "Loading folders…"));
        } elif p_dirs.len() == 0 {
            folder_card_rows.push(ui.node("text", {
                "text": "No subfolders here — tap " + p_btn + " above or 📁+ to create one.",
                "cls": "fmsp-move-empty"
            }, []));
        } else {
            for d in p_dirs {
                let dname = string(d["name"]);
                let dpath = string(d["path"]);
                folder_card_rows.push(ui.row([ui.node("text", {
                    "text": "›", "cls": "fmsp-move-chev"
                }, []), ui.node("span", {
                    "cls": "fmsp-move-ic fmsp-move-ic-folder"
                }, [ui.text("📁", "body")]), ui.node("text", {
                    "text": dname, "cls": "fmsp-move-row-title"
                }, []),], {
                    "cls": "fmsp-move-row",
                    "gap": 12,
                    "onTap": "picker_goto",
                    "arg": dpath,
                    "role": "button",
                    "tabindex": "0",
                    "aria_label": "Open " + dname
                }));
            }
        }

        let move_body_kids = [
        ui.row([ui.button("Cancel", "picker_close", "ghost", {
            "cls": "fmsp-move-pill-btn"
        }), ui.node("text", {
            "text": p_title, "cls": "fmsp-move-title"
        }, []), ui.row([ui.iconbutton("📁+", "picker_mkdir_toggle", "surface", {
            "cls": "fmsp-move-circle-btn",
            "aria_label": "New folder"
        }), ui.button(p_btn, "picker_exec", "primary", {
            "cls": "fmsp-move-action-btn"
        }),], {
            "gap": 8
        }),], {
            "cls": "fmsp-move-header", "gap": 8
        }),
        ];

        if p_mkdir_open {
            move_body_kids.push(ui.form([ui.row([ui.input("New folder name", "picker_mkdir_field", string(state.get_or("picker_mkdir_name", "")), "text", {
                "id": "picker-mkdir-input", "flex": 1
            }), ui.button("Create", "picker_mkdir_exec", "primary", {
                "cls": "fmsp-pill fmsp-pill-active"
            }),], {
                "gap": 6
            }),], "picker_mkdir_exec"));
        }

        move_body_kids.push(ui.column(root_card_rows, {
            "cls": "fmsp-move-group", "gap": 0
        }));

        move_body_kids.push(ui.node("text", {
            "text": "FOLDERS", "cls": "fmsp-move-sec-head"
        }, []));
        move_body_kids.push(ui.column(folder_card_rows, {
            "cls": "fmsp-move-group fmsp-move-scroll", "gap": 0
        }));

        if places.len() > 1 {
            let pl_rows = [];
            for pl in places {
                let plbl = string(pl["label"]);
                let ppath = string(pl["path"]);
                pl_rows.push(ui.row([ui.node("text", {
                    "text": "›", "cls": "fmsp-move-chev"
                }, []), ui.node("span", {
                    "cls": "fmsp-move-ic fmsp-move-ic-folder"
                }, [ui.text(string(pl["icon"]), "body")]), ui.node("text", {
                    "text": plbl, "cls": "fmsp-move-row-title"
                }, []),], {
                    "cls": "fmsp-move-row",
                    "gap": 12,
                    "onTap": "picker_goto",
                    "arg": ppath,
                    "role": "button",
                    "tabindex": "0",
                    "aria_label": plbl
                }));
            }
            move_body_kids.push(ui.node("text", {
                "text": "PLACES & DRIVES", "cls": "fmsp-move-sec-head"
            }, []));
            move_body_kids.push(ui.column(pl_rows, {
                "cls": "fmsp-move-group fmsp-move-scroll-sm", "gap": 0
            }));
        }

        page_kids.push(ui.sheet([ui.column(move_body_kids, {
            "cls": "fmsp-move-sheet-inner", "gap": 12
        }),], {
            "onDismiss": "picker_close"
        }));
    }

    if state.get_or("confirm_bulk_delete", false) == true and selected_paths.len() > 0 {
        page_kids.push(
            ui.confirm(
                "Delete " + string(selected_paths.len()) + " item(s)?",
                "All selected files and folders will be permanently removed.",
                "sel_delete_confirm",
                "sel_delete_cancel",
                "Delete All",
                "Cancel"
            )
        );
    }

    if state.get_or("confirm_local_delete", "") != "" {
        page_kids.push(
            ui.confirm(
                "Delete item?",
                string(state.get_or("confirm_local_delete", "")) + " will be permanently removed from disk.",
                "local_delete_confirm",
                "local_delete_cancel",
                "Delete",
                "Cancel"
            )
        );
    }

    if string(state.get_or("rename_local_target", "")) != "" {
        page_kids.push(ui.dialog("Rename", "New name for " + string(state.get_or("rename_local_target", "")), [ui.input("New name", "local_rename_field", string(state.get_or("rename_local_name", "")), "text", {
            "id": "local-rename-input", "flex": 1
        }), ui.row([ui.button("Rename", "local_rename_exec", "primary"), ui.button("Cancel", "local_rename_cancel", "secondary")], {
            "gap": 8
        })], "local_rename_cancel"));
    }

    let props_item = state.get_map("props_item");
    if props_item.len() > 0 {
        page_kids.push(ui.dialog(string(props_item["glyph"]) + " " + string(props_item["name"]), "Kind: " + string(props_item["type"]) + " · Size: " + string(props_item["size_label"]) + " · Modified: " + string(props_item["modified_label"]), [ui.text(string(props_item["path"]), "mono"), ui.row([ui.button("Open Externally", "local_open_system", "primary", {
            "arg": string(props_item["path"])
        }), ui.button("Done", "local_props_close", "secondary"),], {
            "gap": 8
        }),], "local_props_close"));
    }

    if state.get_or("confirm_editor_close", false) == true {
        page_kids.push(
            ui.confirm(
                "Discard changes?",
                "Your unsaved edits will be lost.",
                "editor_discard",
                "editor_keep",
                "Discard",
                "Keep editing"
            )
        );
    }
    if state.get_or("confirm_editor_leave", false) == true {
        page_kids.push(
            ui.confirm(
                "Leave without saving?",
                "Your unsaved edits will be lost.",
                "editor_leave_discard",
                "editor_leave_cancel",
                "Discard",
                "Keep editing"
            )
        );
    }

    let tmsg = string(state.get_or("toast_msg", ""));
    if tmsg != "" {
        page_kids.push(
            ui.toast(tmsg, string(state.get_or("toast_variant", "info")), "dismiss_toast")
        );
    }
    return ui.page(page_kids);
}

fn side_head(t: string) -> map {
    return ui.node("text", {
        "text": t, "cls": "fmsp-side-head"
    }, []);
}

fn side_item(
    icon: string,
    label: string,
    count: string,
    event: string,
    arg: string,
    active: bool
) -> map {
    let kids = [
    ui.text(icon, "body"),
    ui.node("text", {
        "text": label, "cls": "fmsp-place-label"
    }, []),
    ];
    if count != "" {
        kids.push(ui.node("text", {
            "text": count, "cls": "fmsp-place-count"
        }, []));
    }
    let props = {
        "cls": if active {
            "fmsp-place-row fmsp-place-active" } else {
            "fmsp-place-row"
        }
        ,
        "gap": 10,
        "onTap": event,
        "role": "button",
        "tabindex": "0",
        "aria_label": label
    };
    if arg != "" {
        props["arg"] = arg;
    }
    return ui.row(kids, props);
}

fn build_entry_actions(e: map, has_remote: bool, compact: bool) -> list {
    let ep = string(e["path"]);
    let is_d = e["is_dir"] == true;
    let acts = [];
    if not compact {
        if not is_d and has_remote {
            acts.push({
                "icon": "☁️", "event": "local_send_to_remote", "arg": ep, "variant": "ghost", "label": "Send to FTP", "cls": "fmsp-act-desktop"
            });
        }
        acts.push({
            "icon": "📋", "event": "sel_copy_single", "arg": ep, "variant": "ghost", "label": "Copy to Folder", "cls": "fmsp-act-desktop"
        });
        acts.push({
            "icon": "📂", "event": "sel_move_single", "arg": ep, "variant": "ghost", "label": "Move to Folder", "cls": "fmsp-act-desktop"
        });
        acts.push({
            "icon": "📤", "event": "sel_share_single", "arg": ep, "variant": "ghost", "label": "Share", "cls": "fmsp-act-desktop"
        });
        acts.push({
            "icon": "✏️", "event": "local_rename_ask", "arg": ep, "variant": "ghost", "label": "Rename", "cls": "fmsp-act-desktop"
        });
        acts.push({
            "icon": "🗑️", "event": "local_delete_ask", "arg": ep, "variant": "ghost", "label": "Delete", "cls": "fmsp-act-desktop"
        });
    }
    acts.push({
        "icon": "⋯", "event": "item_actions_open", "arg": ep, "variant": "ghost", "label": "More actions", "cls": "fmsp-action-more"
    });
    return acts;
}

fn build_item_actions_sheet(item: map, is_mobile: bool, has_remote: bool) -> map {
    let ep = string(item["path"]);
    let name = string(item["name"]);
    let is_d = item["is_dir"] == true;
    let cat = string(item["cat"]);
    let slbl = string(item["size_label"]);
    let lname = name.lower();
    let kids = [
    ui.row([ui.column([ui.text(name, "title"), ui.text(if slbl != "" {
        slbl + " · " + ep } else {
        ep
    }, "caption"),], {
        "cls": "grow", "gap": 2
    }), ui.button("Close", "item_actions_close", "ghost"),], {
        "gap": 8
    }),
    ];

    let rows = [];
    rows.push(ui.button("📋 Copy to Folder…", "sel_copy_single", "secondary", {
        "arg": ep, "cls": "fmsp-act-row"
    }));
    rows.push(ui.button("📂 Move to Folder…", "sel_move_single", "secondary", {
        "arg": ep, "cls": "fmsp-act-row"
    }));
    if not is_d and (cat == "image" or cat == "video") {
        rows.push(ui.button(if is_mobile {
            "🖼 Copy to Photos Gallery" } else {
            "🖼 Copy to Pictures"
        }, "sel_photos_single", "primary", {
            "arg": ep, "cls": "fmsp-act-row"
        }));
    }
    rows.push(ui.button("📤 Share", "sel_share_single", "secondary", {
        "arg": ep, "cls": "fmsp-act-row"
    }));
    rows.push(ui.button("📄 Duplicate", "local_duplicate", "ghost", {
        "arg": ep, "cls": "fmsp-act-row"
    }));
    if not is_d and has_remote {
        rows.push(ui.button("☁️ Send to FTP", "local_send_to_remote", "ghost", {
            "arg": ep, "cls": "fmsp-act-row"
        }));
    }
    if not is_mobile and not is_d {
        if lname.ends_with(".zip") {
            rows.push(ui.button("📦 Extract Archive", "local_unzip", "ghost", {
                "arg": ep, "cls": "fmsp-act-row"
            }));
        } else {
            rows.push(ui.button("🗜 Compress to Zip", "local_zip", "ghost", {
                "arg": ep, "cls": "fmsp-act-row"
            }));
        }
        rows.push(ui.button("ℹ️ File Info", "local_props_open", "ghost", {
            "arg": ep, "cls": "fmsp-act-row"
        }));
    }
    rows.push(ui.button("✏️ Rename", "local_rename_ask", "ghost", {
        "arg": ep, "cls": "fmsp-act-row"
    }));
    rows.push(ui.button("🗑️ Delete", "local_delete_ask", "danger", {
        "arg": ep, "cls": "fmsp-act-row"
    }));

    kids.push(ui.column(rows, {
        "cls": "fmsp-act-sheet-list", "gap": 6
    }));
    return ui.sheet(kids, {
        "onDismiss": "item_actions_close"
    });
}

fn build_desktop_share_sheet(item: map, tunnel_label: string) -> map {
    let name = string(item["name"]);
    let ep = string(item["path"]);
    return ui.sheet([ui.row([ui.column([ui.text("Share " + name, "title"), ui.text(ep, "mono"),], {
        "cls": "grow", "gap": 2
    }), ui.button("Done", "desktop_share_close", "ghost"),], {
        "gap": 8
    }), ui.column([ui.button("📂 Reveal in Explorer / Finder", "desktop_share_reveal", "primary", {
        "cls": "fmsp-act-row"
    }), ui.button("📋 Copy File Path", "desktop_share_copy_path", "secondary", {
        "cls": "fmsp-act-row"
    }), ui.button("📶 Share Folder over Wi-Fi Transfer", "desktop_share_wifi", "secondary", {
        "cls": "fmsp-act-row"
    }), ui.button("🌐 Share Worldwide via " + tunnel_label, "desktop_share_tunnel", "secondary", {
        "cls": "fmsp-act-row"
    }),], {
        "cls": "fmsp-act-sheet-list", "gap": 6
    }),], {
        "onDismiss": "desktop_share_close"
    });
}

fn build_viewer_panel() -> any {
    let vpath = string(state.get_or("viewer_path", state.get_or("editor_path", "")));
    if vpath == "" {
        return null;
    }
    let vkind = string(state.get_or("viewer_kind", "text"));
    let vprops = state.get_map("viewer_props");
    let vname = entry_model.base_name(vpath);
    let meta = "";
    if vprops.len() > 0 {
        meta = string(vprops["type"]) + " · " + string(vprops["size_label"]) + " · " + string(vprops["modified_label"]);
    }
    let head_btns = [];
    if vkind == "image" or vkind == "video" {
        head_btns.push(ui.button("🖼 Copy to Photos", "sel_photos_single", "primary", {
            "arg": vpath, "cls": "fmsp-pill fmsp-pill-active"
        }));
    }
    head_btns.push(ui.button("📂 Move", "sel_move_single", "secondary", {
        "arg": vpath, "cls": "fmsp-pill"
    }));
    head_btns.push(ui.button("📤 Share", "sel_share_single", "secondary", {
        "arg": vpath, "cls": "fmsp-pill"
    }));
    head_btns.push(ui.button("Open Externally", "local_open_system", "secondary", {
        "arg": vpath, "cls": "fmsp-pill"
    }));
    head_btns.push(ui.button("Done", "viewer_close", "ghost", {
        "cls": "fmsp-pill"
    }));
    let kids = [
    ui.row([ui.column([ui.text(vname, "title"), ui.text(meta, "caption"),], {
        "gap": 2, "cls": "grow"
    }), ui.row(head_btns, {
        "cls": "fmsp-viewer-head-acts", "gap": 6
    }),], {
        "cls": "fmsp-viewer-head", "gap": 8
    }),
    ];

    let verr = string(state.get_or("viewer_error", state.get_or("editor_error", "")));
    if verr != "" {
        kids.push(ui.card_text("Cannot preview document", verr));
        return ui.column(kids, {
            "cls": "fmsp-viewer", "gap": 10
        });
    }

    if vkind == "text" {
        let mode = string(state.get_or("viewer_mode", "edit"));
        let txt = string(state.get_or("editor_text", ""));
        let dirty = state.get_or("editor_dirty", false) == true;
        if mode == "preview" {
            kids.push(ui.node("text", {
                "text": txt, "cls": "fmsp-viewer-pre"
            }, []));
            kids.push(ui.row([ui.button("Edit", "viewer_toggle_mode", "primary"),], {
                "gap": 8
            }));
        } else {
            kids.push(ui.form([ui.textarea("Document content", "editor_change", txt, {
                "id": "fmsp-editor", "cls": "fmsp-editor-area", "min_height": 420
            }), ui.row([ui.button(if dirty {
                "Save *" } else {
                "Save"
            }, "editor_save", "primary"), ui.button("Preview", "viewer_toggle_mode", "secondary"), ui.button("Close", "editor_close", "ghost"),], {
                "gap": 8
            }),], "editor_save"));
        }
    } else if vkind == "image" {
        let src = string(state.get_or("viewer_image_src", ""));
        if src != "" {
            kids.push(ui.image(src, {
                "cls": "fmsp-viewer-img", "alt": vname
            }));
        }
    } else if vkind == "video" {
        let murl = string(state.get_or("viewer_media_url", ""));
        let fallback_kids = [];
        if murl != "" {
            fallback_kids.push(
                ui.html(
                    "<video class=\"fmsp-viewer-video\" controls playsinline preload=\"metadata\" src=\"" + murl + "\"></video>"
                )
            );
        } else {
            fallback_kids.push(ui.text("Loading video player…", "muted"));
        }
        kids.push(ui.column(fallback_kids, {
            "id": "fmsp-media-host", "cls": "fmsp-media-host", "gap": 8
        }));
    } else if vkind == "audio" {
        let murl = string(state.get_or("viewer_media_url", ""));
        let audio_host_kids = [];
        if murl != "" {
            audio_host_kids.push(
                ui.html(
                    "<audio class=\"fmsp-viewer-audio\" controls preload=\"metadata\" src=\"" + murl + "\"></audio>"
                )
            );
        } else {
            audio_host_kids.push(ui.text("Loading audio player…", "muted"));
        }
        kids.push(ui.card([ui.row([ui.node("span", {
            "cls": "fmsp-icon-tile fmsp-media", "role": "img", "aria_label": "Audio"
        }, [ui.text("🎵", "body")]), ui.column([ui.text(vname, "title"), ui.text(meta, "caption"),], {
            "gap": 2
        }),], {
            "gap": 12
        }), ui.column(audio_host_kids, {
            "id": "fmsp-media-host", "cls": "fmsp-media-host", "gap": 6
        }),], {
            "cls": "fmsp-audio-card", "padding": 14
        }));
    } else if vkind == "pdf" {
        kids.push(ui.column([ui.text("Loading PDF document…", "muted"),], {
            "id": "fmsp-media-host", "cls": "fmsp-media-host", "gap": 8
        }));
    } else if vkind == "zip" {
        let zentries = state.get_list("viewer_zip_entries");
        kids.push(
            ui.text(string(zentries.len()) + " item(s) inside archive:", "caption")
        );
        let zlines = [];
        for z in zentries {
            zlines.push(ui.text("• " + string(z), "mono"));
        }
        if zlines.len() > 0 {
            kids.push(ui.card(zlines, {
                "padding": 10
            }));
        }
        kids.push(ui.row([ui.button("Extract All Here", "viewer_extract_zip", "primary"),], {
            "gap": 8
        }));
    } else {
        kids.push(
            ui.text("Tap \"Open Externally\" to view this document in your system app.", "muted")
        );
        kids.push(ui.text(vpath, "mono"));
    }

    return ui.column(kids, {
        "cls": "fmsp-viewer", "gap": 10
    });
}

fn sort_pill(label: string, key: string, active_key: string, arrow: string) -> map {
    let is_act = key == active_key;
    return ui.button(label + if is_act {
        arrow } else {
        ""
    }, "local_sort", "ghost", {
        "arg": key,
        "cls": if is_act {
            "fmsp-pill fmsp-pill-active" } else {
            "fmsp-pill"
        }
        ,
        "aria_label": "Sort by " + label
    });
}

fn thumb_for(e: map) -> string {
    if e.has("thumb_src") {
        return string(e["thumb_src"]);
    }
    return "";
}

fn is_picked(sel: list, id: string) -> bool {
    for s in sel {
        if string(s) == id {
            return true;
        }
    }
    return false;
}

fn fmt_video_dur(sec: int) -> string {
    if sec <= 0 {
        return "";
    }
    let m = sec / 60;
    let s = sec - (m * 60);
    let ss = if s < 10 {
        "0" + string(s) } else {
        string(s)
    };
    return string(m) + ":" + ss;
}

// Full Photos library browser: album chips, thumbnail grid with multi-select,
// pagination, and Copy / Move into the current FMSP folder.
fn build_photos_panel() -> map {
    let albums = state.peek_list("photos_albums");
    let items = state.peek_list("photos_items");
    let sel = state.peek_list("photos_selected");
    let cur_album = string(state.get_or("photos_album", "recent"));
    let loading = state.get_or("photos_loading", false) == true;
    let loading_more = state.get_or("photos_loading_more", false) == true;
    let importing = state.get_or("photos_importing", false) == true;
    let has_more = state.get_or("photos_has_more", false) == true;
    let total = int(state.get_or("photos_total", items.len()));
    let sel_n = sel.len();

    let chips = [];
    for a in albums {
        let aid = string(a["id"]);
        let active = aid == cur_album;
        chips.push(ui.button(string(a["title"]) + " (" + string(a["count"]) + ")", "photos_pick_album", if active {
            "primary" } else {
            "secondary"
        }, {
            "arg": aid,
            "cls": if active {
                "fmsp-pill fmsp-pill-active fmsp-photo-chip" } else {
                "fmsp-pill fmsp-photo-chip"
            }
            ,
        }));
    }

    let cells = [];
    for it in items {
        let id = string(it["id"]);
        let picked = is_picked(sel, id);
        let is_video = string(it["kind"]) == "video";
        let dur = if it.has("duration") {
            int(it["duration"]) } else {
            0
        };
        let src = string(it["thumb_src"]);
        let cell_kids = [];
        if src != "" {
            cell_kids.push(ui.image(src, {
                "cls": "fmsp-photo-img", "alt": "Photo"
            }));
        } else {
            cell_kids.push(ui.text(if is_video {
                "🎬" } else {
                "🖼"
            }, "body"));
        }
        if is_video {
            let dtxt = fmt_video_dur(dur);
            let vlbl = if dtxt != "" {
                "▶ " + dtxt } else {
                "▶"
            };
            cell_kids.push(ui.node("span", {
                "cls": "fmsp-photo-vid"
            }, [ui.text(vlbl, "caption")]));
        }
        cell_kids.push(ui.node("span", {
            "cls": if picked {
                "fmsp-photo-chk fmsp-photo-chk-on" } else {
                "fmsp-photo-chk"
            }
        }, [ui.text(if picked {
            "✓" } else {
            ""
        }, "caption")]));
        cells.push(ui.card(cell_kids, {
            "onTap": "photos_toggle",
            "arg": id,
            "cls": if picked {
                "fmsp-photo-cell fmsp-photo-picked" } else {
                "fmsp-photo-cell"
            }
            ,
        }));
    }

    let body = [];
    if loading {
        body.push(ui.spinner(20, "Loading your Photos library…"));
    } else if items.len() == 0 {
        body.push(ui.text("No photos or videos in this album.", "muted"));
    } else {
        body.push(ui.column(cells, {
            "cls": "fmsp-photo-grid", "gap": 4
        }));
        if has_more {
            if loading_more {
                body.push(ui.spinner(18, "Loading more photos…"));
            } else {
                body.push(ui.button("Load More (" + string(items.len()) + " of " + string(total) + ")", "photos_load_more", "secondary", {
                    "cls": "fmsp-pill"
                }));
            }
        }
    }

    let dest = string(
        state.get_or("photos_dest_path", state.get_or("local_path", "FMSP"))
    );
    let dest_row = ui.row([ui.text("Destination: " + dest, "mono"), ui.flex_spacer(), ui.button("Change…", "photos_pick_dest", "secondary", {
        "cls": "fmsp-pill"
    }),], {
        "cls": "fmsp-photo-dest-row", "gap": 6
    });
    let sel_bar = ui.row([ui.text(
        string(sel_n) + " selected · " + string(total) + " total",
        "caption"
    ), ui.flex_spacer(), ui.button("Select All", "photos_select_all", "ghost", {
        "cls": "fmsp-pill"
    }), ui.button("Clear", "photos_clear_sel", "ghost", {
        "cls": "fmsp-pill"
    }),], {
        "gap": 6
    });

    let copy_lbl = if sel_n > 0 {
        "📋 Copy (" + string(sel_n) + ") to Files"
    } else {
        "📋 Copy to Files"
    };
    let move_lbl = if sel_n > 0 {
        "📂 Move (" + string(sel_n) + ") to Files"
    } else {
        "📂 Move to Files"
    };
    let foot_cls = if sel_n == 0 {
        "fmsp-photo-footer fmsp-btn-disabled" } else {
        "fmsp-photo-footer"
    };

    let footer = if importing {
        ui.spinner(20, "Importing selected items to " + dest + "…")
    } else {
        ui.row([ui.button(copy_lbl, "photos_import", "primary", {
            "arg": "copy"
        }), ui.button(move_lbl, "photos_import", "secondary", {
            "arg": "move"
        }),], {
            "cls": foot_cls, "gap": 8
        })
    };

    let head_right = [];
    if sel_n > 0 and not importing {
        head_right.push(ui.button("📋 Copy (" + string(sel_n) + ")", "photos_import", "primary", {
            "arg": "copy", "cls": "fmsp-pill fmsp-pill-active"
        }));
    }
    head_right.push(ui.button("Done", "photos_close", "ghost"));

    return ui.sheet([ui.row([ui.column([ui.text("iPhone Photos", "title"),], {
        "cls": "grow"
    }), ui.row(head_right, {
        "gap": 6
    }),], {
        "gap": 8
    }), dest_row, ui.row(chips, {
        "cls": "fmsp-photo-albums", "gap": 6
    }), sel_bar, ui.column(body, {
        "cls": "fmsp-photo-body", "gap": 8
    }), footer,], {
        "onDismiss": "photos_close"
    });
}

fn doc_hub_tile(icon: string, title: string, sub: string, event: string, tone_cls: string) -> map {
    return ui.column([ui.node("span", {
        "cls": "fmsp-icon-tile fmsp-icon-lg " + tone_cls,
        "role": "img",
        "aria_label": title
    }, [ui.text(icon, "body")]), ui.node("text", {
        "text": title, "cls": "fmsp-tile-name"
    }, []), ui.node("text", {
        "text": sub, "cls": "fmsp-tile-sub"
    }, []),], {
        "cls": "fmsp-win-tile fmsp-hub-tile",
        "gap": 4,
        "onTap": event,
        "role": "button",
        "tabindex": "0",
        "aria_label": title
    });
}

fn top_menu_row(icon: string, label: string, sub: string, event: string, arg: string) -> map {
    let mid_kids = [
    ui.node("text", {
        "text": label, "cls": "fmsp-top-menu-label"
    }, []),
    ];
    if sub != "" {
        mid_kids.push(ui.node("text", {
            "text": sub, "cls": "fmsp-top-menu-sub"
        }, []));
    }
    let props = {
        "cls": "fmsp-top-menu-row",
        "gap": 12,
        "onTap": event,
        "role": "button",
        "tabindex": "0",
        "aria_label": label
    };
    if arg != "" {
        props["arg"] = arg;
    }
    return ui.row([ui.node("span", {
        "cls": "fmsp-top-menu-ic"
    }, [ui.text(icon, "body")]), ui.column(mid_kids, {
        "cls": "grow", "gap": 1
    }),], props);
}

fn build_my_files_group(
    all_n: int,
    recents_n: int,
    favorites_n: int,
    folders_n: int,
    images_n: int,
    videos_n: int,
    audio_n: int,
    docs_n: int,
    filter: string,
    is_mobile: bool
) -> map {
    let os_counts = state.peek_map("os_cat_counts");
    let has_os = not is_mobile and os_counts.has("folders");
    let fn_n = if has_os {
        int(os_counts["folders"]) } else {
        folders_n
    };
    let in_n = if has_os {
        int(os_counts["images"]) } else {
        images_n
    };
    let vn_n = if has_os {
        int(os_counts["videos"]) } else {
        videos_n
    };
    let an_n = if has_os {
        int(os_counts["audio"]) } else {
        audio_n
    };
    let dn_n = if has_os {
        int(os_counts["docs"]) } else {
        docs_n
    };
    let items = [
    side_head("My Files"),
    side_item("🗂", "All Files", string(all_n), "local_filter", "all", filter == "all"),
    side_item("🕒", "Recents", string(recents_n), "local_filter", "recents", filter == "recents"),
    side_item(
        "⭐",
        "Favorites",
        string(favorites_n),
        "local_filter",
        "favorites",
        filter == "favorites"
    ),
    side_item("📁", "Folders", string(fn_n), "local_filter", "folders", filter == "folders"),
    side_item("🖼", "Images", string(in_n), "local_filter", "images", filter == "images"),
    side_item("🎬", "Videos", string(vn_n), "local_filter", "videos", filter == "videos"),
    side_item("🎵", "Audio", string(an_n), "local_filter", "audio", filter == "audio"),
    side_item("📄", "Documents", string(dn_n), "local_filter", "docs", filter == "docs"),
    ];
    return ui.column(items, {
        "cls": "fmsp-side-group", "gap": 2
    });
}

fn build_status_footer(visible: list, path: string) -> map {
    let vf = 0;
    let vd = 0;
    for ve in visible {
        if ve["is_dir"] == true {
            vd += 1;
        } else {
            vf += 1;
        }
    }
    return ui.row([ui.text(
        string(visible.len()) + " items · " + string(vd) + " folders, " + string(vf) + " files",
        "caption"
    ), ui.text(path, "mono"),], {
        "cls": "fmsp-statusbar", "gap": 8
    });
}

fn search_row(placeholder: string, event: string, value: string) -> map {
    return ui.row([ui.text("🔍", "caption"), ui.input(placeholder, event, value, "search", {
        "aria_label": placeholder
    })], {
        "cls": "fmsp-search",
        "gap": 6
    });
}
