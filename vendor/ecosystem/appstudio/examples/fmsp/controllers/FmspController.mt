// workspace/fmsp/controllers/FmspController.mt
// Thin MVC controller coordinating views, State snapshots, Router, Theme, and FmspService.

import "studio/App" as appkit;
import "studio/Bridge" as br;
import "studio/Errors" as errors;
import "studio/Router" as nav;
import "studio/State" as state;
import "components/FmspSkin" as skin;
import "models/FileEntry" as entry_model;
import "config/AppConfig" as cfg;
import "services/LanShareService" as share;

const SHARE_PORT: int = 8688;

let active_svc = null;

public fn bind(svc) {
    active_svc = svc;
}

public fn sync_state() {
    if active_svc == null {
        return;
    }
    state.set("conns", active_svc.all_connections());
    state.set("caps", active_svc.capabilities());
    let active_id = string(state.get_or("active_conn_id", ""));
    state.set("active_conn", active_svc.find_connection(active_id));
    state.set("download_dir", cfg.downloads_dir());
    state.set("places", active_svc.system_places());
    state.set("favorites", active_svc.favorites());
    state.set("recents", active_svc.recent_files());
}

public fn on_boot() {
    if active_svc == null {
        return;
    }
    // Documents-style light theme from the approved design mockup.
    // Call skin.apply() on every cold boot: the stylesheet injection is
    // idempotent and the tokens also cover built web/mobile targets.
    skin.apply();
    // Desktop-only natives (dir_create, env, exec_capture) are unavailable on
    // wasm/mobile targets, so every boot step must be individually guarded.
    try {
        active_svc.ensure_dirs();
    } catch (_e) {
        let _ = _e;
    }
    try {
        sync_state();
        if string(state.get_or("local_path", "")) == "" {
            state.set("local_path", default_start_dir());
        }
        refresh_local();
    } catch (_e) {
        let _ = _e;
    }
}

public fn on_ready() {
    // Re-apply skin AFTER App.mt injects <style data-studio="1"> so FMSP styles
    // always sit last in document.head on desktop WebView2.
    skin.apply();
    // On iOS native app (WKWebView + studioNative), sync real Documents/FMSP folder.
    if active_svc != null and not active_svc.has_native_fs() {
        ios_native_call("ios_fs_list", json_write({
            "path": ""
        }), "ios_fs_listed");
        return;
    }
    // Start (or reuse) localhost-only (127.0.0.1) loopback media bridge for desktop thumbnails & playback.
    try {
        if string(state.get_or("media_base_url", "")) == "" {
            let minfo = share.preview_server_info();
            if minfo["ok"] == true {
                state.set("media_base_url", string(minfo["base"]));
                state.set("media_nonce", string(minfo["token"]));
                appkit.request_render();
            }
        }
    } catch (_e) {
        let _ = _e;
    }
    // Background single-pass OS & all-drives index so MY FILES sidebar counts are exact without delaying startup.
    if active_svc != null and active_svc.has_native_fs() {
        let svc_ref = active_svc;
        spawn (fn() {
            try {
                let counts = svc_ref.scan_os_categories(500, false);
                state.set("os_cat_counts", counts);
                appkit.request_render();
            } catch (_e) {
                let _ = _e;
            }
        });
    }
}

fn default_start_dir() -> string {
    if active_svc != null and not active_svc.has_native_fs() {
        return "/";
    }
    try {
        let home_opt = env("USERPROFILE");
        let home = "";
        if string(home_opt) != "none" {
            home = entry_model.normalize_path(string(home_opt.unwrap()));
        } else {
            let h2 = env("HOME");
            if string(h2) != "none" {
                home = entry_model.normalize_path(string(h2.unwrap()));
            }
        }
        if home != "" {
            let od_opt = env("OneDrive");
            let od = "";
            if string(od_opt) != "none" {
                od = entry_model.normalize_path(string(od_opt.unwrap()));
            } elif is_dir(home + "/OneDrive") {
                od = home + "/OneDrive";
            }
            let cands = [home + "/Downloads"];
            if od != "" {
                cands.push(od + "/Documents");
                cands.push(od + "/Desktop");
            }
            cands.push(home + "/Documents");
            cands.push(home);
            for d in cands {
                let dp = string(d);
                if is_dir(dp) {
                    let ld = list_dir(dp);
                    if ld.is_ok() and ld.unwrap().len() > 0 {
                        return dp;
                    }
                }
            }
            if is_dir(home + "/Downloads") {
                return home + "/Downloads";
            }
            if is_dir(home) {
                return home;
            }
        }
    } catch (_e) {
        let _ = _e;
    }
    return cfg.downloads_dir();
}

// ---------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------

fn arg_of(ev) -> string {
    if ev != null and ev.has("arg") {
        return string(ev["arg"]);
    }
    return "";
}

fn value_of(ev) -> string {
    if ev != null and ev.has("value") {
        return string(ev["value"]);
    }
    return "";
}

fn toast(msg: string, variant: string = "info") {
    state.set("toast_msg", msg);
    state.set("toast_variant", variant);
}

fn active_conn() -> any {
    let id = string(state.get_or("active_conn_id", ""));
    if id == "" or active_svc == null {
        return null;
    }
    return active_svc.find_connection(id);
}

fn refresh_remote() {
    let conn = active_conn();
    if conn == null {
        return;
    }
    let path = string(state.get_or("remote_path", cfg.REMOTE_ROOT));
    state.set("remote_loading", true);
    state.drop("remote_error");
    let res = active_svc.list_remote(conn, path);
    state.set("remote_loading", false);
    if errors.is_ok_result(res) {
        state.set("remote_entries", res["value"]);
        state.set("remote_ok", true);
    } else {
        state.drop("remote_entries");
        state.set("remote_ok", false);
        state.set("remote_error", res["error"].message);
    }
}

fn ios_native_call(action: string, payload_json: string, callback_sid: string) {
    let js = "(function(){"
    + "var h=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.studioNative;"
    + "var a=window.StudioAndroid;"
    + "var hasIos=!!(h&&typeof h.postMessage==='function');"
    + "var hasAnd=!!(a&&typeof a.invokeNative==='function');"
    + "if(!hasIos&&!hasAnd){return;}"
    + "var id='fmsp_io_'+Date.now()+'_'+Math.floor(Math.random()*99999);"
    + "if(!window.__fmspNatMap){window.__fmspNatMap={};var orig=window.__studioNativeCallback;window.__studioNativeCallback=function(rid,res){var fn=window.__fmspNatMap[rid];if(fn){delete window.__fmspNatMap[rid];fn(res);return;}if(typeof orig==='function'){orig(rid,res);}};}"
    + "window.__fmspNatMap[id]=function(res){if(window.ipc&&window.ipc.postMessage){window.ipc.postMessage(JSON.stringify({event:'ui',payload:{sid:" + json_write(callback_sid) + ",kind:'click',arg:JSON.stringify(res||{})}}));}};"
    + "if(hasIos){h.postMessage({id:id,action:" + json_write(action) + ",payload:" + payload_json + "});}"
    + "else{a.invokeNative(id," + json_write(action) + ",JSON.stringify(" + payload_json + "));}"
    + "})();";
    br.eval(js);
}

fn parse_ios_arg(ev) {
    if ev == null or type_of(ev) != "map" or not ev.has("arg") {
        return null;
    }
    let raw = string(ev["arg"]);
    if raw == "" {
        return null;
    }
    try {
        let info = json_parse(raw);
        if type_of(info) == "map" {
            return info;
        }
    } catch (_e) {
        let _ = _e;
    }
    return null;
}

public fn on_ios_fs_listed(ev) {
    let info = parse_ios_arg(ev);
    if info == null or not info.has("ok") or info["ok"] != true {
        return;
    }
    state.set("ios_fs_active", true);
    if info.has("platform") and string(info["platform"]) != "" {
        state.set("native_platform", string(info["platform"]));
    }
    let root_lbl = if info.has("root_label") and string(info["root_label"]) != "" {
        string(info["root_label"])
    } else {
        "On My iPhone (FMSP)"
    };
    let cur_path = if info.has("path") {
        string(info["path"])
    } else {
        "FMSP"
    };
    state.set("local_path", cur_path);
    state.set("places", [{
        "icon": "📱", "label": root_lbl, "path": "FMSP"
    }
    ]);
    let raw_entries = if info.has("entries") and type_of(info["entries"]) == "list" {
        info["entries"]
    } else {
        []
    };
    let normalized = [];
    for raw in raw_entries {
        if type_of(raw) != "map" or not raw.has("name") {
            continue;
        }
        let nm = string(raw["name"]);
        let is_d = raw.has("is_dir") and raw["is_dir"] == true;
        let sz = if raw.has("size") {
            int(raw["size"])
        } else {
            0
        };
        let fp = if raw.has("path") {
            string(raw["path"])
        } else {
            entry_model.join_path(cur_path, nm)
        };
        let mt = if raw.has("modified") {
            int(raw["modified"])
        } else {
            0
        };
        let item = entry_model.make_entry(nm, is_d, sz, fp, mt);
        if raw.has("thumb_src") and string(raw["thumb_src"]) != "" {
            item["thumb_src"] = string(raw["thumb_src"]);
        }
        normalized.push(item);
    }
    let skey = string(state.get_or("local_sort_key", "name"));
    let sasc = state.get_or("local_sort_asc", true) == true;
    let sorted = entry_model.sort_entries_by(normalized, skey, sasc);
    state.set("local_entries", sorted);
    state.set("local_ok", true);
    state.set("local_loading", false);
    state.drop("local_error");
}

public fn on_ios_fs_opened(ev) {
    let info = parse_ios_arg(ev);
    if info == null or not info.has("ok") or info["ok"] != true {
        let err = if info != null and info.has("error") {
            string(info["error"])
        } else {
            "Cannot open file"
        };
        toast(err, "danger");
        return;
    }
    let path = string(info["path"]);
    let name = string(info["name"]);
    let kind = string(info["kind"]);
    let mime = if info.has("mime") {
        string(info["mime"])
    } else {
        share.guess_mime(name)
    };
    clear_viewer_state();
    state.set("viewer_path", path);
    state.set("viewer_kind", kind);
    if kind == "text" {
        state.set("editor_path", path);
        state.set("viewer_mode", "edit");
        state.set("editor_text", if info.has("text") {
            string(info["text"])
        } else {
            ""
        });
        return;
    }
    let durl = if info.has("data_url") {
        string(info["data_url"])
    } else {
        ""
    };
    if kind == "image" {
        if durl != "" {
            state.set("viewer_image_src", durl);
        } else {
            state.set("viewer_error", "Image too large for inline preview");
        }
        return;
    }
    if kind == "video" or kind == "audio" or kind == "pdf" {
        state.set("viewer_media_url", durl);
        if durl != "" {
            mount_media_js(kind, durl, "", mime);
        } else {
            state.set(
                "viewer_error",
                "File is over 16 MB — open via Wi-Fi Transfer link to stream."
            );
        }
    }
}

public fn on_ios_fs_op_done(ev) {
    let info = parse_ios_arg(ev);
    if info != null and info.has("ok") and info["ok"] == true {
        if info.has("cancelled") and info["cancelled"] == true {
            return;
        }
        let msg = if info.has("message") and string(info["message"]) != "" {
            string(info["message"])
        } else {
            "Done"
        };
        toast(msg, "success");
    } else {
        let err = if info != null and info.has("error") {
            string(info["error"])
        } else {
            "Operation failed"
        };
        toast(err, "danger");
    }
    refresh_local();
}

