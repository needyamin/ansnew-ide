// workspace/fmsp/app.mt
// Thin MVC Composition Root for FMSP — binds Store, Cache, Repository,
// Service, Controller, schema migrations, routes, and named handlers.
//
// NOTE: handlers are registered in a loop, not a fluent chain. Spid3r
// hangs when a builder chain grows past ~21 chained calls, and FMSP
// has 40 named handlers (see bugs.html BUG-37).
//
// Check arch:    spid3r run studio.mt check examples/fmsp --arch
// Run tests:     spid3r run studio.mt test fmsp
// Run natively:  spid3r run studio.mt run examples/fmsp
// Build web:     spid3r run studio.mt build examples/fmsp --target web

import "studio/App" as appkit;
import "studio/Cache" as cache_mod;
import "studio/Storage" as storage;
import "studio/Store" as store_mod;
import "config/AppConfig" as cfg;
import "controllers/FmspController" as fmsp_ctrl;
import "repositories/ConnectionRepository" as conn_repo;
import "services/FmspService" as fmsp_svc;
import "views/ConnectionsView" as conn_view;
import "views/LocalView" as local_view;

fn build_container() {
    let c = store_mod.Container();
    c.bind("store", (_x) => storage.default_store(), "singleton");
    c.bind("cache", (_x) => cache_mod.MemoryCache(64, cfg.CACHE_TTL_MS), "singleton");
    c.bind("repo", (di) => conn_repo.StoreConnRepo(di.resolve("store")), "singleton");
    c.bind(
        "svc",
        (di) => fmsp_svc.FmspService(di.resolve("repo"), di.resolve("cache")),
        "singleton"
    );
    return c;
}

