// workspace/fmsp/tests/fmsp_test.mt
// Automated unit, service, repository, and headless UI tests for FMSP (MVC).
// Network write operations are never executed: remote engines are only probed.

import "studio/Cache" as cache_mod;
import "studio/Bridge" as br;
import "studio/Errors" as errors;
import "studio/EventBus" as bus;
import "studio/Render" as render;
import "studio/State" as state;
import "studio/Storage" as storage;
import "studio/Store" as store_mod;
import "config/AppConfig" as cfg;
import "models/Connection" as conn_model;
import "models/FileEntry" as entry_model;
import "repositories/ConnectionRepository" as conn_repo;
import "services/FmspService" as fmsp_svc;
import "views/ConnectionsView" as conn_view;
import "views/LocalView" as local_view;
import "views/BrowserView" as browser_view;
import "controllers/FmspController" as fmsp_ctrl;
import "app" as appdef;

let pass_n = 0;
let fail_n = 0;

fn check(cond: bool, label: string) {
    if cond {
        pass_n += 1;
    } else {
        fail_n += 1;
        println("FAIL: " + label);
    }
}

fn main() -> int {
    // 1. Connection model: validation, port defaulting, target building
    let bad = conn_model.validate_connection_input("", "", "", "", "");
    check(not errors.is_ok_result(bad), "empty connection fails validation");
    let bad_port = conn_model.validate_connection_input("X", "host.example", "70000", "", "");
    check(not errors.is_ok_result(bad_port), "out-of-range port fails validation");
    let bad_port_txt = conn_model.validate_connection_input("X", "host.example", "abc", "", "");
    check(not errors.is_ok_result(bad_port_txt), "non-numeric port fails validation");
    let good = conn_model.validate_connection_input(
        "  Home NAS  ",
        "192.168.1.10",
        "",
        "admin",
        "secret"
    );
    check(
        errors.is_ok_result(good) and string(good["value"]["label"]) == "Home NAS" and int(good["value"]["port"]) == 21,
        "valid connection passes validation, trims label, defaults port to 21"
    );
    let ranged = conn_model.validate_connection_input("P", "host.example", "2121", "", "");
    check(
        errors.is_ok_result(ranged) and int(ranged["value"]["port"]) == 2121,
        "explicit port in range passes validation"
    );

    let conn = conn_model.make_connection("cn1", "NAS", "nas.local", 21, "admin", "pw");
    let tr = conn_model.build_target(conn, "/pub/files");
    check(
        errors.is_ok_result(tr) and string(tr["value"]) == "ftp://admin:pw@nas.local:21/pub/files",
        "build_target emits ftp URL with explicit port"
    );
    let anon = conn_model.make_connection("cn2", "Box", "box.local");
    let tr2 = conn_model.build_target(anon, "/");
    check(
        errors.is_ok_result(tr2) and string(tr2["value"]) == "ftp://box.local:21/",
        "build_target defaults port 21 and omits empty creds"
    );
    let host_injection = conn_model.build_target(
        conn_model.make_connection("cn4", "Evil", "example.com/../../"),
        "/"
    );
    check(not errors.is_ok_result(host_injection), "build_target rejects host path injection");
    let enc = conn_model.make_connection("cn3", "Odd", "odd.local", 2121, "a:b@c", "p/w");
    let tr3 = conn_model.build_target(enc, "/dir");
    check(
        errors.is_ok_result(tr3) and string(tr3["value"]) == "ftp://a%3Ab%40c:p%2Fw@odd.local:2121/dir",
        "build_target percent-encodes userinfo"
    );

    // 2. FileEntry helpers
    check(entry_model.join_path("/pub", "docs") == "/pub/docs", "join_path joins under root");
    check(entry_model.join_path("/", "etc") == "/etc", "join_path handles bare root");
    check(entry_model.parent_path("/a/b/c") == "/a/b", "parent_path drops last segment");
    check(entry_model.parent_path("/etc") == "/", "parent_path collapses to root");
    check(entry_model.parent_path("C:/") == "C:/", "parent_path keeps a Windows drive root");
    check(
        entry_model.parent_path("C:/Users") == "C:/",
        "parent_path walks inside a Windows drive"
    );
    check(not entry_model.valid_child_name("../evil"), "child names reject traversal");
    check(
        not entry_model.valid_child_name("..\\evil.exe"),
        "child names reject Windows separators"
    );
    let evil_remote = entry_model.from_remote({
        "name": "..\\..\\evil.exe", "is_dir": false, "size": 10
    }, "/");
    check(evil_remote.has("skipped"), "unsafe remote filenames are skipped in listings");
    check(entry_model.base_name("/a/b/c.txt") == "c.txt", "base_name extracts filename");
    check(entry_model.format_size(512) == "512 B", "format_size bytes");
    check(entry_model.format_size(2048) == "2 KB", "format_size kilobytes");
    let entries = entry_model.sort_entries(
        [
        entry_model.make_entry("zeta.txt", false, 10, "/zeta.txt"),
        entry_model.make_entry("beta", true, 0, "/beta"),
        entry_model.make_entry("alpha", false, 10, "/alpha"),
        ]
    );
    check(
        string(entries[0]["name"]) == "beta" and string(entries[2]["name"]) == "zeta.txt",
        "sort_entries puts dirs first then alphabetical"
    );

    // 3. Repository + Service: connection CRUD on isolated MemoryStore
    bus.clear("conns:changed");
    let bus_events = [];
    let sub_id = bus.on("conns:changed", (ev) => {
        bus_events.push(string(ev["action"]));
    });
    let ms = store_mod.MemoryStore();
    let mc = cache_mod.MemoryCache(32, 60000);
    let repo = conn_repo.StoreConnRepo(ms);
    let svc = fmsp_svc.FmspService(repo, mc);

    let saved = svc.save_connection({
        "label": "Work FTP", "host": "work.local", "port": "", "user": "u", "pass": "p"
    });
    check(errors.is_ok_result(saved), "save_connection persists a validated connection");
    let saved2 = svc.save_connection({
        "label": "Dev Box", "host": "dev.local", "port": "2200", "user": "", "pass": ""
    });
    check(
        errors.is_ok_result(saved2) and svc.all_connections().len() == 2 and int(
            svc.find_connection(string(saved2["value"]["id"]))["port"]
        ) == 2200,
        "second connection stored with explicit port"
    );
    let edit_id = string(saved["value"]["id"]);
    let edited = svc.save_connection({
        "label": "Work FTP edited", "host": "work2.local", "port": "21", "user": "u", "pass": "p"
    }, edit_id);
    check(
        errors.is_ok_result(edited) and svc.all_connections().len() == 2 and string(
            svc.find_connection(edit_id)["label"]
        ) == "Work FTP edited",
        "save_connection with editing id updates in place"
    );
    check(
        svc.delete_connection(edit_id) and svc.all_connections().len() == 1,
        "delete_connection removes entry"
    );
    check(
        bus_events.len() == 4 and bus_events[0] == "save" and bus_events[3] == "delete",
        "EventBus emitted save/save/edit-save/delete notifications"
    );
    bus.off(sub_id);

    // 4. Capability probe is safe (never performs network writes)
    let caps = svc.capabilities();
    check(caps.has("ftp"), "capabilities exposes the ftp flag");

    // 5. Local filesystem operations inside a temp sandbox
    let tmp_root = cfg.downloads_dir() + "/_fmsp_test_" + string(int(unix_time())) + "_" + string(int(now_ms()));
    dir_create(tmp_root);
    let mkdir_res = svc.local_mkdir(tmp_root + "/docs");
    check(errors.is_ok_result(mkdir_res), "local_mkdir creates a folder");
    let wr = svc.write_text(tmp_root + "/docs/note.txt", "hello fmsp");
    check(errors.is_ok_result(wr), "write_text saves content");
    let rd = svc.read_text(tmp_root + "/docs/note.txt");
    check(
        errors.is_ok_result(rd) and string(rd["value"]) == "hello fmsp",
        "read_text round-trips file content"
    );
    let listing = svc.list_local(tmp_root);
    check(
        errors.is_ok_result(listing) and listing["value"].len() == 1 and listing["value"][0]["is_dir"] == true,
        "list_local normalizes entries with is_dir"
    );
    let ren = svc.local_rename(tmp_root + "/docs/note.txt", tmp_root + "/docs/renamed.txt");
    check(
        errors.is_ok_result(ren) and not file_exists(tmp_root + "/docs/note.txt") and file_exists(
            tmp_root + "/docs/renamed.txt"
        ),
        "local_rename moves a file via copy+delete"
    );
    let same_rename = svc.local_rename(
        tmp_root + "/docs/renamed.txt",
        tmp_root + "/docs/renamed.txt"
    );
    check(not errors.is_ok_result(same_rename), "renaming a file to itself is rejected");
    let cp = svc.local_copy(tmp_root + "/docs/renamed.txt", tmp_root + "/docs/copy.txt");
    check(
        errors.is_ok_result(cp) and file_exists(tmp_root + "/docs/copy.txt"),
        "local_copy duplicates a file"
    );
    let dup_rename = svc.local_rename(tmp_root + "/docs/renamed.txt", tmp_root + "/docs/copy.txt");
    check(not errors.is_ok_result(dup_rename), "renaming over an existing file is rejected");
    let del = svc.local_delete(tmp_root + "/docs/copy.txt");
    check(
        errors.is_ok_result(del) and not file_exists(tmp_root + "/docs/copy.txt"),
        "local_delete removes a file"
    );
    for stale in [tmp_root + "/docs/renamed.txt", tmp_root + "/docs/copy.txt", tmp_root + "/docs/note.txt"] {
        if file_exists(stale) {
            file_delete(stale);
        }
    }
    dir_remove(tmp_root + "/docs");
    dir_remove(tmp_root);

    // 6. Remote validation errors fire before any engine call
    let bad_list = svc.list_local("Z:/__definitely_missing_dir__");
    check(
        not errors.is_ok_result(bad_list),
        "list_local reports unreadable dirs as typed errors"
    );

    // 7. Pure views render against state without touching disk Storage
    state.reset();
    state.set("conns", svc.all_connections());
    state.set("caps", caps);
    state.set("active_conn", null);
    let conn_html = render.document(conn_view.ConnectionsView(), [], 0);
    check(
        conn_html.contains("Connections") and conn_html.contains("Dev Box"),
        "ConnectionsView renders saved connections"
    );

    state.set("remote_path", "/pub");
    state.set(
        "remote_entries",
        [
        entry_model.make_entry("reports", true, 0, "/pub/reports"),
        entry_model.make_entry("data.csv", false, 2048, "/pub/data.csv"),
        ]
    );
    state.set("remote_ok", true);
    state.set("remote_loading", false);
    state.set("active_conn", {
        "id": "cnX", "label": "Work FTP", "host": "work.local", "port": 21, "user": "u", "pass": "p"
    });
    let browser_html = render.document(browser_view.BrowserView(), [], 0);
    check(
        browser_html.contains("Work FTP") and browser_html.contains("data.csv") and browser_html.contains(
            "2 KB"
        ),
        "BrowserView renders remote listing with sizes"
    );

    state.set("local_path", cfg.downloads_dir());
    state.set("local_ok", true);
    state.set("local_loading", false);
    state.set(
        "local_entries",
        [
        entry_model.make_entry(
            "download.bin",
            false,
            1048576,
            cfg.downloads_dir() + "/download.bin"
        ),
        ]
    );
    state.drop("active_conn");
    let local_html = render.document(local_view.LocalView(), [], 0);
    check(
        local_html.contains("My Files") and local_html.contains("All Files") and local_html.contains("Recents") and local_html.contains("Favorites") and local_html.contains("download.bin"),
        "LocalView renders Documents by Readdle sidebar and local listing"
    );
    check(
        local_html.contains("fmsp-workspace") and local_html.contains("fmsp-sidebar") and local_html.contains("fmsp-explorer") and local_html.contains("fmsp-breadcrumbs") and local_html.contains("fmsp-details-head"),
        "LocalView renders 2-pane My Files sidebar + Windows-style right Explorer pane"
    );
    check(
        local_html.contains("data-tap=\"local_filter\"") and local_html.contains("data-tap=\"quick_open\"") and local_html.contains("data-tap=\"local_refresh\"") and local_html.contains("data-tap=\"local_back\"") and local_html.contains("data-tap=\"local_view_mode\""),
        "LocalView renders functional quick-access, navigation, view-mode and create controls"
    );
    state.set("local_view_mode", "grid");
    let grid_html = render.document(local_view.LocalView(), [], 0);
    check(
        grid_html.contains("fmsp-win-grid") and grid_html.contains("fmsp-win-tile"),
        "LocalView switches cleanly to Windows Large Icons grid mode"
    );
    state.set("local_view_mode", "details");
    check(
        conn_html.contains("data-tap=\"conn_add_open\"") and conn_html.contains("data-input=\"conn_search_field\"") and conn_html.contains("Wi-Fi Transfer"),
        "ConnectionsView renders Documents by Readdle connections & Wi-Fi Transfer controls"
    );

    // 7b. Windows Explorer helpers, breadcrumbs, sorting, epoch formatting & viewer routing
    check(
        entry_model.normalize_path("C:\\Users\\demo\\") == "C:/Users/demo",
        "normalize_path converts Windows slashes"
    );
    let wcrumbs = entry_model.breadcrumbs_of("C:/Users/demo/Docs");
    check(
        wcrumbs.len() == 4 and string(wcrumbs[0]["label"]) == "C:" and string(wcrumbs[0]["path"]) == "C:/" and string(wcrumbs[3]["path"]) == "C:/Users/demo/Docs",
        "breadcrumbs_of splits Windows drive path into clickable segments"
    );
    check(
        entry_model.format_epoch(1700000000) == "2023-11-14 22:13",
        "format_epoch formats UTC timestamp"
    );
    check(
        entry_model.viewer_kind("notes.md") == "text",
        "viewer_kind classifies markdown as text"
    );
    check(
        entry_model.viewer_kind("photo.PNG") == "image",
        "viewer_kind classifies png as image"
    );
    check(
        entry_model.viewer_kind("movie.mp4") == "video",
        "viewer_kind classifies mp4 as video"
    );
    check(
        entry_model.viewer_kind("song.mp3") == "audio",
        "viewer_kind classifies mp3 as audio"
    );
    check(
        entry_model.viewer_kind("backup.zip") == "zip",
        "viewer_kind classifies zip as archive"
    );
    check(entry_model.viewer_kind("report.pdf") == "pdf", "viewer_kind classifies pdf as pdf");
    check(
        entry_model.media_category("clip.webm", false) == "video" and entry_model.media_category("beat.flac", false) == "audio" and entry_model.media_category("pic.webp", false) == "image",
        "media_category classifies video, audio, and image files"
    );

    // 7b2. Inline multimedia player rendering in LocalView (video, audio, image)
    state.set("viewer_path", "C:/Media/clip.mp4");
    state.set("viewer_kind", "video");
    state.set("viewer_media_url", "http://127.0.0.1:18765/media?hex=61&token=t");
    let vid_html = render.document(local_view.LocalView(), [], 0);
    check(
        vid_html.contains("<video") and vid_html.contains("controls") and vid_html.contains("http://127.0.0.1:18765/media?hex=61"),
        "LocalView renders inline HTML5 video player with controls and media stream URL"
    );
    state.set("viewer_path", "C:/Media/song.mp3");
    state.set("viewer_kind", "audio");
    let aud_html = render.document(local_view.LocalView(), [], 0);
    check(
        aud_html.contains("<audio") and aud_html.contains("controls") and aud_html.contains("fmsp-audio-card") and aud_html.contains("fmsp-media-host"),
        "LocalView renders inline HTML5 audio player card with controls and mount host"
    );
    state.set("viewer_path", "C:/Media/doc.pdf");
    state.set("viewer_kind", "pdf");
    let pdf_html = render.document(local_view.LocalView(), [], 0);
    check(
        pdf_html.contains("fmsp-media-host") and pdf_html.contains("doc.pdf"),
        "LocalView renders inline PDF mount host for native Blob/stream viewer"
    );
    state.drop("viewer_path");
    state.drop("viewer_kind");
    state.drop("viewer_media_url");

    // 7b3. Cached image thumbnails & binary base64 reader
    let sample_png = "examples/LiveTV/assets/icon-192.png";
    if file_exists(sample_png) {
        let th = svc.read_thumb_data_url(sample_png);
        check(
            th.starts_with("data:image/png;base64,"),
            "read_thumb_data_url returns valid PNG data URI"
        );
        let b64r = svc.read_file_base64(sample_png, 1048576);
        check(
            errors.is_ok_result(b64r) and string(b64r["value"]).len() > 100,
            "read_file_base64 encodes binary files cleanly"
        );
    }
    check(
        svc.read_thumb_data_url("examples/fmsp/assets/logo.svg") == "",
        "read_thumb_data_url safely skips SVG to avoid broken data:image/svg"
    );

    let by_size = entry_model.sort_entries_by(
        [
        entry_model.make_entry("big.txt", false, 5000, "/big.txt"),
        entry_model.make_entry("small.txt", false, 100, "/small.txt"),
        entry_model.make_entry("adir", true, 0, "/adir"),
        ],
        "size",
        true
    );
    check(
        string(by_size[0]["name"]) == "adir" and string(by_size[1]["name"]) == "small.txt" and string(by_size[2]["name"]) == "big.txt",
        "sort_entries_by keeps folders first and sorts files by size"
    );

    // 7c. Local filesystem service: folder rename, recursive delete, copy/cut/paste, zip, favorites & recents
    let sandbox = cfg.data_dir() + "/test_ops_sandbox";
    if is_dir(sandbox) {
        let _ = svc.local_delete(sandbox);
    }
    let _ = dir_create(sandbox);
    let sub_a = sandbox + "/folder_a";
    let sub_b = sandbox + "/folder_renamed";
    let _ = dir_create(sub_a);
    let f1 = sub_a + "/hello.txt";
    let _ = write_file(f1, "hello fmsp");
    let r_ren = svc.local_rename(sub_a, sub_b);
    check(
        errors.is_ok_result(r_ren) and is_dir(sub_b) and not is_dir(sub_a),
        "local_rename atomically renames folders"
    );
    let f1_moved = sub_b + "/hello.txt";
    let r_paste = svc.local_paste(f1_moved, sub_b, false);
    check(
        errors.is_ok_result(r_paste) and file_exists(sub_b + "/Copy of hello.txt"),
        "local_paste copies files with collision-free naming"
    );
    let z_out = sub_b + "/hello.txt.zip";
    let r_zip = svc.create_zip_for_file(f1_moved, z_out);
    check(
        errors.is_ok_result(r_zip) and file_exists(z_out),
        "create_zip_for_file builds a valid zip archive"
    );
    let r_zlist = svc.list_zip(z_out);
    check(
        errors.is_ok_result(r_zlist) and r_zlist["value"].len() == 1,
        "list_zip lists entries inside archive"
    );
    let z_ext_dir = sandbox + "/extracted";
    let _ = dir_create(z_ext_dir);
    let r_zext = svc.extract_zip(z_out, z_ext_dir);
    check(
        errors.is_ok_result(r_zext) and file_exists(z_ext_dir + "/hello.txt"),
        "extract_zip extracts files cleanly"
    );
    let r_del = svc.local_delete(sandbox);
    check(
        errors.is_ok_result(r_del) and not is_dir(sandbox),
        "local_delete recursively removes non-empty folders"
    );

    check(
        svc.toggle_favorite("C:/Docs") == true and svc.favorites().len() == 1,
        "toggle_favorite adds favorite"
    );
    check(
        svc.toggle_favorite("C:/Docs") == false and svc.favorites().len() == 0,
        "toggle_favorite removes favorite"
    );
    svc.record_recent("C:/Docs/a.txt");
    svc.record_recent("C:/Docs/b.txt");
    check(
        svc.recent_files().len() == 2 and string(svc.recent_files()[0]) == "C:/Docs/b.txt",
        "record_recent orders most-recent first"
    );

    let missing_open = svc.open_with_system(sandbox + "/does_not_exist.mp4");
    check(
        not errors.is_ok_result(missing_open),
        "open_with_system rejects missing files cleanly"
    );
    let win_spec = svc.system_open_spec("C:/Users/demo/my song & clip.mp3");
    check(
        string(win_spec["cmd"]) == "powershell" and win_spec["opts"]["detached"] == true and win_spec["opts"]["hidden"] == true and string(win_spec["opts"]["env"]["FMSP_TARGET"]) == "C:\\Users\\demo\\my song & clip.mp3" and string(win_spec["args"][5]).contains("-FilePath"),
        "system_open_spec builds detached non-escaping Windows launcher with -FilePath"
    );

    // 8. End-to-end app headless WASM boot & UI dispatch smoke
    storage.reset();
    state.reset();
    let app = appdef.studio_app();
    let rc = app.wasm_run("");
    check(
        rc == 0 and is_dir(cfg.downloads_dir()),
        "studio_app().wasm_run boots MVC stack and prepares storage dirs"
    );
    let required = [
    "local_filter", "local_delete_cancel", "local_back", "local_forward",
    "local_crumb", "local_view_mode", "local_sort", "local_copy_clip",
    "local_cut_clip", "local_paste", "local_zip", "local_unzip",
    "local_open_system", "local_fav_toggle", "viewer_close", "viewer_toggle_mode",
    "editor_discard", "editor_keep", "editor_leave_discard", "editor_leave_cancel",
    "quick_exec", "share_start", "tunnel_start", "tunnel_open", "tunnel_copy", "tunnel_stop", "tunnel_native_started", "tunnel_native_stopped",
    "photos_open", "photos_close", "photos_pick_album", "photos_load_more", "photos_select_all", "photos_clear_sel", "photos_toggle", "photos_import", "photos_import_done", "photos_albums_loaded", "photos_assets_loaded",
    "remote_upload", "conn_save"
    ];
    for name in required {
        check(br.has_named(string(name)), "handler registered: " + string(name));
    }
    check(
        state.get_or("local_ok", false) == true,
        "boot loads the initial local listing"
    );

    // 9. Mobile native tunnel bridge callback handling (success + error + stop)
    fmsp_ctrl.on_tunnel_native_started({
        "arg": "{\"ok\":true,\"url\":\"https://abc123.run.pinggy-free.link\",\"link\":\"https://abc123.run.pinggy-free.link/?token=tok1\",\"lan_link\":\"http://192.168.1.5:8688/?token=tok1\",\"port\":8688}"
    });
    check(
        string(state.get_or("tunnel_link", "")) == "https://abc123.run.pinggy-free.link/?token=tok1",
        "on_tunnel_native_started sets public tunnel_link"
    );
    check(
        string(state.get_or("share_link", "")) == "http://192.168.1.5:8688/?token=tok1",
        "on_tunnel_native_started populates LAN share_link when previously inactive"
    );
    fmsp_ctrl.on_tunnel_native_stopped({
    });
    check(
        string(state.get_or("tunnel_link", "")) == "" and state.get_or("tunnel_loading", false) == false,
        "on_tunnel_native_stopped clears tunnel state"
    );
    fmsp_ctrl.on_tunnel_native_started({
        "arg": "{\"ok\":false,\"error\":\"network down\"}"
    });
    check(
        string(state.get_or("tunnel_link", "")) == "" and state.get_or("tunnel_loading", false) == false,
        "on_tunnel_native_started failure clears tunnel_loading cleanly"
    );

    // 10. iPhone Photos browser state, pagination, selection, import callback & non-blank grid render
    state.set("ios_fs_active", true);
    state.set("photos_browser_open", true);
    state.set("photos_album", "recent");
    fmsp_ctrl.on_photos_albums_loaded({
        "arg": "{\"ok\":true,\"albums\":[{\"id\":\"recent\",\"title\":\"All Photos\",\"count\":120},{\"id\":\"fav\",\"title\":\"Favorites\",\"count\":12}]}"
    });
    check(
        state.get_list("photos_albums").len() == 2,
        "on_photos_albums_loaded stores album list"
    );
    fmsp_ctrl.on_photos_assets_loaded({
        "arg": "{\"ok\":true,\"album\":\"recent\",\"total\":120,\"offset\":0,\"next_offset\":2,\"has_more\":true,\"items\":[{\"id\":\"A1\",\"kind\":\"image\",\"duration\":0,\"thumb_src\":\"appstudio://app/__photo_thumb?id=A1\"},{\"id\":\"V1\",\"kind\":\"video\",\"duration\":15,\"thumb_src\":\"appstudio://app/__photo_thumb?id=V1\"}]}"
    });
    check(
        state.get_list("photos_items").len() == 2 and state.get_or("photos_has_more", false) == true,
        "on_photos_assets_loaded loads first page with pagination metadata"
    );
    fmsp_ctrl.on_photos_assets_loaded({
        "arg": "{\"ok\":true,\"album\":\"recent\",\"total\":120,\"offset\":2,\"next_offset\":3,\"has_more\":false,\"items\":[{\"id\":\"A2\",\"kind\":\"image\",\"duration\":0,\"thumb_src\":\"appstudio://app/__photo_thumb?id=A2\"}]}"
    });
    check(
        state.get_list("photos_items").len() == 3 and state.get_or("photos_has_more", false) == false,
        "on_photos_assets_loaded appends subsequent pages when offset > 0"
    );
    fmsp_ctrl.on_photos_toggle({
        "arg": "A1"
    });
    fmsp_ctrl.on_photos_toggle({
        "arg": "V1"
    });
    check(
        state.get_list("photos_selected").len() == 2,
        "on_photos_toggle selects multiple photo/video assets"
    );
    let photos_html = render.node_html(local_view.LocalView());
    check(
        photos_html.contains("fmsp-photo-img") and photos_html.contains("appstudio://app/__photo_thumb?id=A1") and photos_html.contains("0:15") and photos_html.contains("fmsp-photo-chk-on"),
        "LocalView Photos sheet renders thumbnails, video duration badge, and selection checkmark"
    );
    fmsp_ctrl.on_photos_select_all({
    });
    check(
        state.get_list("photos_selected").len() == 3,
        "on_photos_select_all selects all loaded assets"
    );
    fmsp_ctrl.on_photos_clear_sel({
    });
    check(
        state.get_list("photos_selected").len() == 0,
        "on_photos_clear_sel clears selection"
    );
    state.set("photos_importing", true);
    fmsp_ctrl.on_photos_import_done({
        "arg": "{\"ok\":true,\"count\":2,\"failed\":0,\"move\":false,\"deleted\":false,\"message\":\"Copied 2 item(s) to FMSP\"}"
    });
    check(
        state.get_or("photos_importing", false) == false and string(state.get_or("toast_msg", "")) == "Copied 2 item(s) to FMSP",
        "on_photos_import_done clears busy flag and shows success toast"
    );
    fmsp_ctrl.on_photos_close({
    });
    state.drop("ios_fs_active");

    // 11. Unified workflows: stale clip_paths fix, item actions sheet, Photos dest picker, Desktop Share & reveal_spec
    state.set("clip_paths", ["/tmp/old1.txt", "/tmp/old2.txt"]);
    fmsp_ctrl.on_local_copy_clip({
        "arg": "/tmp/fresh.txt"
    });
    let cp_after = state.get_list("clip_paths");
    check(
        cp_after.len() == 1 and string(cp_after[0]) == "/tmp/fresh.txt",
        "on_local_copy_clip overwrites stale clip_paths with single copied item"
    );
    fmsp_ctrl.on_clip_clear({
    });

    state.set("local_entries", [{
        "name": "photo.jpg", "path": "FMSP/photo.jpg", "is_dir": false, "size_label": "1.2 MB"
    }
    ]);
    fmsp_ctrl.on_item_actions_open({
        "arg": "FMSP/photo.jpg"
    });
    let act_html = render.node_html(local_view.LocalView());
    check(
        act_html.contains("Copy to Folder") and act_html.contains("Move to Folder") and act_html.contains("Share") and act_html.contains("Copy to Pictures"),
        "Unified File Actions Sheet renders Copy, Move, Share, and Copy to Pictures for media"
    );
    fmsp_ctrl.on_item_actions_close({
    });
    check(
        state.get_map("action_item").len() == 0,
        "on_item_actions_close dismisses action_item"
    );

    state.set("ios_fs_active", true);
    state.set("photos_browser_open", true);
    state.set("photos_dest_path", "FMSP");
    fmsp_ctrl.on_photos_pick_dest({
    });
    check(
        string(state.get_or("picker_mode", "")) == "pick_dest" and state.get_or("move_picker_open", false) == true,
        "on_photos_pick_dest opens Folder Picker in pick_dest mode"
    );
    state.set("picker_path", "FMSP/Vacation");
    fmsp_ctrl.on_picker_exec({
    });
    check(
        string(state.get_or("photos_dest_path", "")) == "FMSP/Vacation" and state.get_or("move_picker_open", false) == false,
        "on_picker_exec in pick_dest mode updates photos_dest_path and closes picker"
    );
    fmsp_ctrl.on_photos_close({
    });
    state.drop("ios_fs_active");

    fmsp_ctrl.on_sel_share_single({
        "arg": "C:/Users/test/demo.txt"
    });
    let share_html = render.node_html(local_view.LocalView());
    check(
        share_html.contains("Reveal in Explorer / Finder") and share_html.contains("Copy File Path"),
        "Desktop Share Sheet renders Reveal and Copy File Path actions"
    );
    fmsp_ctrl.on_desktop_share_close({
    });

    fmsp_ctrl.on_quick_open({
    });
    fmsp_ctrl.on_quick_kind_set({
        "arg": "file"
    });
    fmsp_ctrl.on_quick_ext_set({
        "arg": ".md"
    });
    check(
        string(state.get_or("quick_kind", "")) == "file" and string(state.get_or("quick_name", "")) == "untitled.md",
        "quick_ext_set switches to file mode and populates default extension"
    );
    fmsp_ctrl.on_quick_close({
    });

    let rev = svc.reveal_spec("C:/Users/demo/hello.txt");
    check(
        string(rev["cmd"]) == "explorer.exe" and string(rev["args"][0]).starts_with("/select,"),
        "reveal_spec builds Windows Explorer /select command"
    );

    // Clean temporary storage created by wasm_run
    if is_dir(cfg.data_dir()) {
        dir_remove(cfg.data_dir());
    }

    println("fmsp passed: " + string(pass_n) + "  failed: " + string(fail_n));
    return if fail_n > 0 {
        1 } else {
        0
    };
}