public fn on_ios_fs_picker_listed(ev) {
    let info = parse_ios_arg(ev);
    if info == null or not info.has("ok") or info["ok"] != true {
        return;
    }
    let cur_path = if info.has("path") {
        string(info["path"])
    } else {
        "FMSP"
    };
    state.set("picker_path", cur_path);
    let raw_entries = if info.has("entries") and type_of(info["entries"]) == "list" {
        info["entries"]
    } else {
        []
    };
    let dirs = [];
    for raw in raw_entries {
        if type_of(raw) == "map" and raw.has("is_dir") and raw["is_dir"] == true and raw.has("name") {
            let nm = string(raw["name"]);
            let fp = if raw.has("path") {
                string(raw["path"])
            } else {
                entry_model.join_path(cur_path, nm)
            };
            dirs.push(entry_model.make_entry(nm, true, 0, fp, 0));
        }
    }
    state.set("picker_dirs", entry_model.sort_entries_by(dirs, "name", true));
    state.set("picker_loading", false);
}

fn ext_badge_of(name: string) -> string {
    let s = string(name).trim();
    let dot = -1;
    let i = s.len() - 1;
    while i > 0 {
        if s.slice(i, i + 1) == "." {
            dot = i;
            break;
        }
        i -= 1;
    }
    if dot <= 0 or dot + 1 >= s.len() {
        return "";
    }
    let ext = s.slice(dot + 1, s.len()).upper();
    if ext.len() > 5 {
        ext = ext.slice(0, 5);
    }
    return ext;
}

fn preview_kind_of(name: string, cat: string) -> string {
    if cat == "image" or cat == "video" or cat == "audio" {
        return cat;
    }
    let lo = string(name).lower();
    if lo.ends_with(".pdf") {
        return "pdf";
    }
    if lo.ends_with(".xls") or lo.ends_with(".xlsx") or lo.ends_with(".ods") or lo.ends_with(".csv") or lo.ends_with(".tsv") {
        return "sheet";
    }
    if lo.ends_with(".ppt") or lo.ends_with(".pptx") or lo.ends_with(".odp") or lo.ends_with(".key") {
        return "slide";
    }
    if lo.ends_with(".doc") or lo.ends_with(".docx") or lo.ends_with(".odt") or lo.ends_with(".rtf") or lo.ends_with(".pages") {
        return "doc";
    }
    if lo.ends_with(".zip") or lo.ends_with(".rar") or lo.ends_with(".7z") or lo.ends_with(".tar") or lo.ends_with(".gz") or lo.ends_with(".bz2") or lo.ends_with(".iso") {
        return "archive";
    }
    if lo.ends_with(".mt") or lo.ends_with(".matrix") or lo.ends_with(".js") or lo.ends_with(".ts") or lo.ends_with(".py") or lo.ends_with(".json") or lo.ends_with(".html") or lo.ends_with(".css") or lo.ends_with(".c") or lo.ends_with(".cpp") or lo.ends_with(".h") or lo.ends_with(".rs") or lo.ends_with(".go") or lo.ends_with(".sh") or lo.ends_with(".bat") or lo.ends_with(".ps1") or lo.ends_with(".toml") or lo.ends_with(".yml") or lo.ends_with(".yaml") or lo.ends_with(".xml") or lo.ends_with(".sql") {
        return "code";
    }
    if lo.ends_with(".txt") or lo.ends_with(".md") or lo.ends_with(".log") or lo.ends_with(".srt") or lo.ends_with(".ini") or lo.ends_with(".cfg") or lo.ends_with(".env") {
        return "text";
    }
    return "";
}

fn read_text_snippet(abs_path: string) -> string {
    try {
        let rr = read_file(abs_path);
        if rr.is_err() {
            return "";
        }
        let raw = string(rr.unwrap());
        if raw == "" {
            return "";
        }
        if raw.len() > 220 {
            raw = raw.slice(0, 220);
        }
        let clean = raw.replace("\r\n", "\n").replace("\r", "\n").replace("\t", "  ").trim();
        if clean.len() > 160 {
            clean = clean.slice(0, 160);
        }
        return clean;
    } catch (_e) {
        return "";
    }
}

fn attach_desktop_previews(items: list) -> list {
    let ok_srv = share.ensure_preview_server();
    let snippet_budget = 40;
    let out = [];
    for item in items {
        if item["is_dir"] != true {
            let nm = string(item["name"]);
            let cat = entry_model.media_category(nm, false);
            let pkind = preview_kind_of(nm, cat);
            let badge = ext_badge_of(nm);
            let p = string(item["path"]);
            let sz = if item.has("size") {
                int(item["size"]) } else {
                0
            };
            if badge != "" {
                item["ext_badge"] = badge;
            }
            if pkind != "" {
                item["preview_kind"] = pkind;
            }
            if ok_srv and cat == "image" {
                item["thumb_src"] = share.preview_url(p);
            } elif ok_srv and cat == "video" and sz > 0 {
                item["video_thumb_src"] = share.preview_url(p);
            } elif (pkind == "text" or pkind == "code") and sz > 0 and sz <= 65536 and snippet_budget > 0 {
                let snip = read_text_snippet(p);
                if snip != "" {
                    item["text_snippet"] = snip;
                    snippet_budget -= 1;
                }
            }
        }
        out.push(item);
    }
    return out;
}

fn refresh_local() {
    let dir = entry_model.normalize_path(
        string(state.get_or("local_path", cfg.downloads_dir()))
    );
    if active_svc != null and not active_svc.has_native_fs() {
        ios_native_call("ios_fs_list", json_write({
            "path": dir
        }), "ios_fs_listed");
        if state.get_or("ios_fs_active", false) == true {
            state.set("local_path", dir);
            return;
        }
    }
    state.set("local_path", dir);
    state.set("local_loading", true);
    state.drop("local_error");
    let res = active_svc.list_local(dir);
    state.set("local_loading", false);
    if errors.is_ok_result(res) {
        let skey = string(state.get_or("local_sort_key", "name"));
        let sasc = state.get_or("local_sort_asc", true) == true;
        let sorted = entry_model.sort_entries_by(res["value"], skey, sasc);
        // Attach zero-lag loopback preview URLs for images and videos (no base64 bloat).
        let enriched = attach_desktop_previews(sorted);
        state.set("local_entries", enriched);
        state.set("local_ok", true);
    } else {
        state.drop("local_entries");
        state.set("local_ok", false);
        state.set("local_error", res["error"].message);
    }
}

fn switch_local(dir: string, record_hist: bool = true) {
    let target = entry_model.normalize_path(dir);
    if state.get_or("editor_dirty", false) == true and string(state.get_or("editor_path", "")) != "" {
        state.set("pending_local_path", target);
        state.set("confirm_editor_leave", true);
        return;
    }
    let cur = entry_model.normalize_path(
        string(state.get_or("local_path", cfg.downloads_dir()))
    );
    if record_hist and cur != "" and cur != target {
        let back = state.get_list("nav_back");
        back.push(cur);
        if back.len() > 32 {
            let trimmed = [];
            let i = back.len() - 32;
            while i < back.len() {
                trimmed.push(back[i]);
                i += 1;
            }
            back = trimmed;
        }
        state.set("nav_back", back);
        state.set("nav_forward", []);
    }
    state.set("local_path", target);
    state.set("local_filter", "all");
    state.drop("local_search");
    clear_viewer_state();
    refresh_local();
}

fn clear_viewer_state() {
    state.drop("editor_path");
    state.drop("editor_text");
    state.drop("editor_error");
    state.drop("editor_dirty");
    state.drop("confirm_editor_close");
    state.drop("viewer_path");
    state.drop("viewer_kind");
    state.drop("viewer_image_src");
    state.drop("viewer_media_url");
    state.drop("viewer_zip_entries");
    state.drop("viewer_props");
    state.drop("viewer_error");
    state.drop("viewer_mode");
    try {
        br.eval(
            "if(window.__fmspBlobUrl){try{URL.revokeObjectURL(window.__fmspBlobUrl);}catch(_){}window.__fmspBlobUrl=null;}"
        );
    } catch (_e) {
    }
}

fn mount_media_js(kind: string, murl: string, b64: string, mime: string) {
    let payload = json_write({
        "kind": kind, "url": murl, "b64": b64, "mime": mime
    });
    let script = r#"(function(cfg){
  if(window.__fmspBlobUrl){try{URL.revokeObjectURL(window.__fmspBlobUrl);}catch(_){}window.__fmspBlobUrl=null;}
  function makeBlob(){
    if(!cfg.b64)return '';
    var bin=atob(cfg.b64),arr=new Uint8Array(bin.length);
    for(var i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);
    var url=URL.createObjectURL(new Blob([arr],{type:cfg.mime||'application/octet-stream'}));
    window.__fmspBlobUrl=url;
    return url;
  }
  var tries=0;
  function mount(){
    var host=document.getElementById('fmsp-media-host');
    if(!host){if(tries++<40)setTimeout(mount,25);return;}
    host.innerHTML='';
    var preferBlob=(cfg.kind==='pdf'||cfg.kind==='audio')&&cfg.b64;
    var src=preferBlob?makeBlob():(cfg.url||makeBlob());
    if(!src){host.innerHTML='<div class="muted">Preview unavailable. Use Open Externally above.</div>';return;}
    if(cfg.kind==='pdf'){
      var ifr=document.createElement('iframe');
      ifr.className='fmsp-viewer-pdf';
      ifr.src=src;
      host.appendChild(ifr);
    }else if(cfg.kind==='video'){
      var v=document.createElement('video');
      v.className='fmsp-viewer-video';
      v.controls=true;v.playsInline=true;v.preload='metadata';
      v.onerror=function(){
        if(!v._fb&&cfg.b64){v._fb=true;var b=makeBlob();if(b){v.src=b;return;}}
        host.innerHTML='<div class="muted">This video codec cannot play inline. Tap Open Externally above.</div>';
      };
      v.src=src;
      host.appendChild(v);
    }else if(cfg.kind==='audio'){
      var a=document.createElement('audio');
      a.className='fmsp-viewer-audio';
      a.controls=true;a.preload='metadata';
      a.onerror=function(){
        if(!a._fb&&cfg.url&&src!==cfg.url){a._fb=true;a.src=cfg.url;return;}
        host.innerHTML='<div class="muted">This audio format cannot play inline. Tap Open Externally above.</div>';
      };
      a.src=src;
      host.appendChild(a);
    }
  }
  setTimeout(mount,20);
})("# + payload + ");";
    try {
        br.eval(script);
    } catch (_e) {
    }
}

fn build_media_url(path: string) -> string {
    let base = string(state.get_or("media_base_url", ""));
    let nonce = string(state.get_or("media_nonce", ""));
    if base == "" or nonce == "" {
        return "";
    }
    try {
        let hx = string(bytes(path).to_hex());
        return base + "/media?hex=" + hx + "&token=" + nonce;
    } catch (_e) {
        return "";
    }
}

public fn on_editor_leave_discard(_ev) {
    let next = string(state.get_or("pending_local_path", ""));
    close_editor();
    state.drop("pending_local_path");
    if next != "" {
        switch_local(next);
    }
}

public fn on_editor_leave_cancel(_ev) {
    state.drop("pending_local_path");
    state.drop("confirm_editor_leave");
}

// ---------------------------------------------------------------------
// Connections page
// ---------------------------------------------------------------------