public fn studio_app() {
    let di = build_container();
    fmsp_ctrl.bind(di.resolve("svc"));
    let app = appkit.App(cfg.APP_NAME, cfg.BUNDLE_ID, cfg.APP_VERSION)
    .data_dir(cfg.data_dir())
    .page("My Files", local_view.LocalView)
    .page("Files", local_view.LocalView)
    .page("Connections", conn_view.ConnectionsView)
    .boot(() => {
        storage.migrate(cfg.SCHEMA_VERSION, (_from, data) => data);
        fmsp_ctrl.on_boot();
    })
    .on_ready(() => {
        fmsp_ctrl.on_ready();
    })
    .tab_pages([{
        "label": "My Files", "icon": "📁"
    }, {
        "label": "Connections", "icon": "☁️"
    },])
    .on_file_drop(fmsp_ctrl.on_file_drop);
    let handlers = [
    ["conn_field", fmsp_ctrl.on_conn_field],
    ["conn_edit", fmsp_ctrl.on_conn_edit],
    ["conn_cancel_edit", fmsp_ctrl.on_conn_cancel_edit],
    ["conn_save", fmsp_ctrl.on_conn_save],
    ["conn_delete", fmsp_ctrl.on_conn_delete],
    ["conn_confirm_delete", fmsp_ctrl.on_conn_confirm_delete],
    ["conn_cancel_delete", fmsp_ctrl.on_conn_cancel_delete],
    ["conn_connect", fmsp_ctrl.on_conn_connect],
    ["go_services", fmsp_ctrl.on_go_services],
    ["go_ftp", fmsp_ctrl.on_go_ftp],
    ["sidebar_toggle", fmsp_ctrl.on_sidebar_toggle],
    ["sidebar_close", fmsp_ctrl.on_sidebar_close],
    ["local_search_field", fmsp_ctrl.on_local_search_field],
    ["local_filter", fmsp_ctrl.on_local_filter],
    ["conn_search_field", fmsp_ctrl.on_conn_search_field],
    ["quick_open", fmsp_ctrl.on_quick_open],
    ["quick_open_kind", fmsp_ctrl.on_quick_open_kind],
    ["top_menu_toggle", fmsp_ctrl.on_top_menu_toggle],
    ["top_menu_close", fmsp_ctrl.on_top_menu_close],
    ["search_toggle", fmsp_ctrl.on_search_toggle],
    ["local_view_toggle", fmsp_ctrl.on_local_view_toggle],
    ["local_sort_cycle", fmsp_ctrl.on_local_sort_cycle],
    ["quick_close", fmsp_ctrl.on_quick_close],
    ["quick_name_field", fmsp_ctrl.on_quick_name_field],
    ["quick_exec", fmsp_ctrl.on_quick_exec],
    ["conn_add_open", fmsp_ctrl.on_conn_add_open],
    ["conn_add_close", fmsp_ctrl.on_conn_add_close],
    ["share_start", fmsp_ctrl.on_share_start],
    ["share_open", fmsp_ctrl.on_share_open],
    ["share_copy", fmsp_ctrl.on_share_copy],
    ["share_stop", fmsp_ctrl.on_share_stop],
    ["share_native_started", fmsp_ctrl.on_share_native_started],
    ["share_native_stopped", fmsp_ctrl.on_share_native_stopped],
    ["tunnel_start", fmsp_ctrl.on_tunnel_start],
    ["tunnel_open", fmsp_ctrl.on_tunnel_open],
    ["tunnel_copy", fmsp_ctrl.on_tunnel_copy],
    ["tunnel_stop", fmsp_ctrl.on_tunnel_stop],
    ["tunnel_native_started", fmsp_ctrl.on_tunnel_native_started],
    ["tunnel_native_stopped", fmsp_ctrl.on_tunnel_native_stopped],
    ["ios_fs_listed", fmsp_ctrl.on_ios_fs_listed],
    ["ios_fs_opened", fmsp_ctrl.on_ios_fs_opened],
    ["ios_fs_op_done", fmsp_ctrl.on_ios_fs_op_done],
    ["ios_fs_picker_listed", fmsp_ctrl.on_ios_fs_picker_listed],
    ["sel_photos_open", fmsp_ctrl.on_sel_photos_open],
    ["sel_photos_close", fmsp_ctrl.on_sel_photos_close],
    ["sel_photos_exec", fmsp_ctrl.on_sel_photos_exec],
    ["sel_files_open", fmsp_ctrl.on_sel_files_open],
    ["sel_files_close", fmsp_ctrl.on_sel_files_close],
    ["sel_files_exec", fmsp_ctrl.on_sel_files_exec],
    ["sel_photos_single", fmsp_ctrl.on_sel_photos_single],
    ["photos_open", fmsp_ctrl.on_photos_open],
    ["photos_close", fmsp_ctrl.on_photos_close],
    ["photos_pick_album", fmsp_ctrl.on_photos_pick_album],
    ["photos_load_more", fmsp_ctrl.on_photos_load_more],
    ["photos_select_all", fmsp_ctrl.on_photos_select_all],
    ["photos_clear_sel", fmsp_ctrl.on_photos_clear_sel],
    ["photos_toggle", fmsp_ctrl.on_photos_toggle],
    ["photos_import", fmsp_ctrl.on_photos_import],
    ["photos_import_done", fmsp_ctrl.on_photos_import_done],
    ["photos_albums_loaded", fmsp_ctrl.on_photos_albums_loaded],
    ["photos_assets_loaded", fmsp_ctrl.on_photos_assets_loaded],
    ["sel_move_single", fmsp_ctrl.on_sel_move_single],
    ["picker_goto", fmsp_ctrl.on_picker_goto],
    ["picker_up", fmsp_ctrl.on_picker_up],
    ["picker_exec", fmsp_ctrl.on_picker_exec],
    ["picker_mkdir_field", fmsp_ctrl.on_picker_mkdir_field],
    ["picker_mkdir_toggle", fmsp_ctrl.on_picker_mkdir_toggle],
    ["picker_mkdir_exec", fmsp_ctrl.on_picker_mkdir_exec],
    ["picker_close", fmsp_ctrl.on_picker_close],
    ["remote_refresh", fmsp_ctrl.on_remote_refresh],
    ["remote_add_open", fmsp_ctrl.on_remote_add_open],
    ["remote_add_close", fmsp_ctrl.on_remote_add_close],
    ["remote_enter", fmsp_ctrl.on_remote_enter],
    ["remote_up", fmsp_ctrl.on_remote_up],
    ["remote_mkdir_field", fmsp_ctrl.on_remote_mkdir_field],
    ["remote_mkdir", fmsp_ctrl.on_remote_mkdir],
    ["remote_delete_ask", fmsp_ctrl.on_remote_delete_ask],
    ["remote_delete_confirm", fmsp_ctrl.on_remote_delete_confirm],
    ["remote_delete_cancel", fmsp_ctrl.on_remote_delete_cancel],
    ["remote_download", fmsp_ctrl.on_remote_download],
    ["remote_upload_field", fmsp_ctrl.on_remote_upload_field],
    ["remote_upload", fmsp_ctrl.on_remote_upload],
    ["remote_rename_ask", fmsp_ctrl.on_remote_rename_ask],
    ["remote_rename_field", fmsp_ctrl.on_remote_rename_field],
    ["remote_rename_exec", fmsp_ctrl.on_remote_rename_exec],
    ["remote_rename_cancel", fmsp_ctrl.on_remote_rename_cancel],
    ["local_open", fmsp_ctrl.on_local_open],
    ["local_up", fmsp_ctrl.on_local_up],
    ["local_back", fmsp_ctrl.on_local_back],
    ["local_forward", fmsp_ctrl.on_local_forward],
    ["local_goto", fmsp_ctrl.on_local_goto],
    ["local_crumb", fmsp_ctrl.on_local_crumb],
    ["local_view_mode", fmsp_ctrl.on_local_view_mode],
    ["local_sort", fmsp_ctrl.on_local_sort],
    ["local_copy_clip", fmsp_ctrl.on_local_copy_clip],
    ["local_cut_clip", fmsp_ctrl.on_local_cut_clip],
    ["local_paste", fmsp_ctrl.on_local_paste],
    ["clip_clear", fmsp_ctrl.on_clip_clear],
    ["clip_pick_folder", fmsp_ctrl.on_clip_pick_folder],
    ["picker_to_photos", fmsp_ctrl.on_picker_to_photos],
    ["picker_to_apple_files", fmsp_ctrl.on_picker_to_apple_files],
    ["sel_mode_toggle", fmsp_ctrl.on_sel_mode_toggle],
    ["sel_toggle", fmsp_ctrl.on_sel_toggle],
    ["sel_all", fmsp_ctrl.on_sel_all],
    ["sel_clear", fmsp_ctrl.on_sel_clear],
    ["sel_move_start", fmsp_ctrl.on_sel_move_start],
    ["sel_copy_start", fmsp_ctrl.on_sel_copy_start],
    ["sel_copy_single", fmsp_ctrl.on_sel_copy_single],
    ["sel_share_single", fmsp_ctrl.on_sel_share_single],
    ["item_actions_open", fmsp_ctrl.on_item_actions_open],
    ["item_actions_close", fmsp_ctrl.on_item_actions_close],
    ["quick_kind_set", fmsp_ctrl.on_quick_kind_set],
    ["quick_ext_set", fmsp_ctrl.on_quick_ext_set],
    ["ios_fs_picker_mkdir_done", fmsp_ctrl.on_ios_fs_picker_mkdir_done],
    ["photos_pick_dest", fmsp_ctrl.on_photos_pick_dest],
    ["desktop_share_close", fmsp_ctrl.on_desktop_share_close],
    ["desktop_share_reveal", fmsp_ctrl.on_desktop_share_reveal],
    ["desktop_share_copy_path", fmsp_ctrl.on_desktop_share_copy_path],
    ["desktop_share_wifi", fmsp_ctrl.on_desktop_share_wifi],
    ["desktop_share_tunnel", fmsp_ctrl.on_desktop_share_tunnel],
    ["sel_export", fmsp_ctrl.on_sel_export],
    ["sel_delete_ask", fmsp_ctrl.on_sel_delete_ask],
    ["sel_delete_confirm", fmsp_ctrl.on_sel_delete_confirm],
    ["sel_delete_cancel", fmsp_ctrl.on_sel_delete_cancel],
    ["local_duplicate", fmsp_ctrl.on_local_duplicate],
    ["local_zip", fmsp_ctrl.on_local_zip],
    ["local_unzip", fmsp_ctrl.on_local_unzip],
    ["local_open_system", fmsp_ctrl.on_local_open_system],
    ["local_props_open", fmsp_ctrl.on_local_props_open],
    ["local_props_close", fmsp_ctrl.on_local_props_close],
    ["local_fav_toggle", fmsp_ctrl.on_local_fav_toggle],
    ["recent_open", fmsp_ctrl.on_recent_open],
    ["viewer_close", fmsp_ctrl.on_viewer_close],
    ["viewer_toggle_mode", fmsp_ctrl.on_viewer_toggle_mode],
    ["viewer_extract_zip", fmsp_ctrl.on_viewer_extract_zip],
    ["local_refresh", fmsp_ctrl.on_local_refresh],
    ["local_mkdir_field", fmsp_ctrl.on_local_mkdir_field],
    ["local_mkdir", fmsp_ctrl.on_local_mkdir],
    ["local_delete_ask", fmsp_ctrl.on_local_delete_ask],
    ["local_delete_confirm", fmsp_ctrl.on_local_delete_confirm],
    ["local_delete_cancel", fmsp_ctrl.on_local_delete_cancel],
    ["local_rename_ask", fmsp_ctrl.on_local_rename_ask],
    ["local_rename_field", fmsp_ctrl.on_local_rename_field],
    ["local_rename_exec", fmsp_ctrl.on_local_rename_exec],
    ["local_rename_cancel", fmsp_ctrl.on_local_rename_cancel],
    ["local_send_to_remote", fmsp_ctrl.on_local_send_to_remote],
    ["local_edit", fmsp_ctrl.on_local_edit],
    ["editor_change", fmsp_ctrl.on_editor_change],
    ["editor_save", fmsp_ctrl.on_editor_save],
    ["editor_close", fmsp_ctrl.on_editor_close],
    ["editor_discard", fmsp_ctrl.on_editor_discard],
    ["editor_keep", fmsp_ctrl.on_editor_keep],
    ["editor_leave_discard", fmsp_ctrl.on_editor_leave_discard],
    ["editor_leave_cancel", fmsp_ctrl.on_editor_leave_cancel],
    ["dismiss_toast", fmsp_ctrl.on_dismiss_toast],
    ];
    for h in handlers {
        app = app.handler(string(h[0]), h[1]);
    }
    return app;
}