public fn on_conn_field(ev) {
    let field = arg_of(ev);
    if field == "" {
        return;
    }
    let draft = state.get_map("conn_draft");
    if draft == null {
        draft = {
        };
    }
    draft[field] = value_of(ev);
    state.set("conn_draft", draft);
    state.drop("conn_form_error");
}

public fn on_conn_edit(ev) {
    let id = arg_of(ev);
    if active_svc == null or id == "" {
        return;
    }
    let c = active_svc.find_connection(id);
    if c == null {
        return;
    }
    state.set("conn_draft", {
        "label": string(c["label"]),
        "host": string(c["host"]),
        "port": string(c["port"]),
        "user": string(c["user"]),
        "pass": string(c["pass"]),
    });
    state.set("conn_editing", id);
}

public fn on_conn_cancel_edit(_ev) {
    state.drop("conn_draft");
    state.drop("conn_editing");
    state.drop("conn_form_error");
}

public fn on_conn_save(_ev) {
    if active_svc == null {
        return;
    }
    let draft = state.get_map("conn_draft");
    if draft.len() == 0 {
        draft = {
            "label": "", "host": "", "port": "", "user": "", "pass": ""
        };
    }
    let editing = string(state.get_or("conn_editing", ""));
    let res = active_svc.save_connection(draft, editing);
    if errors.is_ok_result(res) {
        state.drop("conn_draft");
        state.drop("conn_editing");
        state.drop("conn_form_error");
        state.drop("conn_add_open");
        toast("Connection saved: " + string(res["value"]["label"]), "success");
        sync_state();
        br.haptic("light");
    } else {
        state.set("conn_form_error", res["error"].message);
    }
}

public fn on_conn_delete(ev) {
    let id = arg_of(ev);
    if id != "" {
        state.set("confirm_conn_delete", id);
    }
}

public fn on_conn_confirm_delete(_ev) {
    let id = string(state.get_or("confirm_conn_delete", ""));
    if id == "" or active_svc == null {
        return;
    }
    if active_svc.delete_connection(id) {
        if string(state.get_or("active_conn_id", "")) == id {
            state.drop("active_conn_id");
            state.drop("remote_entries");
        }
        toast("Connection removed", "success");
        sync_state();
    }
    state.drop("confirm_conn_delete");
}

public fn on_conn_cancel_delete(_ev) {
    state.drop("confirm_conn_delete");
}

public fn on_conn_connect(ev) {
    let id = arg_of(ev);
    if active_svc == null or id == "" {
        return;
    }
    let conn = active_svc.find_connection(id);
    if conn == null {
        return;
    }
    state.set("active_conn_id", id);
    state.set("remote_path", cfg.REMOTE_ROOT);
    state.drop("remote_error");
    sync_state();
    refresh_remote();
    nav.switch_tab(1);
    if state.get_or("remote_ok", false) == true {
        toast("Connected: " + string(conn["label"]), "success");
    } else {
        toast("Could not connect to " + string(conn["label"]), "danger");
    }
}

public fn on_go_services(_ev) {
    state.drop("sidebar_open");
    nav.switch_tab(1);
}

public fn on_go_ftp(_ev) {
    state.drop("sidebar_open");
    nav.switch_tab(1);
}

public fn on_sidebar_toggle(_ev) {
    let cur = state.get_or("sidebar_open", false) == true;
    if cur {
        state.drop("sidebar_open");
    } else {
        state.set("sidebar_open", true);
    }
}

public fn on_sidebar_close(_ev) {
    state.drop("sidebar_open");
}

// ---------------------------------------------------------------------
// My Files hub helpers (search, quick-create)
// ---------------------------------------------------------------------

public fn on_local_search_field(ev) {
    state.set("local_search", value_of(ev).lower());
}

public fn on_conn_search_field(ev) {
    state.set("conn_search", value_of(ev).lower());
}

public fn on_local_filter(ev) {
    let filter = arg_of(ev);
    if filter == "all" or filter == "folders" or filter == "files" or filter == "recents" or filter == "favorites" or filter == "images" or filter == "videos" or filter == "audio" or filter == "docs" {
        state.set("local_filter", filter);
        let is_os_cat = filter == "folders" or filter == "images" or filter == "videos" or filter == "audio" or filter == "docs";
        if is_os_cat and active_svc != null and active_svc.has_native_fs() {
            let skey = string(state.get_or("local_sort_key", "name"));
            let sasc = state.get_or("local_sort_asc", true) == true;
            let raw = active_svc.list_os_by_category(filter, 500, false);
            state.set("os_cat_counts", active_svc.os_category_counts());
            state.set(
                "os_filter_entries",
                attach_desktop_previews(entry_model.sort_entries_by(raw, skey, sasc))
            );
            state.set("os_filter_active", true);
        } else {
            state.drop("os_filter_active");
            state.drop("os_filter_entries");
        }
    }
    state.drop("sidebar_open");
}

public fn on_quick_open(_ev) {
    state.drop("toast_msg");
    state.drop("top_menu_open");
    state.set("quick_open", true);
    state.set("quick_kind", "folder");
    state.set("quick_name", "");
}

public fn on_quick_open_kind(ev) {
    state.drop("toast_msg");
    state.drop("top_menu_open");
    let k = arg_of(ev);
    state.set("quick_open", true);
    state.set("quick_kind", if k == "file" {
        "file" } else {
        "folder"
    });
    state.set("quick_name", "");
}

public fn on_top_menu_toggle(_ev) {
    let cur = state.get_or("top_menu_open", false) == true;
    if cur {
        state.drop("top_menu_open");
    } else {
        state.drop("toast_msg");
        state.set("top_menu_open", true);
    }
}

public fn on_top_menu_close(_ev) {
    state.drop("top_menu_open");
}

public fn on_search_toggle(_ev) {
    state.drop("top_menu_open");
    let cur = state.get_or("search_open", false) == true;
    if cur {
        state.drop("search_open");
        state.set("local_search", "");
    } else {
        state.set("search_open", true);
    }
}

public fn on_local_view_toggle(_ev) {
    state.drop("top_menu_open");
    let cur = string(state.get_or("local_view_mode", "grid"));
    if cur == "grid" {
        state.set("local_view_mode", "details");
    } else {
        state.set("local_view_mode", "grid");
    }
}

public fn on_local_sort_cycle(_ev) {
    let cur = string(state.get_or("local_sort_key", "name"));
    let next = if cur == "name" {
        "type"
    } elif cur == "type" {
        "size"
    } elif cur == "size" {
        "mtime"
    } else {
        "name"
    };
    on_local_sort({
        "arg": next
    });
}

public fn on_quick_close(_ev) {
    state.drop("quick_open");
    state.drop("quick_name");
    state.drop("quick_kind");
}

public fn on_quick_kind_set(ev) {
    let k = arg_of(ev);
    if k == "folder" or k == "file" {
        state.set("quick_kind", k);
    }
}

public fn on_quick_ext_set(ev) {
    let ext = arg_of(ev);
    if ext == "" {
        return;
    }
    state.set("quick_kind", "file");
    let cur = string(state.get_or("quick_name", "")).trim();
    if cur == "" {
        state.set("quick_name", "untitled" + ext);
        return;
    }
    if not cur.lower().ends_with(ext) {
        state.set("quick_name", cur + ext);
    }
}

public fn on_quick_name_field(ev) {
    state.set("quick_name", value_of(ev));
}

/// arg: "folder" | "file" (or empty on Enter submit -> uses quick_kind).
public fn on_quick_exec(ev) {
    let kind = arg_of(ev);
    if kind == "" {
        kind = string(state.get_or("quick_kind", "folder"));
    }
    let name = string(state.get_or("quick_name", "")).trim();
    if name == "" {
        toast("Enter a name first", "danger");
        return;
    }
    if not entry_model.valid_child_name(name) {
        toast("Use a valid name without slashes or reserved characters", "danger");
        return;
    }
    let dir = string(state.get_or("local_path", cfg.downloads_dir()));
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        let target_path = entry_model.join_path(dir, name);
        if kind == "folder" {
            ios_native_call("ios_fs_mkdir", json_write({
                "path": target_path
            }), "ios_fs_op_done");
        } else {
            ios_native_call("ios_fs_write_text", json_write({
                "path": target_path, "content": "", "create_only": true
            }), "ios_fs_op_done");
        }
        state.drop("quick_open");
        state.drop("quick_name");
        state.drop("quick_kind");
        br.haptic("light");
        return;
    }
    if kind == "folder" {
        let res = active_svc.local_mkdir(entry_model.join_path(dir, name));
        if errors.is_ok_result(res) {
            toast("Folder created: " + name, "success");
        } else {
            toast(res["error"].message, "danger");
            return;
        }
    } else {
        let res = active_svc.create_text_file(entry_model.join_path(dir, name));
        if errors.is_ok_result(res) {
            toast("File created: " + name, "success");
        } else {
            toast(res["error"].message, "danger");
            return;
        }
    }
    state.drop("quick_open");
    state.drop("quick_name");
    state.drop("quick_kind");
    refresh_local();
    br.haptic("light");
}

// ---------------------------------------------------------------------
// Connections page helpers (add-service sheet)
// ---------------------------------------------------------------------

public fn on_conn_add_open(_ev) {
    state.set("conn_add_open", true);
}

public fn on_conn_add_close(_ev) {
    state.drop("conn_add_open");
}

// ---------------------------------------------------------------------
// LAN share (one-click upload link)
// ---------------------------------------------------------------------

public fn on_share_start(_ev) {
    state.drop("sidebar_open");
    let existing = string(state.get_or("share_link", ""));
    if existing != "" {
        toast("Sharing is already active", "info");
        try {
            br.open_url(existing);
        } catch (_e) {
            let _ = _e;
        }
        return;
    }
    let nonce = br.session_nonce();
    let share_port = SHARE_PORT;
    if active_svc != null and not active_svc.has_native_fs() {
        toast("Starting Wi-Fi Transfer…", "info");
        ios_native_call("lan_share_start", json_write({
            "port": share_port, "token": nonce
        }), "share_native_started");
        return;
    }
    let dir = entry_model.normalize_path(
        string(state.get_or("local_path", cfg.downloads_dir()))
    );
    if not is_dir(dir) {
        dir = cfg.downloads_dir();
    }
    let res = share.start(dir, SHARE_PORT, nonce);
    if errors.is_ok_result(res) {
        let info = res["value"];
        state.set("share_link", string(info["link"]));
        state.set("share_port", string(info["port"]));
        state.set("share_dir", dir);
        state.set("share_nonce", string(info["token"]));
        toast("Web File Manager live: " + string(info["link"]), "success");
        try {
            br.open_url(string(info["link"]));
        } catch (_e) {
            let _ = _e;
        }
        sync_state();
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_share_native_started(ev) {
    let raw = "";
    if ev != null and type_of(ev) == "map" and ev.has("arg") {
        raw = string(ev["arg"]);
    }
    if raw == "" {
        toast("Wi-Fi Transfer failed to start", "danger");
        return;
    }
    let info = null;
    try {
        info = json_parse(raw);
    } catch (_e) {
        let _ = _e;
        toast("Wi-Fi Transfer returned invalid response", "danger");
        return;
    }
    if type_of(info) != "map" or not info.has("ok") or info["ok"] != true {
        let err = if type_of(info) == "map" and info.has("error") {
            string(info["error"])
        } else {
            "Wi-Fi Transfer failed to start"
        };
        toast(err, "danger");
        return;
    }
    let link = string(info["link"]);
    let default_port = SHARE_PORT;
    let port = if info.has("port") {
        string(info["port"])
    } else {
        string(default_port)
    };
    state.set("share_link", link);
    state.set("share_port", port);
    state.set("share_dir", "ios://Documents/FMSP");
    toast("Wi-Fi Transfer live — open on PC/Mac while keeping FMSP open: " + link, "success");
    ios_native_call("ios_fs_list", json_write({
        "path": ""
    }), "ios_fs_listed");
    sync_state();
}

public fn on_share_native_stopped(_ev) {
    state.drop("share_link");
    state.drop("share_port");
    state.drop("share_dir");
    toast("Sharing stopped", "success");
    sync_state();
}

public fn on_share_open(_ev) {
    let link = string(state.get_or("share_link", ""));
    if link == "" {
        return;
    }
    try {
        br.open_url(link);
    } catch (_e) {
        let _ = _e;
    }
}

public fn on_share_copy(_ev) {
    let link = string(state.get_or("share_link", ""));
    if link == "" {
        return;
    }
    try {
        br.copy_text(link);
    } catch (_e) {
        let _ = _e;
    }
    toast("Link copied: " + link, "success");
}

public fn on_share_stop(_ev) {
    if active_svc != null and not active_svc.has_native_fs() {
        ios_native_call("lan_share_stop", "{}", "share_native_stopped");
        state.drop("share_link");
        state.drop("share_port");
        state.drop("share_dir");
        state.drop("share_nonce");
        state.drop("tunnel_link");
        state.drop("tunnel_loading");
        toast("Sharing stopped", "success");
        sync_state();
        return;
    }
    let _ = share.stop_cloudflare_tunnel(
        cfg.data_dir(),
        string(state.get_or("tunnel_pid", ""))
    );
    state.drop("tunnel_link");
    state.drop("tunnel_pid");
    state.drop("tunnel_loading");
    let sdir = string(state.get_or("share_dir", cfg.downloads_dir()));
    let res = share.stop(sdir);
    if errors.is_ok_result(res) {
        state.drop("share_link");
        state.drop("share_port");
        state.drop("share_dir");
        state.drop("share_nonce");
        toast("Sharing stopped", "success");
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_tunnel_start(_ev) {
    state.drop("sidebar_open");
    if state.get_or("tunnel_loading", false) == true {
        toast("Public Tunnel is starting…", "info");
        return;
    }
    let existing = string(state.get_or("tunnel_link", ""));
    if existing != "" {
        toast("Tunnel already live: " + existing, "info");
        try {
            br.open_url(existing);
        } catch (_e) {
        }
        return;
    }
    if active_svc != null and not active_svc.has_native_fs() {
        let nonce = string(state.get_or("share_nonce", ""));
        if nonce == "" {
            nonce = br.session_nonce();
            state.set("share_nonce", nonce);
        }
        state.set("tunnel_loading", true);
        toast("Starting worldwide public HTTPS tunnel…", "info");
        sync_state();
        ios_native_call("tunnel_start", json_write({
            "port": SHARE_PORT, "token": nonce
        }), "tunnel_native_started");
        return;
    }

    // Ensure local Web File Manager server is listening before opening Cloudflare Quick Tunnel.
    let s_link = string(state.get_or("share_link", ""));
    let s_port = 0;
    let s_tok = string(state.get_or("share_nonce", ""));
    if s_link == "" {
        let dir = entry_model.normalize_path(
            string(state.get_or("local_path", cfg.downloads_dir()))
        );
        if not is_dir(dir) {
            dir = cfg.downloads_dir();
        }
        let nonce = br.session_nonce();
        let res = share.start(dir, SHARE_PORT, nonce);
        if not errors.is_ok_result(res) {
            toast(res["error"].message, "danger");
            return;
        }
        let info = res["value"];
        state.set("share_link", string(info["link"]));
        state.set("share_port", string(info["port"]));
        state.set("share_dir", dir);
        state.set("share_nonce", string(info["token"]));
        s_port = int(info["port"]);
        s_tok = string(info["token"]);
    } else {
        s_port = int(state.get_or("share_port", string(SHARE_PORT)));
        if s_tok == "" {
            s_tok = share.query_value(s_link, "token");
        }
    }

    state.set("tunnel_loading", true);
    toast("Starting free Cloudflare Tunnel… (first run downloads cloudflared)", "info");
    appkit.set_bg_busy(true);
    let data_dir = cfg.data_dir();
    spawn (fn() {
        let tr = share.start_cloudflare_tunnel(s_port, s_tok, data_dir);
        state.drop("tunnel_loading");
        if errors.is_ok_result(tr) {
            let tv = tr["value"];
            let tlink = string(tv["link"]);
            state.set("tunnel_link", tlink);
            state.set("tunnel_pid", string(tv["pid"]));
            toast("Cloudflare Tunnel live worldwide: " + tlink, "success");
            try {
                br.open_url(tlink);
            } catch (_e) {
            }
        } else {
            toast(tr["error"].message, "danger");
        }
        sync_state();
        appkit.request_render();
        appkit.set_bg_busy(false);
    });
}

public fn on_tunnel_native_started(ev) {
    state.drop("tunnel_loading");
    let raw = "";
    if ev != null and type_of(ev) == "map" and ev.has("arg") {
        raw = string(ev["arg"]);
    }
    if raw == "" {
        toast("Public tunnel failed to start", "danger");
        sync_state();
        return;
    }
    let info = null;
    try {
        info = json_parse(raw);
    } catch (_e) {
        let _ = _e;
        toast("Public tunnel returned invalid response", "danger");
        sync_state();
        return;
    }
    if type_of(info) != "map" or not info.has("ok") or info["ok"] != true {
        let err = if type_of(info) == "map" and info.has("error") {
            string(info["error"])
        } else {
            "Public tunnel failed to start"
        };
        toast(err, "danger");
        sync_state();
        return;
    }
    let tlink = string(info["link"]);
    state.set("tunnel_link", tlink);
    if info.has("lan_link") and string(info["lan_link"]) != "" and string(state.get_or("share_link", "")) == "" {
        state.set("share_link", string(info["lan_link"]));
        let default_port = SHARE_PORT;
        let port = if info.has("port") {
            string(info["port"])
        } else {
            string(default_port)
        };
        state.set("share_port", port);
        state.set("share_dir", "ios://Documents/FMSP");
    }
    toast("Public Tunnel live worldwide: " + tlink, "success");
    ios_native_call("ios_fs_list", json_write({
        "path": ""
    }), "ios_fs_listed");
    sync_state();
}

public fn on_tunnel_native_stopped(_ev) {
    state.drop("tunnel_link");
    state.drop("tunnel_loading");
    sync_state();
}

public fn on_tunnel_open(_ev) {
    let link = string(state.get_or("tunnel_link", ""));
    if link == "" {
        return;
    }
    try {
        br.open_url(link);
    } catch (_e) {
    }
}

public fn on_tunnel_copy(_ev) {
    let link = string(state.get_or("tunnel_link", ""));
    if link == "" {
        return;
    }
    try {
        br.copy_text(link);
    } catch (_e) {
    }
    toast("Tunnel link copied: " + link, "success");
}

public fn on_tunnel_stop(_ev) {
    if active_svc != null and not active_svc.has_native_fs() {
        ios_native_call("tunnel_stop", "{}", "tunnel_native_stopped");
        state.drop("tunnel_link");
        state.drop("tunnel_loading");
        toast("Public Tunnel stopped", "success");
        sync_state();
        return;
    }
    let pid = string(state.get_or("tunnel_pid", ""));
    let _ = share.stop_cloudflare_tunnel(cfg.data_dir(), pid);
    state.drop("tunnel_link");
    state.drop("tunnel_pid");
    state.drop("tunnel_loading");
    toast("Cloudflare Tunnel stopped", "success");
    sync_state();
}

// ---------------------------------------------------------------------
// Remote add-sheet (upload / create-folder GUI)
// ---------------------------------------------------------------------

public fn on_remote_add_open(_ev) {
    state.set("remote_add_open", true);
}

public fn on_remote_add_close(_ev) {
    state.drop("remote_add_open");
}

// ---------------------------------------------------------------------
// Remote browser page
// ---------------------------------------------------------------------

public fn on_remote_refresh(_ev) {
    refresh_remote();
}

public fn on_remote_enter(ev) {
    let path = arg_of(ev);
    if path == "" {
        return;
    }
    state.set("remote_path", path);
    refresh_remote();
}

public fn on_remote_up(_ev) {
    state.set(
        "remote_path",
        entry_model.parent_path(string(state.get_or("remote_path", cfg.REMOTE_ROOT)))
    );
    refresh_remote();
}

public fn on_remote_mkdir_field(ev) {
    state.set("remote_mkdir_name", value_of(ev));
}

public fn on_remote_mkdir(_ev) {
    let conn = active_conn();
    let name = string(state.get_or("remote_mkdir_name", "")).trim();
    if conn == null {
        toast("Connect to a server first", "danger");
        return;
    }
    if name == "" {
        toast("Enter a folder name", "danger");
        return;
    }
    if not entry_model.valid_child_name(name) {
        toast("Use a valid folder name without slashes or reserved characters", "danger");
        return;
    }
    let path = entry_model.join_path(
        string(state.get_or("remote_path", cfg.REMOTE_ROOT)),
        name
    );
    let res = active_svc.mkdir_remote(conn, path);
    if errors.is_ok_result(res) {
        state.drop("remote_mkdir_name");
        state.drop("remote_add_open");
        toast("Folder created: " + name, "success");
        refresh_remote();
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_remote_delete_ask(ev) {
    let path = arg_of(ev);
    if path != "" {
        state.set("confirm_remote_delete", path);
    }
}

public fn on_remote_delete_confirm(_ev) {
    let conn = active_conn();
    let path = string(state.get_or("confirm_remote_delete", ""));
    if conn == null or path == "" {
        return;
    }
    let res = active_svc.delete_remote(conn, path);
    if errors.is_ok_result(res) {
        toast("Deleted: " + entry_model.base_name(path), "success");
    } else {
        toast(res["error"].message, "danger");
    }
    state.drop("confirm_remote_delete");
    refresh_remote();
}

public fn on_remote_delete_cancel(_ev) {
    state.drop("confirm_remote_delete");
}

public fn on_remote_download(ev) {
    let conn = active_conn();
    let path = arg_of(ev);
    if conn == null or path == "" {
        return;
    }
    let safe_name = entry_model.safe_base_name(path);
    if safe_name == "" {
        toast("That server filename is not safe to download", "danger");
        return;
    }
    let dest = cfg.downloads_dir() + "/" + safe_name;
    if file_exists(dest) {
        toast("A file with that name already exists in Downloads", "danger");
        return;
    }
    let res = active_svc.download_remote(conn, path, dest);
    if errors.is_ok_result(res) {
        toast("Downloaded to " + dest, "success");
        br.haptic("light");
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_remote_upload_field(ev) {
    state.set("remote_upload_path", value_of(ev));
}

public fn on_remote_upload(_ev) {
    let conn = active_conn();
    let local_p = string(state.get_or("remote_upload_path", "")).trim();
    if conn == null {
        toast("Connect to a server first", "danger");
        return;
    }
    if local_p == "" {
        toast("Enter the full path of a local file", "danger");
        return;
    }
    if not is_file(local_p) {
        toast("Local file not found: " + local_p, "danger");
        return;
    }
    let dest_dir = string(state.get_or("remote_path", cfg.REMOTE_ROOT));
    let res = active_svc.upload_remote(conn, local_p, dest_dir);
    if errors.is_ok_result(res) {
        state.drop("remote_upload_path");
        state.drop("remote_add_open");
        toast("Uploaded " + entry_model.base_name(local_p), "success");
        refresh_remote();
        br.haptic("light");
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_remote_rename_ask(ev) {
    let path = arg_of(ev);
    if path != "" {
        state.set("rename_target", path);
        state.set("rename_new_name", entry_model.base_name(path));
    }
}

public fn on_remote_rename_field(ev) {
    state.set("rename_new_name", value_of(ev));
}

public fn on_remote_rename_exec(_ev) {
    let conn = active_conn();
    let old_path = string(state.get_or("rename_target", ""));
    let new_name = string(state.get_or("rename_new_name", "")).trim();
    if conn == null {
        toast("Connect to a server first", "danger");
        return;
    }
    if old_path == "" {
        return;
    }
    if new_name == "" {
        toast("Enter a new name", "danger");
        return;
    }
    if not entry_model.valid_child_name(new_name) {
        toast("Use a valid name without slashes or reserved characters", "danger");
        return;
    }
    let new_path = entry_model.parent_path(old_path);
    if new_path == "/" {
        new_path = "/" + new_name;
    } else {
        new_path = new_path + "/" + new_name;
    }
    let res = active_svc.rename_remote(conn, old_path, new_path);
    if errors.is_ok_result(res) {
        toast("Renamed to " + new_name, "success");
    } else {
        toast(res["error"].message, "danger");
    }
    state.drop("rename_target");
    state.drop("rename_new_name");
    refresh_remote();
}

public fn on_remote_rename_cancel(_ev) {
    state.drop("rename_target");
    state.drop("rename_new_name");
}

// ---------------------------------------------------------------------
// Local browser page
// ---------------------------------------------------------------------

public fn on_local_open(ev) {
    let path = arg_of(ev);
    if path == "" {
        return;
    }
    open_local_path(path);
}

fn open_local_path(raw_path: string) {
    let path = entry_model.normalize_path(raw_path);
    if active_svc == null {
        return;
    }
    if not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        let cur_list = state.get_list("local_entries");
        for item in cur_list {
            if entry_model.normalize_path(string(item["path"])) == path and item["is_dir"] == true {
                switch_local(path);
                return;
            }
        }
        let nm = entry_model.base_name(path);
        let vk = entry_model.viewer_kind(nm);
        let plat = string(state.get_or("native_platform", "ios"));
        if vk == "image" or vk == "video" or vk == "audio" or vk == "pdf" or vk == "zip" or vk == "binary" or (plat == "android" and vk != "text") {
            ios_native_call("ios_open_file", json_write({
                "path": path
            }), "ios_fs_op_done");
            return;
        }
        ios_native_call("ios_fs_read_file", json_write({
            "path": path
        }), "ios_fs_opened");
        return;
    }
    if active_svc.is_local_dir(path) {
        switch_local(path);
        return;
    }
    active_svc.record_recent(path);
    state.set("recents", active_svc.recent_files());
    let name = entry_model.base_name(path);
    let vkind = entry_model.viewer_kind(name);
    clear_viewer_state();
    let props = active_svc.file_properties(path);
    state.set("viewer_props", props);
    if vkind == "text" {
        let res = active_svc.read_text(path);
        state.set("editor_path", path);
        state.set("viewer_path", path);
        state.set("viewer_kind", "text");
        state.set("viewer_mode", "edit");
        if errors.is_ok_result(res) {
            state.set("editor_text", res["value"]);
        } else {
            state.set("editor_error", res["error"].message);
        }
        return;
    }
    let res = active_svc.open_with_system(path);
    if errors.is_ok_result(res) {
        toast("Opened " + name + " in default app", "success");
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_local_back(_ev) {
    let back = state.get_list("nav_back");
    if back.len() == 0 {
        return;
    }
    let prev = string(back[back.len() - 1]);
    let next_back = [];
    let i = 0;
    while i < back.len() - 1 {
        next_back.push(back[i]);
        i += 1;
    }
    let cur = entry_model.normalize_path(
        string(state.get_or("local_path", cfg.downloads_dir()))
    );
    let fwd = state.get_list("nav_forward");
    if cur != "" {
        fwd.push(cur);
    }
    state.set("nav_back", next_back);
    state.set("nav_forward", fwd);
    switch_local(prev, false);
}

public fn on_local_forward(_ev) {
    let fwd = state.get_list("nav_forward");
    if fwd.len() == 0 {
        return;
    }
    let nxt = string(fwd[fwd.len() - 1]);
    let next_fwd = [];
    let i = 0;
    while i < fwd.len() - 1 {
        next_fwd.push(fwd[i]);
        i += 1;
    }
    let cur = entry_model.normalize_path(
        string(state.get_or("local_path", cfg.downloads_dir()))
    );
    let back = state.get_list("nav_back");
    if cur != "" {
        back.push(cur);
    }
    state.set("nav_forward", next_fwd);
    state.set("nav_back", back);
    switch_local(nxt, false);
}

public fn on_local_goto(ev) {
    state.drop("sidebar_open");
    state.drop("os_filter_active");
    state.drop("os_filter_entries");
    state.set("local_filter", "all");
    let target = arg_of(ev);
    if target != "" {
        switch_local(target);
    }
}

public fn on_local_crumb(ev) {
    let target = arg_of(ev);
    if target != "" {
        switch_local(target);
    }
}

public fn on_local_view_mode(ev) {
    let mode = arg_of(ev);
    if mode == "details" or mode == "grid" {
        state.set("local_view_mode", mode);
    }
}

public fn on_local_sort(ev) {
    let key = arg_of(ev);
    if key != "name" and key != "size" and key != "type" and key != "mtime" {
        return;
    }
    let cur_key = string(state.get_or("local_sort_key", "name"));
    let cur_asc = state.get_or("local_sort_asc", true) == true;
    let next_asc = if cur_key == key {
        not cur_asc } else {
        true
    };
    state.set("local_sort_key", key);
    state.set("local_sort_asc", next_asc);
    let entries = state.get_list("local_entries");
    if entries.len() > 0 {
        state.set("local_entries", entry_model.sort_entries_by(entries, key, next_asc));
    }
}

public fn on_local_copy_clip(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" {
        return;
    }
    state.set("clip_mode", "copy");
    state.set("clip_path", path);
    state.set("clip_paths", [path]);
    toast("Copied: " + entry_model.base_name(path), "info");
}

public fn on_local_cut_clip(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" {
        return;
    }
    state.set("clip_mode", "cut");
    state.set("clip_path", path);
    state.set("clip_paths", [path]);
    toast("Cut: " + entry_model.base_name(path), "info");
}

public fn on_item_actions_open(ev) {
    state.drop("toast_msg");
    let raw = arg_of(ev);
    if raw == "" {
        return;
    }
    let path = entry_model.normalize_path(raw);
    let entries = state.get_list("local_entries");
    for e in entries {
        if entry_model.normalize_path(string(e["path"])) == path {
            let name = string(e["name"]);
            let is_d = e["is_dir"] == true;
            let cat = entry_model.media_category(name, is_d);
            let slbl = if is_d {
                "Folder"
            } elif e.has("size_label") {
                string(e["size_label"])
            } else {
                ""
            };
            state.set("action_item", {
                "path": path,
                "name": name,
                "is_dir": is_d,
                "cat": cat,
                "size_label": slbl,
            });
            return;
        }
    }
    let bname = entry_model.base_name(path);
    state.set("action_item", {
        "path": path,
        "name": bname,
        "is_dir": false,
        "cat": entry_model.media_category(bname, false),
        "size_label": "",
    });
}

public fn on_item_actions_close(_ev) {
    state.drop("action_item");
}

public fn on_clip_clear(_ev) {
    state.drop("clip_mode");
    state.drop("clip_path");
    state.drop("clip_paths");
    state.drop("photos_clip_ids");
    state.drop("photos_clip_mode");
}

public fn on_clip_pick_folder(_ev) {
    let pids = state.get_list("photos_clip_ids");
    if pids.len() > 0 {
        state.set("picker_mode", "photos_paste");
        open_move_picker();
        return;
    }
    let srcs = state.get_list("clip_paths");
    if srcs.len() == 0 and string(state.get_or("clip_path", "")) == "" {
        return;
    }
    let mode = string(state.get_or("clip_mode", "copy"));
    state.set("picker_mode", mode);
    open_move_picker();
}

public fn on_sel_mode_toggle(_ev) {
    state.drop("top_menu_open");
    let cur = state.get_or("select_mode", false) == true;
    if cur {
        state.drop("select_mode");
        state.drop("selected_paths");
        state.drop("confirm_bulk_delete");
    } else {
        state.set("select_mode", true);
        state.set("selected_paths", []);
    }
}

public fn on_sel_toggle(ev) {
    let raw = arg_of(ev);
    if raw == "" {
        return;
    }
    let path = entry_model.normalize_path(raw);
    let cur = state.get_list("selected_paths");
    let next = [];
    let found = false;
    for p in cur {
        let np = entry_model.normalize_path(string(p));
        if np == path {
            found = true;
        } else {
            next.push(np);
        }
    }
    if not found {
        next.push(path);
    }
    state.set("selected_paths", next);
}

public fn on_sel_all(_ev) {
    let entries = state.get_list("local_entries");
    let query = string(state.get_or("local_search", ""));
    let filter = string(state.get_or("local_filter", "all"));
    let all_p = [];
    for e in entries {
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
        if query != "" and not string(e["name"]).lower().contains(query) {
            continue;
        }
        all_p.push(entry_model.normalize_path(string(e["path"])));
    }
    state.set("selected_paths", all_p);
}

public fn on_sel_clear(_ev) {
    state.set("selected_paths", []);
}

public fn on_sel_move_start(_ev) {
    let sel = state.get_list("selected_paths");
    if sel.len() == 0 {
        toast("Select at least one file or folder first", "info");
        return;
    }
    state.set("clip_mode", "cut");
    state.set("clip_paths", sel);
    state.set("clip_path", string(sel[0]));
    state.drop("select_mode");
    state.drop("selected_paths");
    open_move_picker();
}

public fn on_sel_copy_start(_ev) {
    let sel = state.get_list("selected_paths");
    if sel.len() == 0 {
        toast("Select at least one file or folder first", "info");
        return;
    }
    state.set("clip_mode", "copy");
    state.set("clip_paths", sel);
    state.set("clip_path", string(sel[0]));
    state.drop("select_mode");
    state.drop("selected_paths");
    open_move_picker();
}

fn open_move_picker() {
    state.drop("toast_msg");
    let cur = entry_model.normalize_path(
        string(state.get_or("local_path", cfg.downloads_dir()))
    );
    state.set("move_picker_open", true);
    state.set("picker_mkdir_name", "");
    load_picker_dirs(cur);
}

fn load_picker_dirs(raw_dir: string) {
    let dir = entry_model.normalize_path(raw_dir);
    state.set("picker_path", dir);
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.set("picker_loading", true);
        ios_native_call("ios_fs_list", json_write({
            "path": dir
        }), "ios_fs_picker_listed");
        return;
    }
    state.set("picker_loading", false);
    if active_svc == null {
        state.set("picker_dirs", []);
        return;
    }
    let res = active_svc.list_local(dir);
    if errors.is_ok_result(res) {
        let dirs = [];
        for e in res["value"] {
            if e["is_dir"] == true {
                dirs.push(e);
            }
        }
        state.set("picker_dirs", entry_model.sort_entries_by(dirs, "name", true));
    } else {
        state.set("picker_dirs", []);
    }
}

public fn on_picker_goto(ev) {
    let target = arg_of(ev);
    if target != "" {
        load_picker_dirs(target);
    }
}

public fn on_picker_up(_ev) {
    let cur = entry_model.normalize_path(string(state.get_or("picker_path", "FMSP")));
    if cur == "FMSP" or cur == "/" {
        return;
    }
    let parent = entry_model.parent_path(cur);
    if parent == "/" and state.get_or("ios_fs_active", false) == true {
        parent = "FMSP";
    }
    load_picker_dirs(parent);
}

public fn on_picker_mkdir_field(ev) {
    state.set("picker_mkdir_name", value_of(ev));
}

public fn on_picker_mkdir_exec(_ev) {
    let name = string(state.get_or("picker_mkdir_name", "")).trim();
    if name == "" or not entry_model.valid_child_name(name) {
        toast("Enter a valid folder name", "danger");
        return;
    }
    let cur = string(state.get_or("picker_path", "FMSP"));
    let target_path = entry_model.join_path(cur, name);
    state.set("picker_mkdir_name", "");
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.set("picker_pending_dir", target_path);
        state.set("picker_loading", true);
        ios_native_call("ios_fs_mkdir", json_write({
            "path": target_path
        }), "ios_fs_picker_mkdir_done");
        return;
    }
    if active_svc != null {
        let r = active_svc.local_mkdir(target_path);
        if errors.is_ok_result(r) {
            toast("Created folder " + name, "success");
            load_picker_dirs(target_path);
            refresh_local();
        } else {
            toast(r["error"].message, "danger");
        }
    }
}

public fn on_ios_fs_picker_mkdir_done(ev) {
    let pending = string(state.get_or("picker_pending_dir", ""));
    state.drop("picker_pending_dir");
    let info = parse_ios_arg(ev);
    if info != null and info.has("ok") and info["ok"] == true {
        toast("Folder created", "success");
        if pending != "" {
            load_picker_dirs(pending);
        }
        refresh_local();
    } else {
        state.set("picker_loading", false);
        let err = if info != null and info.has("error") {
            string(info["error"]) } else {
            "Could not create folder"
        };
        toast(err, "danger");
    }
}

public fn on_picker_mkdir_toggle(_ev) {
    let cur = state.get_or("picker_mkdir_open", false) == true;
    if cur {
        state.drop("picker_mkdir_open");
        state.drop("picker_mkdir_name");
    } else {
        state.set("picker_mkdir_open", true);
    }
}

public fn on_picker_close(_ev) {
    state.drop("move_picker_open");
    state.drop("picker_mode");
    state.drop("picker_dirs");
    state.drop("picker_mkdir_open");
    state.drop("picker_mkdir_name");
    state.drop("picker_pending_dir");
    state.drop("picker_loading");
}

public fn on_picker_exec(_ev) {
    let dest = entry_model.normalize_path(
        string(state.get_or("picker_path", cfg.downloads_dir()))
    );
    let pmode = string(state.get_or("picker_mode", ""));
    if pmode == "pick_dest" {
        state.set("photos_dest_path", dest);
        on_picker_close(null);
        toast("Import destination: " + dest, "info");
        return;
    }
    if pmode == "photos_paste" {
        let pids = state.get_list("photos_clip_ids");
        let is_move = string(state.get_or("photos_clip_mode", "copy")) == "move";
        on_picker_close(null);
        state.drop("photos_clip_ids");
        state.drop("photos_clip_mode");
        if pids.len() == 0 {
            return;
        }
        let verb = if is_move {
            "Moving " } else {
            "Copying "
        };
        state.set("photos_importing", true);
        toast(verb + string(pids.len()) + " item(s) to " + dest + "…", "info");
        ios_native_call("photos_export", json_write({
            "ids": pids, "dest_dir": dest, "move": is_move
        }), "photos_import_done");
        return;
    }
    let srcs = state.get_list("clip_paths");
    let single = string(state.get_or("clip_path", ""));
    if srcs.len() == 0 and single != "" {
        srcs = [single];
    }
    let mode = string(state.get_or("clip_mode", "cut"));
    if srcs.len() == 0 or active_svc == null {
        on_picker_close(null);
        return;
    }
    for s in srcs {
        let sn = entry_model.normalize_path(string(s));
        if dest == sn or dest.starts_with(sn + "/") {
            toast("Cannot place a folder inside itself", "danger");
            return;
        }
    }
    let is_cut = mode == "cut";
    on_picker_close(null);
    execute_transfer_to(srcs, dest, is_cut);
}

public fn on_picker_to_photos(_ev) {
    let srcs = state.get_list("clip_paths");
    let single = string(state.get_or("clip_path", ""));
    if srcs.len() == 0 and single != "" {
        srcs = [single];
    }
    let is_move = string(state.get_or("clip_mode", "copy")) == "cut";
    on_picker_close(null);
    if srcs.len() == 0 {
        toast("Select or copy photos/videos first", "info");
        return;
    }
    let media_paths = [];
    for p in srcs {
        let ps = string(p);
        let cat = entry_model.media_category(entry_model.base_name(ps), false);
        if cat == "image" or cat == "video" {
            media_paths.push(ps);
        }
    }
    if media_paths.len() == 0 {
        toast("Only photos and videos can be saved to Photos Gallery", "info");
        return;
    }
    state.drop("clip_mode");
    state.drop("clip_path");
    state.drop("clip_paths");
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        let verb = if is_move {
            "Moving " } else {
            "Saving "
        };
        toast(verb + string(media_paths.len()) + " item(s) to Photos Gallery…", "info");
        ios_native_call("ios_save_to_photos", json_write({
            "paths": media_paths, "move": is_move
        }), "ios_fs_op_done");
        return;
    }
    copy_media_to_pictures(media_paths);
}

public fn on_picker_to_apple_files(_ev) {
    let srcs = state.get_list("clip_paths");
    let single = string(state.get_or("clip_path", ""));
    if srcs.len() == 0 and single != "" {
        srcs = [single];
    }
    let is_move = string(state.get_or("clip_mode", "copy")) == "cut";
    on_picker_close(null);
    if srcs.len() == 0 {
        return;
    }
    state.drop("clip_mode");
    state.drop("clip_path");
    state.drop("clip_paths");
    ios_native_call("ios_save_to_files", json_write({
        "paths": srcs, "move": is_move
    }), "ios_fs_op_done");
}

fn copy_media_to_pictures(paths: list) {
    if active_svc == null {
        return;
    }
    let pic_dir = active_svc.pictures_dir();
    if pic_dir == "" {
        toast("Pictures folder not found on this system", "danger");
        return;
    }
    let copied = 0;
    let skipped = 0;
    for p in paths {
        let ps = string(p);
        let cat = entry_model.media_category(entry_model.base_name(ps), false);
        if cat != "image" and cat != "video" {
            skipped += 1;
            continue;
        }
        let res = active_svc.local_paste(ps, pic_dir, false);
        if errors.is_ok_result(res) {
            copied += 1;
        }
    }
    if copied > 0 {
        let extra = if skipped > 0 {
            " (" + string(skipped) + " non-media skipped)" } else {
            ""
        };
        toast("Copied " + string(copied) + " item(s) to Pictures" + extra, "success");
    } else {
        toast("Select image or video files to copy to Pictures", "info");
    }
}

public fn on_sel_photos_open(_ev) {
    let sel = state.get_list("selected_paths");
    if sel.len() == 0 {
        toast("Select photos or videos first", "info");
        return;
    }
    let media_n = 0;
    let skip_n = 0;
    for p in sel {
        let cat = entry_model.media_category(entry_model.base_name(string(p)), false);
        if cat == "image" or cat == "video" {
            media_n += 1;
        } else {
            skip_n += 1;
        }
    }
    if media_n == 0 {
        toast("Only photos and videos can be saved to Photos Gallery", "info");
        return;
    }
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.set("export_paths", sel);
        state.set("export_media_count", media_n);
        state.set("export_skip_count", skip_n);
        state.set("photos_sheet_open", true);
        return;
    }
    copy_media_to_pictures(sel);
    state.drop("select_mode");
    state.drop("selected_paths");
}

public fn on_sel_photos_single(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" {
        path = string(state.get_or("viewer_path", ""));
    }
    if path == "" {
        return;
    }
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.set("export_paths", [path]);
        state.set("export_media_count", 1);
        state.set("export_skip_count", 0);
        state.set("photos_sheet_open", true);
        return;
    }
    copy_media_to_pictures([path]);
}

public fn on_sel_copy_single(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" {
        path = string(state.get_or("viewer_path", ""));
    }
    if path == "" {
        return;
    }
    state.set("clip_mode", "copy");
    state.set("clip_paths", [path]);
    state.set("clip_path", path);
    state.set("picker_mode", "copy");
    open_move_picker();
}

public fn on_sel_move_single(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" {
        path = string(state.get_or("viewer_path", ""));
    }
    if path == "" {
        return;
    }
    state.set("clip_mode", "cut");
    state.set("clip_paths", [path]);
    state.set("clip_path", path);
    state.set("picker_mode", "cut");
    clear_viewer_state();
    open_move_picker();
}

public fn on_sel_share_single(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" {
        path = string(state.get_or("viewer_path", ""));
    }
    if path == "" {
        return;
    }
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        ios_native_call("ios_export_files", json_write({
            "paths": [path]
        }), "ios_fs_op_done");
        return;
    }
    state.set("desktop_share_item", {
        "path": entry_model.normalize_path(path),
        "name": entry_model.base_name(path),
    });
}

public fn on_desktop_share_close(_ev) {
    state.drop("desktop_share_item");
}

public fn on_desktop_share_reveal(_ev) {
    let item = state.get_map("desktop_share_item");
    let path = if item.has("path") {
        string(item["path"]) } else {
        ""
    };
    state.drop("desktop_share_item");
    if path == "" or active_svc == null {
        return;
    }
    let res = active_svc.reveal_in_file_manager(path);
    if errors.is_ok_result(res) {
        toast("Revealed " + entry_model.base_name(path), "success");
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_desktop_share_copy_path(_ev) {
    let item = state.get_map("desktop_share_item");
    let path = if item.has("path") {
        string(item["path"]) } else {
        ""
    };
    state.drop("desktop_share_item");
    if path == "" {
        return;
    }
    br.copy_text(path);
    toast("Copied path to clipboard", "success");
}

public fn on_desktop_share_wifi(_ev) {
    state.drop("desktop_share_item");
    on_share_start(null);
}

public fn on_desktop_share_tunnel(_ev) {
    state.drop("desktop_share_item");
    on_tunnel_start(null);
}

public fn on_sel_photos_close(_ev) {
    state.drop("photos_sheet_open");
    state.drop("export_paths");
}

public fn on_sel_photos_exec(ev) {
    let mode = arg_of(ev);
    let paths = state.get_list("export_paths");
    if paths.len() == 0 {
        paths = state.get_list("selected_paths");
    }
    state.drop("photos_sheet_open");
    state.drop("export_paths");
    if paths.len() == 0 {
        return;
    }
    let is_move = mode == "move";
    state.drop("select_mode");
    state.drop("selected_paths");
    if is_move {
        clear_viewer_state();
    }
    let verb = if is_move {
        "Moving " } else {
        "Saving "
    };
    toast(verb + string(paths.len()) + " item(s) to iPhone Photos…", "info");
    ios_native_call("ios_save_to_photos", json_write({
        "paths": paths, "move": is_move
    }), "ios_fs_op_done");
}

public fn on_sel_files_open(_ev) {
    let sel = state.get_list("selected_paths");
    if sel.len() == 0 {
        toast("Select at least one file first", "info");
        return;
    }
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.set("export_paths", sel);
        state.set("files_sheet_open", true);
        return;
    }
    if active_svc != null {
        let dir = string(state.get_or("local_path", cfg.downloads_dir()));
        let res = active_svc.open_with_system(dir);
        if errors.is_ok_result(res) {
            toast("Opened folder in system file manager", "success");
        } else {
            toast(res["error"].message, "danger");
        }
    }
}

public fn on_sel_files_close(_ev) {
    state.drop("files_sheet_open");
    state.drop("export_paths");
}

public fn on_sel_files_exec(ev) {
    let mode = arg_of(ev);
    let paths = state.get_list("export_paths");
    if paths.len() == 0 {
        paths = state.get_list("selected_paths");
    }
    state.drop("files_sheet_open");
    state.drop("export_paths");
    if paths.len() == 0 {
        return;
    }
    let is_move = mode == "move";
    state.drop("select_mode");
    state.drop("selected_paths");
    ios_native_call("ios_save_to_files", json_write({
        "paths": paths, "move": is_move
    }), "ios_fs_op_done");
}

public fn on_sel_export(_ev) {
    let sel = state.get_list("selected_paths");
    if sel.len() == 0 {
        toast("Select at least one file first", "info");
        return;
    }
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        ios_native_call("ios_export_files", json_write({
            "paths": sel
        }), "ios_fs_op_done");
        return;
    }
    let first = entry_model.normalize_path(string(sel[0]));
    let label = if sel.len() > 1 {
        string(sel.len()) + " selected items"
    } else {
        entry_model.base_name(first)
    };
    state.set("desktop_share_item", {
        "path": first,
        "name": label,
    });
}

public fn on_sel_delete_ask(_ev) {
    let sel = state.get_list("selected_paths");
    if sel.len() == 0 {
        return;
    }
    state.set("confirm_bulk_delete", true);
}

public fn on_sel_delete_cancel(_ev) {
    state.drop("confirm_bulk_delete");
}

public fn on_sel_delete_confirm(_ev) {
    let sel = state.get_list("selected_paths");
    state.drop("confirm_bulk_delete");
    if sel.len() == 0 or active_svc == null {
        return;
    }
    if not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.drop("select_mode");
        state.drop("selected_paths");
        ios_native_call("ios_fs_delete_many", json_write({
            "paths": sel
        }), "ios_fs_op_done");
        return;
    }
    let deleted = 0;
    for p in sel {
        let res = active_svc.local_delete(string(p));
        if errors.is_ok_result(res) {
            deleted += 1;
        }
    }
    state.drop("select_mode");
    state.drop("selected_paths");
    toast("Deleted " + string(deleted) + " item(s)", "success");
    refresh_local();
}

fn execute_transfer_to(srcs: list, dest: string, is_cut: bool) {
    if active_svc == null or srcs.len() == 0 {
        return;
    }
    if not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        let action = if is_cut {
            "ios_fs_move_many" } else {
            "ios_fs_copy_many"
        };
        if is_cut {
            state.drop("clip_mode");
            state.drop("clip_path");
            state.drop("clip_paths");
        }
        ios_native_call(action, json_write({
            "paths": srcs, "dest_dir": dest
        }), "ios_fs_op_done");
        return;
    }
    let ok_n = 0;
    let last_err = "";
    for s in srcs {
        let res = active_svc.local_paste(string(s), dest, is_cut);
        if errors.is_ok_result(res) {
            ok_n += 1;
        } else {
            last_err = res["error"].message;
        }
    }
    if ok_n > 0 {
        if is_cut {
            state.drop("clip_mode");
            state.drop("clip_path");
            state.drop("clip_paths");
            toast(
                "Moved " + string(ok_n) + " item(s) to " + entry_model.base_name(dest),
                "success"
            );
        } else {
            toast(
                "Copied " + string(ok_n) + " item(s) to " + entry_model.base_name(dest),
                "success"
            );
        }
        refresh_local();
    } else if last_err != "" {
        toast(last_err, "danger");
    }
}

public fn on_local_paste(_ev) {
    let pids = state.get_list("photos_clip_ids");
    if pids.len() > 0 {
        let dest = string(state.get_or("local_path", "FMSP"));
        let is_move = string(state.get_or("photos_clip_mode", "copy")) == "move";
        state.drop("photos_clip_ids");
        state.drop("photos_clip_mode");
        let verb = if is_move {
            "Moving " } else {
            "Copying "
        };
        state.set("photos_importing", true);
        toast(verb + string(pids.len()) + " item(s) to " + dest + "…", "info");
        ios_native_call("photos_export", json_write({
            "ids": pids, "dest_dir": dest, "move": is_move
        }), "photos_import_done");
        return;
    }
    let srcs = state.get_list("clip_paths");
    let single = string(state.get_or("clip_path", ""));
    if srcs.len() == 0 and single != "" {
        srcs = [single];
    }
    let mode = string(state.get_or("clip_mode", ""));
    if srcs.len() == 0 or active_svc == null {
        return;
    }
    let dest = string(state.get_or("local_path", cfg.downloads_dir()));
    execute_transfer_to(srcs, dest, mode == "cut");
}

public fn on_local_duplicate(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" or active_svc == null {
        return;
    }
    if not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        let parent = entry_model.parent_path(path);
        if parent == "/" or parent == "" {
            parent = "FMSP";
        }
        ios_native_call("ios_fs_copy_many", json_write({
            "paths": [path], "dest_dir": parent
        }), "ios_fs_op_done");
        return;
    }
    let res = active_svc.local_duplicate(path);
    if errors.is_ok_result(res) {
        toast("Duplicated: " + entry_model.base_name(path), "success");
        refresh_local();
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_local_zip(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" or active_svc == null {
        return;
    }
    let out_p = path + ".zip";
    let res = active_svc.create_zip_for_file(path, out_p);
    if errors.is_ok_result(res) {
        toast("Created archive: " + entry_model.base_name(out_p), "success");
        refresh_local();
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_local_unzip(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" or active_svc == null {
        return;
    }
    let dest = string(state.get_or("local_path", cfg.downloads_dir()));
    let res = active_svc.extract_zip(path, dest);
    if errors.is_ok_result(res) {
        let info = res["value"];
        toast("Extracted " + string(info["extracted"]) + " file(s)", "success");
        refresh_local();
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_local_open_system(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" {
        path = string(state.get_or("viewer_path", ""));
    }
    if path == "" {
        return;
    }
    if active_svc != null and not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        ios_native_call("ios_open_file", json_write({
            "path": path
        }), "ios_fs_op_done");
        return;
    }
    if active_svc != null {
        let res = active_svc.open_with_system(path);
        if errors.is_ok_result(res) {
            toast("Opened " + entry_model.base_name(path) + " in default app", "success");
        } else {
            toast(res["error"].message, "danger");
        }
    }
}

public fn on_local_props_open(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path == "" or active_svc == null {
        return;
    }
    state.set("props_item", active_svc.file_properties(path));
}

public fn on_local_props_close(_ev) {
    state.drop("props_item");
}

public fn on_local_fav_toggle(ev) {
    if active_svc == null {
        return;
    }
    let target = arg_of(ev);
    if target == "" {
        target = string(state.get_or("local_path", cfg.downloads_dir()));
    }
    let added = active_svc.toggle_favorite(target);
    state.set("favorites", active_svc.favorites());
    if added {
        toast("Added to Favorites", "success");
    } else {
        toast("Removed from Favorites", "info");
    }
}

public fn on_recent_open(ev) {
    let path = arg_of(ev);
    if path == "" {
        return;
    }
    if not file_exists(path) and not is_dir(path) {
        toast("File no longer exists on disk", "danger");
        return;
    }
    let parent = entry_model.parent_path(path);
    if parent != "" and is_dir(parent) {
        switch_local(parent);
    }
    open_local_path(path);
}

public fn on_viewer_close(_ev) {
    if string(state.get_or("editor_path", "")) != "" and state.get_or("editor_dirty", false) == true {
        state.set("confirm_editor_close", true);
        return;
    }
    clear_viewer_state();
}

public fn on_viewer_toggle_mode(_ev) {
    let cur = string(state.get_or("viewer_mode", "edit"));
    state.set("viewer_mode", if cur == "edit" {
        "preview" } else {
        "edit"
    });
}

public fn on_viewer_extract_zip(_ev) {
    let path = string(state.get_or("viewer_path", ""));
    if path == "" or active_svc == null {
        return;
    }
    let dest = string(state.get_or("local_path", cfg.downloads_dir()));
    let res = active_svc.extract_zip(path, dest);
    if errors.is_ok_result(res) {
        let info = res["value"];
        toast("Extracted " + string(info["extracted"]) + " file(s)", "success");
        refresh_local();
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_file_drop(ev) {
    if active_svc == null or ev == null {
        return;
    }
    let dest = string(state.get_or("local_path", cfg.downloads_dir()));
    let paths = [];
    if type_of(ev) == "list" {
        paths = ev;
    } else if type_of(ev) == "map" and ev.has("paths") and type_of(ev["paths"]) == "list" {
        paths = ev["paths"];
    }
    let copied = 0;
    for p in paths {
        let sp = string(p);
        if sp != "" {
            let r = active_svc.local_paste(sp, dest, false);
            if errors.is_ok_result(r) {
                copied += 1;
            }
        }
    }
    if copied > 0 {
        toast("Imported " + string(copied) + " dropped item(s)", "success");
        refresh_local();
    }
}

public fn on_local_up(_ev) {
    switch_local(
        entry_model.parent_path(string(state.get_or("local_path", cfg.downloads_dir())))
    );
}

public fn on_local_refresh(_ev) {
    refresh_local();
    if active_svc != null and active_svc.has_native_fs() and state.get_or("os_filter_active", false) == true {
        let flt = string(state.get_or("local_filter", "all"));
        let skey = string(state.get_or("local_sort_key", "name"));
        let sasc = state.get_or("local_sort_asc", true) == true;
        let raw = active_svc.list_os_by_category(flt, 500, true);
        state.set("os_cat_counts", active_svc.os_category_counts());
        state.set(
            "os_filter_entries",
            attach_desktop_previews(entry_model.sort_entries_by(raw, skey, sasc))
        );
    }
}

public fn on_local_mkdir_field(ev) {
    state.set("local_mkdir_name", value_of(ev));
}

public fn on_local_mkdir(_ev) {
    let name = string(state.get_or("local_mkdir_name", "")).trim();
    if name == "" or active_svc == null {
        return;
    }
    let path = entry_model.join_path(
        string(state.get_or("local_path", cfg.downloads_dir())),
        name
    );
    let res = active_svc.local_mkdir(path);
    if errors.is_ok_result(res) {
        state.drop("local_mkdir_name");
        toast("Folder created: " + name);
        refresh_local();
    } else {
        toast(res["error"].message);
    }
}

public fn on_local_delete_ask(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path != "" {
        state.set("confirm_local_delete", path);
    }
}

public fn on_local_delete_confirm(_ev) {
    let path = string(state.get_or("confirm_local_delete", ""));
    if path == "" or active_svc == null {
        return;
    }
    if not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.drop("confirm_local_delete");
        state.drop("editor_path");
        ios_native_call("ios_fs_delete", json_write({
            "path": path
        }), "ios_fs_op_done");
        return;
    }
    let res = active_svc.local_delete(path);
    if errors.is_ok_result(res) {
        toast("Deleted: " + entry_model.base_name(path), "success");
    } else {
        toast(res["error"].message, "danger");
    }
    state.drop("confirm_local_delete");
    state.drop("editor_path");
    refresh_local();
}

public fn on_local_delete_cancel(_ev) {
    state.drop("confirm_local_delete");
}

public fn on_local_rename_ask(ev) {
    state.drop("action_item");
    let path = arg_of(ev);
    if path != "" {
        state.set("rename_local_target", path);
        state.set("rename_local_name", entry_model.base_name(path));
    }
}

public fn on_local_rename_field(ev) {
    state.set("rename_local_name", value_of(ev));
}

public fn on_local_rename_exec(_ev) {
    let old_path = string(state.get_or("rename_local_target", ""));
    let new_name = string(state.get_or("rename_local_name", "")).trim();
    if old_path == "" or active_svc == null {
        return;
    }
    if new_name == "" {
        toast("Enter a new name", "danger");
        return;
    }
    if not entry_model.valid_child_name(new_name) {
        toast("Use a valid name without slashes or reserved characters", "danger");
        return;
    }
    let parent = entry_model.parent_path(old_path);
    let new_path = entry_model.join_path(parent, new_name);
    if not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.drop("rename_local_target");
        state.drop("rename_local_name");
        ios_native_call("ios_fs_rename", json_write({
            "path": old_path, "new_name": new_name
        }), "ios_fs_op_done");
        return;
    }
    let res = active_svc.local_rename(old_path, new_path);
    if errors.is_ok_result(res) {
        toast("Renamed to " + new_name, "success");
    } else {
        toast(res["error"].message, "danger");
    }
    state.drop("rename_local_target");
    state.drop("rename_local_name");
    refresh_local();
}

public fn on_local_rename_cancel(_ev) {
    state.drop("rename_local_target");
    state.drop("rename_local_name");
}

public fn on_local_send_to_remote(ev) {
    let conn = active_conn();
    let path = arg_of(ev);
    if conn == null {
        toast("Connect to a server first (Connections tab)");
        return;
    }
    if path == "" or not is_file(path) {
        return;
    }
    let dest_dir = string(state.get_or("remote_path", cfg.REMOTE_ROOT));
    let res = active_svc.upload_remote(conn, path, dest_dir);
    if errors.is_ok_result(res) {
        toast("Sent to " + dest_dir + " on " + string(conn["label"]), "success");
        br.haptic("light");
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_local_edit(ev) {
    let path = arg_of(ev);
    if path == "" or active_svc == null {
        return;
    }
    active_svc.record_recent(path);
    state.set("recents", active_svc.recent_files());
    clear_viewer_state();
    state.set("viewer_props", active_svc.file_properties(path));
    state.set("viewer_path", path);
    state.set("viewer_kind", "text");
    state.set("viewer_mode", "edit");
    let res = active_svc.read_text(path);
    if errors.is_ok_result(res) {
        state.set("editor_path", path);
        state.set("editor_text", res["value"]);
        state.drop("editor_dirty");
        state.drop("editor_error");
    } else {
        state.set("editor_path", path);
        state.drop("editor_text");
        state.drop("editor_dirty");
        state.set("editor_error", res["error"].message);
    }
}

public fn on_editor_change(ev) {
    state.set("editor_text", value_of(ev));
    state.set("editor_dirty", true);
}

public fn on_editor_save(_ev) {
    let path = string(state.get_or("editor_path", ""));
    let content = string(state.get_or("editor_text", ""));
    if path == "" or active_svc == null {
        return;
    }
    if not active_svc.has_native_fs() and state.get_or("ios_fs_active", false) == true {
        state.drop("editor_dirty");
        ios_native_call("ios_fs_write_text", json_write({
            "path": path, "content": content
        }), "ios_fs_op_done");
        return;
    }
    let res = active_svc.write_text(path, content);
    if errors.is_ok_result(res) {
        state.drop("editor_dirty");
        toast("Saved " + entry_model.base_name(path), "success");
    } else {
        toast(res["error"].message, "danger");
    }
}

public fn on_editor_close(_ev) {
    if state.get_or("editor_dirty", false) == true {
        state.set("confirm_editor_close", true);
        return;
    }
    close_editor();
}

fn close_editor() {
    clear_viewer_state();
}

public fn on_editor_discard(_ev) {
    close_editor();
}

public fn on_editor_keep(_ev) {
    state.drop("confirm_editor_close");
}

// ---------------------------------------------------------------------
// Photos library browser (full library access, iPhone)
// ---------------------------------------------------------------------

public fn on_photos_open(_ev) {
    state.drop("toast_msg");
    state.drop("sidebar_open");
    if not (state.get_or("ios_fs_active", false) == true) {
        if active_svc != null {
            let pic_dir = active_svc.pictures_dir();
            if pic_dir != "" {
                switch_local(pic_dir);
                return;
            }
        }
        toast("Pictures folder not found on this device", "info");
        return;
    }
    state.set("photos_browser_open", true);
    state.set("photos_dest_path", string(state.get_or("local_path", "FMSP")));
    state.set("photos_selected", []);
    state.set("photos_album", "recent");
    state.set("photos_items", []);
    state.set("photos_total", 0);
    state.set("photos_next_offset", 0);
    state.set("photos_has_more", false);
    state.set("photos_loading", true);
    state.set("photos_loading_more", false);
    state.set("photos_importing", false);
    ios_native_call("photos_list_albums", "{}", "photos_albums_loaded");
    ios_native_call("photos_list_assets", json_write({
        "album": "recent", "offset": 0, "limit": 60
    }), "photos_assets_loaded");
}

public fn on_photos_pick_dest(_ev) {
    let cur = string(
        state.get_or("photos_dest_path", state.get_or("local_path", "FMSP"))
    );
    state.set("picker_mode", "pick_dest");
    state.set("move_picker_open", true);
    state.set("picker_mkdir_name", "");
    load_picker_dirs(cur);
}

public fn on_photos_close(_ev) {
    state.drop("photos_browser_open");
    state.drop("photos_dest_path");
    state.drop("photos_selected");
    state.drop("photos_items");
    state.drop("photos_albums");
    state.drop("photos_loading");
    state.drop("photos_loading_more");
    state.drop("photos_importing");
    state.drop("photos_has_more");
    state.drop("photos_next_offset");
    state.drop("photos_total");
}

public fn on_photos_albums_loaded(ev) {
    let info = parse_ios_arg(ev);
    if info == null or not info.has("ok") or info["ok"] != true {
        let err = if info != null and info.has("error") {
            string(info["error"]) } else {
            "Could not read Photos"
        };
        toast(err, "danger");
        return;
    }
    state.set("photos_albums", info["albums"]);
}

public fn on_photos_pick_album(ev) {
    let album = arg_of(ev);
    if album == "" {
        return;
    }
    state.set("photos_album", album);
    state.set("photos_selected", []);
    state.set("photos_items", []);
    state.set("photos_next_offset", 0);
    state.set("photos_has_more", false);
    state.set("photos_loading", true);
    state.set("photos_loading_more", false);
    ios_native_call("photos_list_assets", json_write({
        "album": album, "offset": 0, "limit": 60
    }), "photos_assets_loaded");
}

public fn on_photos_load_more(_ev) {
    if state.get_or("photos_loading_more", false) == true {
        return;
    }
    if not (state.get_or("photos_has_more", false) == true) {
        return;
    }
    let album = string(state.get_or("photos_album", "recent"));
    let off = int(state.get_or("photos_next_offset", 0));
    state.set("photos_loading_more", true);
    ios_native_call("photos_list_assets", json_write({
        "album": album, "offset": off, "limit": 60
    }), "photos_assets_loaded");
}

public fn on_photos_assets_loaded(ev) {
    let info = parse_ios_arg(ev);
    state.set("photos_loading", false);
    state.set("photos_loading_more", false);
    if info == null or not info.has("ok") or info["ok"] != true {
        let err = if info != null and info.has("error") {
            string(info["error"]) } else {
            "Could not load photos"
        };
        toast(err, "danger");
        return;
    }
    let cur_album = string(state.get_or("photos_album", "recent"));
    if info.has("album") and string(info["album"]) != "" and string(info["album"]) != cur_album {
        return;
    }
    let off = if info.has("offset") {
        int(info["offset"]) } else {
        0
    };
    let incoming = if info.has("items") and type_of(info["items"]) == "list" {
        info["items"] } else {
        []
    };
    if off > 0 {
        let cur = state.get_list("photos_items");
        for it in incoming {
            cur.push(it);
        }
        state.set("photos_items", cur);
    } else {
        state.set("photos_items", incoming);
    }
    if info.has("total") {
        state.set("photos_total", info["total"]);
    }
    if info.has("next_offset") {
        state.set("photos_next_offset", info["next_offset"]);
    }
    state.set("photos_has_more", info.has("has_more") and info["has_more"] == true);
}

public fn on_photos_toggle(ev) {
    let id = arg_of(ev);
    if id == "" {
        return;
    }
    let sel = state.get_list("photos_selected");
    let next = [];
    let found = false;
    for s in sel {
        if string(s) == id {
            found = true;
        } else {
            next.push(s);
        }
    }
    if not found {
        next.push(id);
    }
    state.set("photos_selected", next);
}

public fn on_photos_select_all(_ev) {
    let items = state.get_list("photos_items");
    let ids = [];
    for it in items {
        if type_of(it) == "map" and it.has("id") {
            ids.push(string(it["id"]));
        }
    }
    state.set("photos_selected", ids);
}

public fn on_photos_clear_sel(_ev) {
    state.set("photos_selected", []);
}

// Copy (or move) selected Photos items -> close Photos sheet & open File Manager Destination Folder Picker.
public fn on_photos_import(ev) {
    if state.get_or("photos_importing", false) == true {
        return;
    }
    let mode = arg_of(ev);
    let ids = state.get_list("photos_selected");
    if ids.len() == 0 {
        toast("Select photos or videos first", "info");
        return;
    }
    let dest = string(
        state.get_or("photos_dest_path", state.get_or("local_path", "FMSP"))
    );
    let clip_m = if mode == "move" {
        "move" } else {
        "copy"
    };
    state.set("photos_clip_ids", ids);
    state.set("photos_clip_mode", clip_m);
    on_photos_close(null);
    state.set("picker_mode", "photos_paste");
    state.set("move_picker_open", true);
    state.set("picker_mkdir_name", "");
    load_picker_dirs(dest);
}

public fn on_photos_import_done(ev) {
    state.set("photos_importing", false);
    let info = parse_ios_arg(ev);
    if info != null and info.has("ok") and info["ok"] == true {
        let msg = if info.has("message") and string(info["message"]) != "" {
            string(info["message"]) } else {
            "Imported from Photos"
        };
        toast(msg, "success");
        refresh_local();
        if info.has("move") and info["move"] == true and info.has("deleted") and info["deleted"] == true {
            let album = string(state.get_or("photos_album", "recent"));
            state.set("photos_loading", true);
            ios_native_call("photos_list_albums", "{}", "photos_albums_loaded");
            ios_native_call("photos_list_assets", json_write({
                "album": album, "offset": 0, "limit": 60
            }), "photos_assets_loaded");
        }
    } else {
        let err = if info != null and info.has("error") and string(info["error"]) != "" {
            string(info["error"]) } else {
            "Could not import from Photos"
        };
        toast(err, "danger");
    }
}

// ---------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------

public fn on_dismiss_toast(_ev) {
    state.drop("toast_msg");
}
