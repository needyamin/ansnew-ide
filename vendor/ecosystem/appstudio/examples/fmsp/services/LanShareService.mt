// workspace/fmsp/services/LanShareService.mt
// Wi-Fi Transfer / LAN Share + Desktop Loopback Media Preview Bridge:
// 1) Complete Documents-by-Readdle-style Web File Manager served over LAN with
//    List/Grid views, image thumbnails, inline Video/Audio/Image/PDF/Text
//    players, HTTP Range (206 Partial Content) streaming, drag-and-drop raw
//    byte uploads, downloads, mkdir, newfile, save, rename, and delete.
// 2) Localhost-only (127.0.0.1) tokenized Media Preview Server used by the
//    desktop FMSP GUI to play any-size local Videos, Audio, Images, and PDFs
//    natively inside WebView2 with full Range seeking and constant memory.
//
// Import policy (ARCH): netstack modules + studio/Errors only.

import "studio/Errors" as errors;
import "netstack/lib" as ns;

const CONN_TIMEOUT_MS: int = 10000;
const ACCEPT_WAIT_MS: int = 250;
const MAX_PORT_PROBES: int = 10;
const MAX_HEAD_BYTES: int = 16384;
const MAX_UPLOAD_BYTES: int = 67108864;
const REQUEST_DEADLINE_MS: int = 30000;
const STOP_WAIT_MS: int = 3000;
const STREAM_CHUNK_BYTES: int = 262144;
const DEFAULT_RANGE_WINDOW: int = 2097152;
const MEDIA_PORT_START: int = 18765;

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/// Keep [A-Za-z0-9._-]; every other character becomes "_". Dot runs collapse
/// so the result can never contain ".." or a path separator.
public fn sanitize_name(name: string) -> string {
    let allowed = "abcdefghijklmnopqrstuvwxyz0123456789._-";
    let src = string(name).trim();
    let out = "";
    let prev_dot = false;
    let i = 0;
    while i < len(src) {
        let ch = src.slice(i, i + 1);
        let lo = ch.lower();
        if allowed.contains(lo) {
            if ch == "." and prev_dot {
                out = out + "_";
            } else {
                out = out + ch;
            }
            prev_dot = ch == ".";
        } else {
            out = out + "_";
            prev_dot = false;
        }
        i += 1;
    }
    if len(out) == 0 {
        return "file_upload";
    }
    return out;
}

/// Parse "METHOD /path HTTP/1.1" into {method, path}.
public fn parse_request_line(line: string) -> map {
    let t = string(line).trim();
    let raw = t.split(" ");
    let parts = [];
    for p in raw {
        let s = string(p).trim();
        if len(s) > 0 {
            parts.push(s);
        }
    }
    if len(parts) < 2 {
        return map("method", "", "path", "/");
    }
    return map("method", string(parts[0]), "path", string(parts[1]));
}

/// Decode ASCII percent-escapes to "_" (used for safe upload filenames).
public fn url_decode_ascii(s: string) -> string {
    let src = string(s);
    let out = "";
    let i = 0;
    while i < len(src) {
        let ch = src.slice(i, i + 1);
        if ch == "%" and i + 2 < len(src) {
            let h1 = src.slice(i + 1, i + 2);
            let h2 = src.slice(i + 2, i + 3);
            if is_hex_digit(h1) and is_hex_digit(h2) {
                out = out + "_";
                i += 3;
                continue;
            }
        }
        out = out + ch;
        i += 1;
    }
    return out;
}

fn hex_val(ch: string) -> int {
    let digits = "0123456789abcdef";
    return digits.index_of(string(ch).lower());
}

/// Decode hex-encoded UTF-8 string (used by localhost media bridge for arbitrary paths).
public fn decode_hex_utf8(hex: string) -> string {
    let s = string(hex).trim();
    if len(s) == 0 or (len(s) % 2) != 0 {
        return "";
    }
    let vals = [];
    let i = 0;
    while i < len(s) {
        let hi = hex_val(s.slice(i, i + 1));
        let lo = hex_val(s.slice(i + 1, i + 2));
        if hi < 0 or lo < 0 {
            return "";
        }
        vals.push(hi * 16 + lo);
        i += 2;
    }
    try {
        return ns.bytes_to_string(bytes(vals));
    } catch (_e) {
        return "";
    }
}

/// Decode arbitrary UTF-8 percent-escapes (and '+' -> ' ') for relative path/name query params.
fn decode_uri_param(s: string) -> string {
    let src = string(s);
    let raw_bytes = bytes(src);
    let total = len(raw_bytes);
    let out = [];
    let i = 0;
    while i < total {
        let b = int(raw_bytes[i]);
        if b == 43 {
            // '+' -> space
            out.push(32);
            i += 1;
            continue;
        }
        if b == 37 and i + 2 < total {
            let c1 = ns.bytes_to_string(bytes([int(raw_bytes[i + 1])]));
            let c2 = ns.bytes_to_string(bytes([int(raw_bytes[i + 2])]));
            let hi = hex_val(c1);
            let lo = hex_val(c2);
            if hi >= 0 and lo >= 0 {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(b);
        i += 1;
    }
    try {
        return ns.bytes_to_string(bytes(out));
    } catch (_e) {
        return src;
    }
}

fn is_hex_digit(ch: string) -> bool {
    let c = string(ch).upper();
    let digits = "0123456789ABCDEF";
    return digits.contains(c) and len(c) == 1;
}

fn last_index_of(s: string, needle: string) -> int {
    let from = s.len() - needle.len();
    while from >= 0 {
        if s.slice(from, from + needle.len()) == needle {
            return from;
        }
        from -= 1;
    }
    return -1;
}

/// Extract one ASCII query parameter without decoding.
public fn query_value(path: string, key: string) -> string {
    let q = path.index_of("?");
    if q < 0 {
        return "";
    }
    let rest = path.slice(q + 1, len(path));
    for pair in rest.split("&") {
        let eq = string(pair).index_of("=");
        if eq <= 0 {
            continue;
        }
        if string(pair).slice(0, eq) == key {
            return string(pair).slice(eq + 1, len(string(pair)));
        }
    }
    return "";
}

fn strip_query(path: string) -> string {
    let q = path.index_of("?");
    if q < 0 {
        return path;
    }
    return path.slice(0, q);
}

fn is_safe_segment(seg: string) -> bool {
    let s = string(seg).trim();
    if s == "" or s == "." or s == ".." or s == ".share_stop" or len(s) > 255 {
        return false;
    }
    if s.contains("/") or s.contains("\\") or s.contains(":") {
        return false;
    }
    let bad = "<>\"|?*";
    let i = 0;
    while i < len(s) {
        if bad.contains(s.slice(i, i + 1)) {
            return false;
        }
        i += 1;
    }
    return true;
}

/// Normalize a relative path inside share_dir. Rejects "..", backslashes, drive letters.
fn resolve_jailed(share_dir: string, raw_rel: string) -> map {
    let dec = decode_uri_param(raw_rel).replace("\\", "/").trim();
    let segs = [];
    for part in dec.split("/") {
        let s = string(part).trim();
        if s == "" {
            continue;
        }
        if not is_safe_segment(s) {
            return map("ok", false, "rel", "", "full", "");
        }
        segs.push(s);
    }
    let rel = "";
    let full = share_dir;
    for s in segs {
        if rel == "" {
            rel = string(s);
        } else {
            rel = rel + "/" + string(s);
        }
        full = full + "/" + string(s);
    }
    return map("ok", true, "rel", rel, "full", full);
}

fn unique_upload_path(target_dir: string, name: string) -> string {
    if not file_exists(target_dir + "/" + name) and not is_dir(target_dir + "/" + name) {
        return target_dir + "/" + name;
    }
    let dot = last_index_of(name, ".");
    let stem = name;
    let ext = "";
    if dot > 0 {
        stem = name.slice(0, dot);
        ext = name.slice(dot, len(name));
    }
    let i = 1;
    while i < 100 {
        let candidate = target_dir + "/" + stem + " (" + string(i) + ")" + ext;
        if not file_exists(candidate) and not is_dir(candidate) {
            return candidate;
        }
        i += 1;
    }
    return "";
}

fn make_share_token() -> string {
    try {
        let rb = random_bytes(18);
        if rb.is_ok() {
            return string(rb.unwrap().to_hex());
        }
    } catch (_e) {
    }
    return "";
}

public fn guess_mime(name: string) -> string {
    let lo = string(name).lower();
    if lo.ends_with(".png") {
        return "image/png";
    }
    if lo.ends_with(".jpg") or lo.ends_with(".jpeg") or lo.ends_with(".jfif") {
        return "image/jpeg";
    }
    if lo.ends_with(".gif") {
        return "image/gif";
    }
    if lo.ends_with(".webp") {
        return "image/webp";
    }
    if lo.ends_with(".svg") {
        return "image/svg+xml";
    }
    if lo.ends_with(".bmp") {
        return "image/bmp";
    }
    if lo.ends_with(".ico") {
        return "image/x-icon";
    }
    if lo.ends_with(".avif") {
        return "image/avif";
    }
    if lo.ends_with(".heic") or lo.ends_with(".heif") {
        return "image/heic";
    }
    if lo.ends_with(".tif") or lo.ends_with(".tiff") {
        return "image/tiff";
    }
    if lo.ends_with(".mp4") or lo.ends_with(".m4v") {
        return "video/mp4";
    }
    if lo.ends_with(".webm") {
        return "video/webm";
    }
    if lo.ends_with(".ogv") {
        return "video/ogg";
    }
    if lo.ends_with(".mov") {
        return "video/quicktime";
    }
    if lo.ends_with(".mkv") {
        return "video/x-matroska";
    }
    if lo.ends_with(".avi") {
        return "video/x-msvideo";
    }
    if lo.ends_with(".wmv") {
        return "video/x-ms-wmv";
    }
    if lo.ends_with(".flv") {
        return "video/x-flv";
    }
    if lo.ends_with(".3gp") {
        return "video/3gpp";
    }
    if lo.ends_with(".mp3") {
        return "audio/mpeg";
    }
    if lo.ends_with(".wav") {
        return "audio/wav";
    }
    if lo.ends_with(".ogg") or lo.ends_with(".oga") {
        return "audio/ogg";
    }
    if lo.ends_with(".flac") {
        return "audio/flac";
    }
    if lo.ends_with(".m4a") {
        return "audio/mp4";
    }
    if lo.ends_with(".aac") {
        return "audio/aac";
    }
    if lo.ends_with(".opus") {
        return "audio/opus";
    }
    if lo.ends_with(".wma") {
        return "audio/x-ms-wma";
    }
    if lo.ends_with(".pdf") {
        return "application/pdf";
    }
    if lo.ends_with(".json") {
        return "application/json; charset=utf-8";
    }
    if lo.ends_with(".html") or lo.ends_with(".htm") or lo.ends_with(".txt") or lo.ends_with(".md") or lo.ends_with(".csv") or lo.ends_with(".tsv") or lo.ends_with(".mt") or lo.ends_with(".js") or lo.ends_with(".css") or lo.ends_with(".py") or lo.ends_with(".rs") or lo.ends_with(".log") or lo.ends_with(".xml") or lo.ends_with(".yaml") or lo.ends_with(".yml") or lo.ends_with(".toml") or lo.ends_with(".ini") {
        return "text/plain; charset=utf-8";
    }
    if lo.ends_with(".zip") {
        return "application/zip";
    }
    return "application/octet-stream";
}

/// Parse HTTP "Range: bytes=start-end" header into {has, start, end}.
public fn parse_byte_range(range_hdr: string, total_size: int) -> map {
    let s = string(range_hdr).trim().lower();
    if not s.starts_with("bytes=") or total_size <= 0 {
        return map("has", false, "start", 0, "end", total_size - 1);
    }
    let spec = s.slice(6, len(s));
    let comma = spec.index_of(",");
    if comma >= 0 {
        spec = spec.slice(0, comma);
    }
    let dash = spec.index_of("-");
    if dash < 0 {
        return map("has", false, "start", 0, "end", total_size - 1);
    }
    let a = spec.slice(0, dash).trim();
    let b = spec.slice(dash + 1, len(spec)).trim();
    let start = 0;
    let end = total_size - 1;
    if a == "" {
        let suffix = parse_int_safe(b);
        if suffix <= 0 {
            return map("has", false, "start", 0, "end", total_size - 1);
        }
        start = total_size - suffix;
        if start < 0 {
            start = 0;
        }
    } else {
        start = parse_int_safe(a);
        if b != "" {
            end = parse_int_safe(b);
        } else {
            let cap_end = start + DEFAULT_RANGE_WINDOW - 1;
            if cap_end < end {
                end = cap_end;
            }
        }
    }
    if start < 0 {
        start = 0;
    }
    if end >= total_size {
        end = total_size - 1;
    }
    if start > end {
        return map("has", false, "start", 0, "end", total_size - 1);
    }
    return map("has", true, "start", start, "end", end);
}

fn remove_tree_safe(p: string) -> bool {
    if is_dir(p) {
        let ld = list_dir(p);
        if ld.is_ok() {
            for ch in ld.unwrap() {
                if not remove_tree_safe(p + "/" + string(ch)) {
                    return false;
                }
            }
        }
        return dir_remove(p).is_ok();
    }
    return file_delete(p).is_ok();
}

/// Complete Documents-by-Readdle-style Web File Manager served at "/".
public fn page_html(port: int, token: string = "") -> string {
    let safe_token = string(token).replace("'", "%27").replace("\"", "%22");
    let css = r"
:root{--bg:#F2F2F7;--surface:#FFFFFF;--low:#F8F8FA;--mid:#EEEEF2;--border:#E5E5EA;--text:#1C1C1E;--muted:#6E6E73;--subtle:#8E8E93;--blue:#007AFF;--blue-h:#0066D6;--blue-t:rgba(0,122,255,.11);--red:#FF3B30;--green:#28A745;--folder:#2F80ED;--folder-t:#EBF3FF;--pdf:#EF4444;--pdf-t:#FEE2E2;--sheet:#10B981;--sheet-t:#D1FAE5;--arch:#8B5CF6;--arch-t:#EDE9FE;--media:#F59E0B;--media-t:#FEF3C7;}
*{box-sizing:border-box;}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 -apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',Roboto,sans-serif;-webkit-font-smoothing:antialiased;}
button{font:inherit;border:0;background:none;color:inherit;cursor:pointer;}
.wrap{max-width:1380px;margin:0 auto;padding:16px 20px;display:grid;grid-template-columns:264px minmax(0,1fr);gap:16px;min-height:100vh;align-items:start;}
.side{background:var(--low);border:1px solid var(--border);border-radius:16px;padding:12px 10px;display:flex;flex-direction:column;gap:12px;position:sticky;top:16px;min-height:calc(100vh - 32px);}
.brand{display:flex;align-items:center;gap:10px;padding:4px 6px;}
.brand-ic{width:34px;height:34px;border-radius:10px;background:linear-gradient(145deg,#2F80ED,#007AFF);color:#fff;display:flex;align-items:center;justify-content:center;font-size:18px;box-shadow:0 2px 8px rgba(0,122,255,.28);}
.brand-t{font-size:17px;font-weight:700;letter-spacing:-.3px;}
.brand-s{font-size:11px;color:var(--subtle);}
.sh{padding:6px 10px 2px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--subtle);}
.nav-item{display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:9px;width:100%;text-align:left;font-size:13.5px;color:var(--text);}
.nav-item:hover{background:var(--mid);}
.nav-item.active{background:var(--blue-t);color:var(--blue);font-weight:600;}
.nav-cnt{margin-left:auto;font-size:11.5px;color:var(--subtle);font-variant-numeric:tabular-nums;}
.dropzone{margin-top:auto;border:1.5px dashed #B8D4FF;background:#F4F9FF;border-radius:12px;padding:14px 10px;text-align:center;color:var(--muted);font-size:12.5px;transition:all .15s;}
.dropzone.over{border-color:var(--blue);background:var(--blue-t);color:var(--blue);}
.main{background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:18px 20px;box-shadow:0 1px 4px rgba(0,0,0,.04);display:flex;flex-direction:column;gap:12px;min-height:calc(100vh - 32px);min-width:0;}
.top{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;}
.top-l,.top-r{display:flex;align-items:center;gap:8px;min-width:0;}
.title{font-size:21px;font-weight:700;letter-spacing:-.35px;}
.icbtn{width:32px;height:32px;border-radius:8px;background:var(--mid);display:inline-flex;align-items:center;justify-content:center;font-size:15px;}
.icbtn:hover{background:#E2E2E8;}
.search{display:flex;align-items:center;gap:6px;background:var(--mid);border-radius:10px;padding:5px 11px;min-width:180px;}
.search input{border:0;background:transparent;outline:none;font:13.5px inherit;color:var(--text);width:100%;}
.crumbs{display:flex;align-items:center;gap:2px;background:var(--low);border-radius:8px;padding:4px 8px;overflow-x:auto;font-size:12.5px;}
.crumb{padding:3px 7px;border-radius:6px;color:var(--muted);font-weight:500;white-space:nowrap;}
.crumb:hover{background:var(--surface);color:var(--blue);}
.csep{color:#C7C7CC;padding:0 2px;}
.bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:10px;border-bottom:1px solid var(--border);}
.grp{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
.btn{padding:6px 12px;border-radius:8px;font-size:12.5px;font-weight:600;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;}
.btn-p{background:var(--blue);color:#fff;}
.btn-p:hover{background:var(--blue-h);}
.btn-s{background:var(--low);border:1px solid var(--border);color:var(--text);}
.btn-s:hover{border-color:var(--blue);color:var(--blue);}
.btn-s.on{background:var(--blue-t);color:var(--blue);border-color:transparent;}
.seg{display:inline-flex;background:var(--mid);padding:3px;border-radius:9px;gap:2px;}
.seg button{padding:4px 10px;border-radius:7px;font-size:12px;font-weight:600;color:var(--muted);}
.seg button.on{background:var(--surface);color:var(--text);box-shadow:0 1px 3px rgba(0,0,0,.1);}
.thead{display:grid;grid-template-columns:minmax(0,1fr) 110px 90px 140px 148px;gap:8px;padding:4px 10px 8px;border-bottom:1px solid var(--border);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--subtle);}
.rows{display:flex;flex-direction:column;}
.row{display:grid;grid-template-columns:minmax(0,1fr) 110px 90px 140px 148px;gap:8px;align-items:center;padding:8px 10px;border-bottom:1px solid #F2F2F7;border-radius:10px;}
.row:hover{background:#F5F8FF;}
.cell-n{display:flex;align-items:center;gap:10px;min-width:0;cursor:pointer;}
.fname{font-weight:600;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.fsub-m{display:none;font-size:11.5px;color:var(--muted);}
.col{font-size:12.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;}
.col-r{text-align:right;}
.acts{display:flex;align-items:center;justify-content:flex-end;gap:4px;}
.act{width:28px;height:28px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;font-size:14px;color:var(--muted);}
.act:hover{background:var(--mid);color:var(--text);}
.ico{width:34px;height:34px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;font-size:17px;flex:none;background:var(--mid);color:var(--blue);overflow:hidden;}
.ico img{width:100%;height:100%;object-fit:cover;}
.ico.folder{background:var(--folder-t);color:var(--folder);}
.ico.pdf{background:var(--pdf-t);color:var(--pdf);}
.ico.sheet{background:var(--sheet-t);color:var(--sheet);}
.ico.arch{background:var(--arch-t);color:var(--arch);}
.ico.media{background:var(--media-t);color:var(--media);}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(154px,1fr));gap:12px;}
.tile{background:var(--low);border:1px solid transparent;border-radius:14px;padding:12px 10px 8px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;transition:all .12s;}
.tile:hover{background:var(--surface);border-color:#D1D1D6;box-shadow:0 4px 14px rgba(0,0,0,.06);}
.tile-hit{display:flex;flex-direction:column;align-items:center;gap:6px;width:100%;cursor:pointer;}
.tile .ico{width:64px;height:64px;border-radius:14px;font-size:28px;}
.tile .thumb{width:100%;height:88px;border-radius:10px;object-fit:cover;background:var(--surface);border:1px solid var(--border);}
.tile .fname{width:100%;font-size:13px;}
.tile .tsub{font-size:11.5px;color:var(--subtle);}
.tile-acts{display:flex;gap:4px;border-top:1px solid var(--border);padding-top:6px;width:100%;justify-content:center;}
.viewer{background:var(--low);border:1px solid var(--border);border-radius:14px;padding:14px 16px;display:flex;flex-direction:column;gap:10px;}
.viewer-h{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}
.viewer textarea{width:100%;min-height:240px;border:1px solid #D1D1D6;border-radius:10px;padding:12px;font:13px/1.5 ui-monospace,'SF Mono',Consolas,monospace;background:var(--surface);color:var(--text);resize:vertical;}
.viewer img{max-width:100%;max-height:480px;object-fit:contain;border-radius:10px;background:var(--surface);border:1px solid var(--border);}
.viewer video{width:100%;max-height:500px;border-radius:12px;background:#000;}
.viewer audio{width:100%;}
.audio-card{display:flex;align-items:center;gap:14px;padding:14px;background:var(--surface);border:1px solid var(--border);border-radius:12px;}
.viewer iframe{width:100%;height:480px;border:1px solid var(--border);border-radius:10px;background:var(--surface);}
.empty{padding:48px 16px;text-align:center;color:var(--muted);}
.empty b{display:block;font-size:16px;color:var(--text);margin:8px 0 4px;}
.status{margin-top:auto;padding-top:10px;border-top:1px solid var(--border);display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--subtle);flex-wrap:wrap;}
.toast{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);background:#1C1C1E;color:#fff;padding:10px 18px;border-radius:12px;font-size:13px;font-weight:500;box-shadow:0 10px 26px rgba(0,0,0,.22);display:none;z-index:50;}
.toast.show{display:block;}
@media(max-width:860px){body{overflow-x:hidden;}.wrap{grid-template-columns:1fr;padding:calc(10px + env(safe-area-inset-top)) 10px calc(20px + env(safe-area-inset-bottom));}.side{position:static;min-height:auto;}.nav-group{display:flex;gap:6px;overflow-x:auto;-webkit-overflow-scrolling:touch;}.sh{display:none;}.nav-item{width:auto;flex:none;background:var(--surface);border:1px solid var(--border);border-radius:999px;padding:6px 12px;}.nav-item.active{border-color:transparent;}.dropzone{display:none;}.search{min-width:0;flex:1;}.search input{font-size:16px;}.top{flex-direction:column;align-items:stretch;}.top-r{width:100%;}.thead{display:none;}.row{grid-template-columns:minmax(0,1fr) auto;}.col{display:none;}.fsub-m{display:block;}.grid{grid-template-columns:repeat(2,minmax(0,1fr));}}";

    let js = r#"const TOK='"# + safe_token + r#"';
let curDir='',entries=[],filter='all',viewMode='list',sortKey='name',sortAsc=true,query='';
const $=id=>document.getElementById(id);
function toast(m){const t=$('toast');t.textContent=m;t.classList.add('show');clearTimeout(t._tm);t._tm=setTimeout(()=>t.classList.remove('show'),2600);}
function esc(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function fmtSize(n){if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1).replace(/\.0$/,'')+' KB';if(n<1073741824)return (n/1048576).toFixed(1).replace(/\.0$/,'')+' MB';return (n/1073741824).toFixed(1).replace(/\.0$/,'')+' GB';}
function fmtDate(s){if(!s)return '—';const d=new Date(s*1000);return d.toISOString().slice(0,16).replace('T',' ');}
function mediaUrl(p,inline){return '/api/download?path='+encodeURIComponent(p)+(inline?'&inline=1':'')+'&token='+encodeURIComponent(TOK);}
function kindOf(e){
  if(e.is_dir)return {g:'📁',c:'folder',t:'Folder',cat:'folders'};
  const lo=e.name.toLowerCase();
  if(/\.pdf$/.test(lo))return {g:'📕',c:'pdf',t:'PDF',cat:'docs'};
  if(/\.(png|jpe?g|jfif|gif|webp|svg|bmp|ico|avif)$/.test(lo))return {g:'🖼',c:'',t:'Image',cat:'images'};
  if(/\.(mp4|m4v|webm|mov|ogv|mkv|avi|3gp)$/.test(lo))return {g:'🎬',c:'media',t:'Video',cat:'videos'};
  if(/\.(mp3|wav|ogg|oga|flac|m4a|aac|opus|wma)$/.test(lo))return {g:'🎵',c:'media',t:'Audio',cat:'audio'};
  if(/\.(zip|rar|7z|tar|gz)$/.test(lo))return {g:'🗜',c:'arch',t:'Archive',cat:'archives'};
  if(/\.(xlsx?|csv|tsv|docx?|pptx?)$/.test(lo))return {g:'📊',c:'sheet',t:'Document',cat:'docs'};
  if(/\.(txt|md|json|mt|js|ts|py|rs|html|css|xml|ya?ml|toml|log|ini)$/.test(lo))return {g:'📄',c:'sheet',t:'Text',cat:'docs'};
  return {g:'📄',c:'',t:'File',cat:'all'};
}
async function api(url,opt){
  const sep=url.includes('?')?'&':'?';
  const r=await fetch(url+sep+'token='+encodeURIComponent(TOK),opt);
  if(!r.ok)throw new Error(await r.text()||('HTTP '+r.status));
  return r;
}
async function loadDir(d){
  curDir=d||'';
  $('viewer').style.display='none';
  try{
    const r=await api('/api/list?dir='+encodeURIComponent(curDir));
    const j=await r.json();
    entries=j.entries||[];
    render();
  }catch(e){toast('Load failed: '+e.message);}
}
function filtered(){
  let list=entries.filter(e=>{
    const k=kindOf(e);
    if(filter==='folders'&&!e.is_dir)return false;
    if(filter==='images'&&k.cat!=='images')return false;
    if(filter==='videos'&&k.cat!=='videos')return false;
    if(filter==='audio'&&k.cat!=='audio')return false;
    if(filter==='docs'&&k.cat!=='docs')return false;
    if(filter==='archives'&&k.cat!=='archives')return false;
    if(query&&!e.name.toLowerCase().includes(query))return false;
    return true;
  });
  list.sort((a,b)=>{
    if(a.is_dir!==b.is_dir)return a.is_dir?-1:1;
    let c=0;
    if(sortKey==='size')c=(a.size||0)-(b.size||0);
    else if(sortKey==='mtime')c=(a.mtime||0)-(b.mtime||0);
    if(c===0)c=a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return sortAsc?c:-c;
  });
  return list;
}
function render(){
  const list=filtered();
  const title=curDir?curDir.split('/').pop():'Shared Folder';
  $('ftitle').textContent=title;
  $('cnt-all').textContent=entries.length;
  $('cnt-folders').textContent=entries.filter(e=>e.is_dir).length;
  $('cnt-images').textContent=entries.filter(e=>kindOf(e).cat==='images').length;
  $('cnt-videos').textContent=entries.filter(e=>kindOf(e).cat==='videos').length;
  $('cnt-audio').textContent=entries.filter(e=>kindOf(e).cat==='audio').length;
  let ch='<button class="crumb" onclick="loadDir(\'\')">Shared Folder</button>';
  if(curDir){let acc='';curDir.split('/').forEach(seg=>{acc=acc?acc+'/'+seg:seg;ch+='<span class="csep">›</span><button class="crumb" onclick="loadDir(\''+esc(acc)+'\')">'+esc(seg)+'</button>';});}
  $('crumbs').innerHTML=ch;
  document.querySelectorAll('.nav-item').forEach(b=>b.classList.toggle('active',b.dataset.f===filter));
  $('v-list').classList.toggle('on',viewMode==='list');
  $('v-grid').classList.toggle('on',viewMode==='grid');
  ['name','size','mtime'].forEach(k=>{const b=$('s-'+k);if(b){b.classList.toggle('on',sortKey===k);b.textContent=(k==='mtime'?'Date':k[0].toUpperCase()+k.slice(1))+(sortKey===k?(sortAsc?' ↑':' ↓'):'');}});
  const host=$('listing');
  if(!list.length){
    host.innerHTML='<div class="empty"><div style="font-size:38px">📂</div><b>'+(query?'No matches':'This folder is empty')+'</b><div>Drop files anywhere here or click + Upload to add files.</div></div>';
  }else if(viewMode==='grid'){
    host.innerHTML='<div class="grid">'+list.map(e=>{
      const k=kindOf(e);const p=esc(e.path);
      const visual=k.cat==='images'?'<img class="thumb" loading="lazy" src="'+mediaUrl(e.path,true)+'" alt="'+esc(e.name)+'" onerror="this.outerHTML=\'<span class=&quot;ico&quot;>🖼</span>\'">':'<span class="ico '+k.c+'">'+k.g+'</span>';
      return '<div class="tile"><div class="tile-hit" onclick="openItem(\''+p+'\','+e.is_dir+')">'+visual+'<div class="fname" title="'+esc(e.name)+'">'+esc(e.name)+'</div><div class="tsub">'+(e.is_dir?'Folder':fmtSize(e.size))+'</div></div><div class="tile-acts">'+(!e.is_dir?'<button class="act" title="Download" onclick="dlItem(\''+p+'\')">⬇️</button>':'')+'<button class="act" title="Rename" onclick="renItem(\''+p+'\',\''+esc(e.name)+'\')">✏️</button><button class="act" title="Delete" onclick="delItem(\''+p+'\',\''+esc(e.name)+'\')">🗑️</button></div></div>';
    }).join('')+'</div>';
  }else{
    const head='<div class="thead"><div>Name</div><div>Kind</div><div class="col-r">Size</div><div>Modified</div><div style="text-align:right">Actions</div></div>';
    const body='<div class="rows">'+list.map(e=>{
      const k=kindOf(e);const p=esc(e.path);
      const sub=(e.is_dir?'Folder':fmtSize(e.size)+' · '+k.t)+(e.mtime?' · '+fmtDate(e.mtime):'');
      const iconHtml=k.cat==='images'?'<span class="ico"><img loading="lazy" src="'+mediaUrl(e.path,true)+'" alt="" onerror="this.parentNode.textContent=\'🖼\'"></span>':'<span class="ico '+k.c+'">'+k.g+'</span>';
      return '<div class="row"><div class="cell-n" onclick="openItem(\''+p+'\','+e.is_dir+')">'+iconHtml+'<div style="min-width:0"><div class="fname" title="'+esc(e.name)+'">'+esc(e.name)+'</div><div class="fsub-m">'+esc(sub)+'</div></div></div><div class="col">'+k.t+'</div><div class="col col-r">'+(e.is_dir?'—':fmtSize(e.size))+'</div><div class="col">'+fmtDate(e.mtime)+'</div><div class="acts">'+(!e.is_dir?'<button class="act" title="Download" onclick="dlItem(\''+p+'\')">⬇️</button>':'')+'<button class="act" title="Rename" onclick="renItem(\''+p+'\',\''+esc(e.name)+'\')">✏️</button><button class="act" title="Delete" onclick="delItem(\''+p+'\',\''+esc(e.name)+'\')">🗑️</button></div></div>';
    }).join('')+'</div>';
    host.innerHTML=head+body;
  }
  $('st-left').textContent=list.length+' item(s)';
}
function goUp(){if(!curDir)return;const parts=curDir.split('/');parts.pop();loadDir(parts.join('/'));}
function setFilter(f){filter=f;render();}
function setView(v){viewMode=v;render();}
function setSort(k){if(sortKey===k)sortAsc=!sortAsc;else{sortKey=k;sortAsc=true;}render();}
function dlItem(p){window.location=mediaUrl(p,false);}
async function openItem(p,isDir){
  if(isDir){loadDir(p);return;}
  const name=p.split('/').pop();const lo=name.toLowerCase();
  const v=$('viewer');v.style.display='flex';
  const rawUrl=mediaUrl(p,true);
  if(/\.(png|jpe?g|jfif|gif|webp|svg|bmp|ico|avif)$/.test(lo)){
    v.innerHTML='<div class="viewer-h"><b>🖼 '+esc(name)+'</b><div class="grp"><button class="btn btn-s" onclick="dlItem(\''+esc(p)+'\')">⬇️ Download</button><button class="btn btn-s" onclick="closeViewer()">Close</button></div></div><img src="'+rawUrl+'" alt="'+esc(name)+'">';
  }else if(/\.(mp4|m4v|webm|mov|ogv|mkv|avi|3gp)$/.test(lo)){
    v.innerHTML='<div class="viewer-h"><b>🎬 '+esc(name)+'</b><div class="grp"><button class="btn btn-s" onclick="dlItem(\''+esc(p)+'\')">⬇️ Download</button><button class="btn btn-s" onclick="closeViewer()">Close</button></div></div><video controls autoplay playsinline webkit-playsinline preload="metadata" src="'+rawUrl+'"></video>';
  }else if(/\.(mp3|wav|ogg|oga|flac|m4a|aac|opus|wma)$/.test(lo)){
    v.innerHTML='<div class="viewer-h"><b>🎵 '+esc(name)+'</b><div class="grp"><button class="btn btn-s" onclick="dlItem(\''+esc(p)+'\')">⬇️ Download</button><button class="btn btn-s" onclick="closeViewer()">Close</button></div></div><div class="audio-card"><span class="ico media" style="width:48px;height:48px;font-size:24px">🎵</span><div style="flex:1;min-width:0"><div class="fname" style="margin-bottom:6px">'+esc(name)+'</div><audio controls autoplay preload="metadata" src="'+rawUrl+'"></audio></div></div>';
  }else if(/\.pdf$/.test(lo)){
    v.innerHTML='<div class="viewer-h"><b>📕 '+esc(name)+'</b><div class="grp"><button class="btn btn-s" onclick="dlItem(\''+esc(p)+'\')">⬇️ Download</button><button class="btn btn-s" onclick="closeViewer()">Close</button></div></div><iframe src="'+rawUrl+'"></iframe>';
  }else if(/\.(txt|md|json|csv|tsv|mt|js|ts|py|rs|html|css|xml|ya?ml|toml|log|ini)$/.test(lo)){
    v.innerHTML='<div class="viewer-h"><b>📄 '+esc(name)+'</b><div class="grp"><button class="btn btn-p" onclick="saveText(\''+esc(p)+'\')">Save</button><button class="btn btn-s" onclick="dlItem(\''+esc(p)+'\')">Download</button><button class="btn btn-s" onclick="closeViewer()">Close</button></div></div><textarea id="ed">Loading…</textarea>';
    try{const r=await fetch(rawUrl);$('ed').value=await r.text();}catch(e){$('ed').value='Error loading file';}
  }else{
    v.innerHTML='<div class="viewer-h"><b>📄 '+esc(name)+'</b><div class="grp"><button class="btn btn-p" onclick="dlItem(\''+esc(p)+'\')">⬇️ Download File</button><button class="btn btn-s" onclick="closeViewer()">Close</button></div></div><div style="color:var(--muted);font-size:13px">Click Download to save this file to your device.</div>';
  }
}
function closeViewer(){$('viewer').innerHTML='';$('viewer').style.display='none';}
async function saveText(p){
  try{await api('/api/save?path='+encodeURIComponent(p),{method:'POST',body:$('ed').value});toast('Saved');loadDir(curDir);}catch(e){toast('Save failed: '+e.message);}
}
async function mkFolder(){
  const n=prompt('New folder name:');if(!n||!n.trim())return;
  try{await api('/api/mkdir?dir='+encodeURIComponent(curDir)+'&name='+encodeURIComponent(n.trim()),{method:'POST',body:''});toast('Folder created');loadDir(curDir);}catch(e){toast(e.message);}
}
async function mkFile(){
  const n=prompt('New document name (e.g. notes.txt):');if(!n||!n.trim())return;
  try{await api('/api/newfile?dir='+encodeURIComponent(curDir)+'&name='+encodeURIComponent(n.trim()),{method:'POST',body:''});toast('Document created');loadDir(curDir);}catch(e){toast(e.message);}
}
async function renItem(p,oldName){
  const n=prompt('Rename "'+oldName+'" to:',oldName);if(!n||!n.trim()||n.trim()===oldName)return;
  try{await api('/api/rename?path='+encodeURIComponent(p)+'&name='+encodeURIComponent(n.trim()),{method:'POST',body:''});toast('Renamed');loadDir(curDir);}catch(e){toast(e.message);}
}
async function delItem(p,name){
  if(!confirm('Delete "'+name+'" permanently?'))return;
  try{await api('/api/delete?path='+encodeURIComponent(p),{method:'POST',body:''});toast('Deleted');loadDir(curDir);}catch(e){toast(e.message);}
}
async function uploadFiles(fs){
  if(!fs||!fs.length)return;
  let ok=0,fail=0;toast('Uploading '+fs.length+' file(s)…');
  for(let i=0;i<fs.length;i++){
    const f=fs[i];
    try{
      const r=await fetch('/upload/'+encodeURIComponent(f.name)+'?dir='+encodeURIComponent(curDir)+'&token='+encodeURIComponent(TOK),{method:'PUT',body:f});
      if(r.ok)ok++;else fail++;
    }catch(e){fail++;}
  }
  toast(ok+' uploaded'+(fail?', '+fail+' failed':''));
  loadDir(curDir);
}
window.addEventListener('dragover',e=>{e.preventDefault();$('dz').classList.add('over');});
window.addEventListener('dragleave',()=>{$('dz').classList.remove('over');});
window.addEventListener('drop',e=>{e.preventDefault();$('dz').classList.remove('over');if(e.dataTransfer&&e.dataTransfer.files)uploadFiles(e.dataTransfer.files);});
loadDir('');"#;

    return "<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'>"
    + "<meta name='viewport' content='width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover'>"
    + "<meta name='apple-mobile-web-app-capable' content='yes'>"
    + "<meta name='apple-mobile-web-app-status-bar-style' content='default'>"
    + "<meta name='apple-mobile-web-app-title' content='FMSP Share'>"
    + "<meta name='theme-color' content='#007AFF'>"
    + "<title>FMSP Share — Web File Manager</title>"
    + "<style>" + css + "</style></head><body>"
    + "<div class='wrap'>"
    + "<aside class='side'>"
    + "<div class='brand'><div class='brand-ic'>📁</div><div><div class='brand-t'>FMSP Share</div><div class='brand-s'>Wi-Fi File Manager · :" + string(port) + "</div></div></div>"
    + "<div class='sh'>My Files</div>"
    + "<div class='nav-group'>"
    + "<button class='nav-item active' data-f='all' onclick=\"setFilter('all')\">🗂 All Files <span class='nav-cnt' id='cnt-all'>0</span></button>"
    + "<button class='nav-item' data-f='folders' onclick=\"setFilter('folders')\">📁 Folders <span class='nav-cnt' id='cnt-folders'>0</span></button>"
    + "<button class='nav-item' data-f='images' onclick=\"setFilter('images')\">🖼 Images <span class='nav-cnt' id='cnt-images'>0</span></button>"
    + "<button class='nav-item' data-f='videos' onclick=\"setFilter('videos')\">🎬 Videos <span class='nav-cnt' id='cnt-videos'>0</span></button>"
    + "<button class='nav-item' data-f='audio' onclick=\"setFilter('audio')\">🎵 Audio <span class='nav-cnt' id='cnt-audio'>0</span></button>"
    + "<button class='nav-item' data-f='docs' onclick=\"setFilter('docs')\">📄 Documents</button>"
    + "<button class='nav-item' data-f='archives' onclick=\"setFilter('archives')\">🗜 Archives</button>"
    + "</div>"
    + "<div class='dropzone' id='dz'><b>Drop files here</b><div style='margin:4px 0 10px'>Instant Wi-Fi upload into current folder</div>"
    + "<button class='btn btn-p' onclick=\"document.getElementById('f').click()\">+ Choose Files</button></div>"
    + "</aside>"
    + "<main class='main'>"
    + "<div class='top'>"
    + "<div class='top-l'><button class='icbtn' title='Up' onclick='goUp()'>⬆</button><div class='title' id='ftitle'>Shared Folder</div></div>"
    + "<div class='top-r'><div class='search'>🔍<input type='search' placeholder='Search files…' oninput='query=this.value.toLowerCase();render()'></div>"
    + "<button class='icbtn' title='Refresh' onclick='loadDir(curDir)'>🔄</button></div>"
    + "</div>"
    + "<div class='crumbs' id='crumbs'></div>"
    + "<div class='bar'>"
    + "<div class='grp'>"
    + "<button class='btn btn-p' onclick=\"document.getElementById('f').click()\">⬆ Upload</button>"
    + "<button class='btn btn-s' onclick='mkFolder()'>+ Folder</button>"
    + "<button class='btn btn-s' onclick='mkFile()'>+ Document</button>"
    + "<input type='file' id='f' multiple style='display:none' onchange='uploadFiles(this.files);this.value=\"\"'>"
    + "</div>"
    + "<div class='grp'>"
    + "<button class='btn btn-s on' id='s-name' onclick=\"setSort('name')\">Name ↑</button>"
    + "<button class='btn btn-s' id='s-size' onclick=\"setSort('size')\">Size</button>"
    + "<button class='btn btn-s' id='s-mtime' onclick=\"setSort('mtime')\">Date</button>"
    + "<div class='seg'><button id='v-list' class='on' onclick=\"setView('list')\">☰ List</button><button id='v-grid' onclick=\"setView('grid')\">⊞ Grid</button></div>"
    + "</div></div>"
    + "<div class='viewer' id='viewer' style='display:none'></div>"
    + "<div id='listing'></div>"
    + "<div class='status'><span id='st-left'>0 items</span><span>FMSP Wi-Fi Transfer · Port " + string(port) + "</span></div>"
    + "</main></div>"
    + "<div class='toast' id='toast'></div>"
    + "<script>" + js + "</script></body></html>";
}

// ---------------------------------------------------------------------------
// LAN address + stop flag
// ---------------------------------------------------------------------------

public fn lan_ip() -> string {
    try {
        let r = exec_capture("ipconfig", [], null);
        if r.is_ok() {
            let text = string(r.unwrap()["stdout"]);
            for line in text.split("\n") {
                let t = string(line).trim();
                if not t.contains("IPv4") {
                    continue;
                }
                let ci = t.index_of(":");
                if ci < 0 {
                    continue;
                }
                let addr = t.slice(ci + 1, len(t)).trim();
                if addr.starts_with("192.168.") or addr.starts_with("10.") {
                    return addr;
                }
            }
        }
    } catch (_e) {
    }
    return "127.0.0.1";
}

public fn stop_flag_path(share_dir: string) -> string {
    return share_dir + "/.share_stop";
}

// ---------------------------------------------------------------------------
// Server lifecycles: LAN Share + Desktop Loopback Media Preview Bridge
// ---------------------------------------------------------------------------

public fn start(share_dir: string, port: int, token: string = "") -> map {
    let share_token = string(token).trim();
    if share_token == "" {
        share_token = make_share_token();
    }
    if share_token == "" {
        return errors.err_result(
            errors.make("E_LANSHARE_TOKEN", "cannot create a share token")
        );
    }
    dir_create(share_dir);
    if not is_dir(share_dir) {
        return errors.err_result(
            errors.make("E_LANSHARE_DIR", "cannot create share folder: " + share_dir)
        );
    }
    let listener = null;
    let actual_port = port;
    let attempt = 0;
    while attempt <= MAX_PORT_PROBES {
        let lr = ns.tp_listen("0.0.0.0", actual_port, {
        });
        if lr.is_ok() {
            listener = lr.unwrap();
            break;
        }
        attempt += 1;
        actual_port += 1;
    }
    if listener == null {
        return errors.err_result(
            errors.make(
                "E_LANSHARE_BIND",
                "no free port in range " + string(port) + ".." + string(port + MAX_PORT_PROBES)
            )
        );
    }
    let link = "http://" + lan_ip() + ":" + string(actual_port);
    spawn (fn() {
        worker_loop(listener, share_dir, actual_port, share_token);
    });
    return errors.ok_result(
        map(
            "link",
            link + "/?token=" + share_token,
            "port",
            actual_port,
            "dir",
            share_dir,
            "token",
            share_token
        )
    );
}

/// Start a localhost-only (127.0.0.1) tokenized HTTP Range media preview server
/// so desktop WebView2 can stream local Videos, Audio, Images, and PDFs natively.
public fn start_local_media(token: string = "") -> map {
    let mtok = string(token).trim();
    if mtok == "" {
        mtok = make_share_token();
    }
    if mtok == "" {
        return errors.err_result(errors.make("E_MEDIA_TOKEN", "cannot create media token"));
    }
    let listener = null;
    let actual_port = MEDIA_PORT_START;
    let attempt = 0;
    while attempt <= MAX_PORT_PROBES {
        let lr = ns.tp_listen("127.0.0.1", actual_port, {
        });
        if lr.is_ok() {
            listener = lr.unwrap();
            break;
        }
        attempt += 1;
        actual_port += 1;
    }
    if listener == null {
        return errors.err_result(
            errors.make("E_MEDIA_BIND", "no free loopback port for media preview")
        );
    }
    spawn (fn() {
        media_worker_loop(listener, mtok);
    });
    return errors.ok_result(
        map(
            "base",
            "http://127.0.0.1:" + string(actual_port),
            "port",
            actual_port,
            "token",
            mtok
        )
    );
}

fn media_worker_loop(listener: map, token: string) {
    let running = true;
    while running {
        let ar = ns.tp_accept_timeout(listener, ACCEPT_WAIT_MS, {
        });
        if ar.is_ok() {
            let conn = ar.unwrap();
            spawn (fn() {
                try {
                    route_media_request(conn, token);
                } catch (_e) {
                }
                ns.tp_close(conn);
            });
        } else {
            let emsg = string(ar.unwrap_err());
            if emsg.contains("closed") {
                running = false;
            }
        }
    }
    ns.tp_close(listener);
}

fn send_cors_preflight(conn: map) {
    let head = "HTTP/1.1 204 No Content\r\n"
    + "Access-Control-Allow-Origin: *\r\n"
    + "Access-Control-Allow-Methods: GET, POST, PUT, HEAD, OPTIONS\r\n"
    + "Access-Control-Allow-Headers: Range, Content-Type\r\n"
    + "Access-Control-Allow-Private-Network: true\r\n"
    + "Cross-Origin-Resource-Policy: cross-origin\r\n"
    + "Content-Length: 0\r\n"
    + "Connection: close\r\n\r\n";
    ns.tp_write(conn, head, {
    });
}

fn route_media_request(conn: map, token: string) {
    ns.tp_set_timeout(conn, CONN_TIMEOUT_MS);
    let deadline = now_ms() + REQUEST_DEADLINE_MS;
    let head = read_head_raw(conn, deadline);
    if len(head) == 0 {
        return;
    }
    let req_line = head;
    let rest_head = "";
    let le = head.index_of("\r\n");
    if le >= 0 {
        req_line = head.slice(0, le);
        rest_head = head.slice(le + 2, len(head));
    }
    let rl = parse_request_line(req_line);
    let method = string(rl["method"]);
    let path = string(rl["path"]);
    if method == "OPTIONS" {
        send_cors_preflight(conn);
        return;
    }
    let range_hdr = "";
    if len(rest_head) > 0 {
        for hline in rest_head.split("\r\n") {
            let cpos = string(hline).index_of(":");
            if cpos <= 0 {
                continue;
            }
            let key = string(hline).slice(0, cpos).trim().lower();
            let val = string(hline).slice(cpos + 1, len(hline)).trim();
            if key == "range" {
                range_hdr = val;
            }
        }
    }
    let supplied = query_value(path, "token");
    if supplied == "" {
        supplied = query_value(path, "t");
    }
    if token == "" or not ns.secure_equals(supplied, token) {
        send_response(conn, 401, "Unauthorized");
        return;
    }
    if (method != "GET" and method != "HEAD") or strip_query(path) != "/media" {
        send_response(conn, 404, "Not Found");
        return;
    }
    let raw_hex = query_value(path, "hex");
    if raw_hex == "" {
        raw_hex = query_value(path, "p");
    }
    let full = decode_hex_utf8(raw_hex);
    if full == "" or not is_file(full) {
        send_response(conn, 404, "File Not Found");
        return;
    }
    let slash = last_index_of(full.replace("\\", "/"), "/");
    let fname = if slash >= 0 {
        full.slice(slash + 1, len(full)) } else {
        full
    };
    stream_file_response(conn, full, fname, range_hdr, true, method == "HEAD");
}

public fn stop(share_dir: string) -> map {
    let wr = write_file(stop_flag_path(share_dir), "stop");
    if wr.is_err() {
        return errors.err_result(
            errors.make(
                "E_LANSHARE_STOP",
                "cannot write stop flag",
                string(wr.unwrap_err())
            )
        );
    }
    let waited = 0;
    while waited < STOP_WAIT_MS and file_exists(stop_flag_path(share_dir)) {
        sleep_ms(50);
        waited += 50;
    }
    if file_exists(stop_flag_path(share_dir)) {
        return errors.err_result(
            errors.make("E_LANSHARE_STOP", "share worker did not stop in time")
        );
    }
    return errors.ok_result(true);
}

fn worker_loop(listener: map, share_dir: string, port: int, token: string) {
    let flag = stop_flag_path(share_dir);
    let running = true;
    while running {
        let ar = ns.tp_accept_timeout(listener, ACCEPT_WAIT_MS, {
        });
        if ar.is_ok() {
            let conn = ar.unwrap();
            spawn (fn() {
                serve_conn(conn, share_dir, port, token);
            });
        } else {
            let emsg = string(ar.unwrap_err());
            if emsg.contains("closed") or file_exists(flag) {
                running = false;
            }
        }
    }
    ns.tp_close(listener);
    try {
        file_delete(flag);
    } catch (_e) {
    }
}

// ---------------------------------------------------------------------------
// Connection & API routing
// ---------------------------------------------------------------------------

fn serve_conn(conn: map, share_dir: string, port: int, token: string) {
    try {
        route_request(conn, share_dir, port, token);
    } catch (_e) {
    }
    ns.tp_close(conn);
}

fn route_request(conn: map, share_dir: string, port: int, token: string) {
    ns.tp_set_timeout(conn, CONN_TIMEOUT_MS);
    let deadline = now_ms() + REQUEST_DEADLINE_MS;
    let head = read_head_raw(conn, deadline);
    if len(head) == 0 {
        return;
    }
    let req_line = head;
    let rest_head = "";
    let le = head.index_of("\r\n");
    if le >= 0 {
        req_line = head.slice(0, le);
        rest_head = head.slice(le + 2, len(head));
    }
    let rl = parse_request_line(req_line);
    let method = string(rl["method"]);
    let path = string(rl["path"]);
    let content_length = 0;
    let range_hdr = "";
    let is_chunked = false;
    let wants_continue = false;
    if len(rest_head) > 0 {
        for hline in rest_head.split("\r\n") {
            let cpos = string(hline).index_of(":");
            if cpos <= 0 {
                continue;
            }
            let key = string(hline).slice(0, cpos).trim().lower();
            let val = string(hline).slice(cpos + 1, len(hline)).trim();
            if key == "content-length" {
                content_length = parse_int_safe(val);
            } elif key == "range" {
                range_hdr = val;
            } elif key == "transfer-encoding" and val.lower().contains("chunked") {
                is_chunked = true;
            } elif key == "expect" and val.lower().contains("100-continue") {
                wants_continue = true;
            }
        }
    }
    let supplied_token = query_value(path, "token");
    if method == "OPTIONS" {
        send_cors_preflight(conn);
        return;
    }
    if token == "" or not ns.secure_equals(supplied_token, token) {
        send_response(conn, 401, "<html><body><h1>401 Unauthorized</h1></body></html>");
        return;
    }
    if wants_continue {
        ns.tp_write(conn, "HTTP/1.1 100 Continue\r\n\r\n", {
        });
    }
    let route = strip_query(path);
    if (method == "PUT" or method == "POST") and route.starts_with("/upload") {
        if not is_chunked and content_length > MAX_UPLOAD_BYTES {
            send_response(conn, 413, "<html><body><h1>413 Upload too large</h1></body></html>");
            return;
        }
        handle_upload(conn, path, content_length, is_chunked, share_dir);
    } elif method == "GET" and route == "/api/list" {
        handle_api_list(conn, path, share_dir);
    } elif (method == "GET" or method == "HEAD") and route == "/api/download" {
        handle_api_download(conn, path, share_dir, range_hdr, method == "HEAD");
    } elif method == "POST" and route == "/api/mkdir" {
        handle_api_mkdir(conn, path, share_dir);
    } elif method == "POST" and route == "/api/newfile" {
        handle_api_newfile(conn, path, share_dir);
    } elif method == "POST" and route == "/api/save" {
        handle_api_save(conn, path, content_length, is_chunked, share_dir);
    } elif method == "POST" and route == "/api/rename" {
        handle_api_rename(conn, path, share_dir);
    } elif method == "POST" and route == "/api/delete" {
        handle_api_delete(conn, path, share_dir);
    } elif method == "GET" or method == "HEAD" {
        let body = page_html(port, token);
        if method == "HEAD" {
            send_head(conn, 200);
        } else {
            send_response(conn, 200, body);
        }
    } else {
        send_response(conn, 404, "<html><body><h1>404 Not Found</h1></body></html>");
    }
}

fn read_head_raw(conn: map, deadline: int) -> string {
    let head = "";
    let i = 0;
    while i < MAX_HEAD_BYTES and now_ms() < deadline {
        let r = ns.tp_read_exact(conn, 1, {
        });
        if r.is_err() {
            break;
        }
        head = head + ns.bytes_to_string(r.unwrap()["data"]);
        if head.ends_with("\r\n\r\n") {
            break;
        }
        i += 1;
    }
    return head;
}

fn parse_int_safe(text: string) -> int {
    let out = 0;
    try {
        out = int(string(text).trim());
    } catch (_e) {
        return 0;
    }
    return out;
}

/// Binary-safe chunked HTTP file streamer with full 206 Partial Content Range support.
fn stream_file_response(
    conn: map,
    full: string,
    fname: string,
    range_hdr: string,
    inline_v: bool,
    head_only: bool
) {
    let sr = file_size(full);
    if sr.is_err() {
        send_response(conn, 404, "Not found");
        return;
    }
    let total = int(sr.unwrap());
    let mime = guess_mime(fname);
    let disp = if inline_v {
        "inline" } else {
        "attachment; filename=\"" + sanitize_name(fname) + "\""
    };
    let rng = parse_byte_range(range_hdr, total);
    let use_partial = rng["has"] == true and total > 0;
    let start = if use_partial {
        int(rng["start"]) } else {
        0
    };
    let end = if use_partial {
        int(rng["end"]) } else {
        total - 1
    };
    let send_len = if total <= 0 {
        0 } else {
        end - start + 1
    };
    let status_line = if use_partial {
        "HTTP/1.1 206 Partial Content\r\n" } else {
        "HTTP/1.1 200 OK\r\n"
    };
    let cache_hdr = if inline_v {
        "Cache-Control: private, max-age=3600\r\n" } else {
        "Cache-Control: no-store\r\n"
    };
    let head = status_line
    + "Content-Type: " + mime + "\r\n"
    + "Content-Disposition: " + disp + "\r\n"
    + "Accept-Ranges: bytes\r\n"
    + "Access-Control-Allow-Origin: *\r\n"
    + "Access-Control-Allow-Headers: Range\r\n"
    + "Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n"
    + "Access-Control-Allow-Private-Network: true\r\n"
    + "Cross-Origin-Resource-Policy: cross-origin\r\n"
    + "X-Content-Type-Options: nosniff\r\n"
    + cache_hdr;
    if use_partial {
        head = head + "Content-Range: bytes " + string(start) + "-" + string(end) + "/" + string(total) + "\r\n";
    }
    head = head + "Content-Length: " + string(send_len) + "\r\nConnection: close\r\n\r\n";
    ns.tp_write(conn, head, {
    });
    if head_only or send_len <= 0 {
        return;
    }
    let fo = file_open(full, "rb");
    if fo.is_err() {
        return;
    }
    let fd = int(fo.unwrap());
    try {
        if start > 0 {
            let _ = file_seek(fd, start, 0);
        }
        let left = send_len;
        while left > 0 {
            let want = if left > STREAM_CHUNK_BYTES {
                STREAM_CHUNK_BYTES } else {
                left
            };
            let rd = file_read(fd, want);
            if rd.is_err() {
                break;
            }
            let chunk = rd.unwrap();
            let got = len(chunk);
            if got <= 0 {
                break;
            }
            let wr = ns.tp_write_bytes(conn, chunk, {
            });
            if wr.is_err() {
                break;
            }
            left -= got;
        }
    } catch (_e) {
    }
    let _ = file_close(fd);
}

fn handle_api_list(conn: map, path: string, share_dir: string) {
    let r = resolve_jailed(share_dir, query_value(path, "dir"));
    if r["ok"] != true or not is_dir(string(r["full"])) {
        send_json(conn, 400, json_write({
            "ok": false, "error": "invalid folder"
        }));
        return;
    }
    let dir_full = string(r["full"]);
    let dir_rel = string(r["rel"]);
    let ld = list_dir(dir_full);
    if ld.is_err() {
        send_json(conn, 500, json_write({
            "ok": false, "error": "cannot read folder"
        }));
        return;
    }
    let out = [];
    for raw_name in ld.unwrap() {
        let name = string(raw_name);
        if name == ".share_stop" {
            continue;
        }
        let full = dir_full + "/" + name;
        let rel = if dir_rel == "" {
            name } else {
            dir_rel + "/" + name
        };
        let is_d = is_dir(full);
        let sz = 0;
        let mt = 0;
        if not is_d {
            try {
                let sr = file_size(full);
                if sr.is_ok() {
                    sz = int(sr.unwrap());
                }
            } catch (_e) {
            }
        }
        try {
            let mr = file_mtime(full);
            if mr.is_ok() {
                mt = int(mr.unwrap());
            }
        } catch (_e) {
        }
        out.push({
            "name": name, "is_dir": is_d, "size": sz, "mtime": mt, "path": rel
        });
    }
    send_json(conn, 200, json_write({
        "ok": true, "dir": dir_rel, "entries": out
    }));
}

fn handle_api_download(
    conn: map,
    path: string,
    share_dir: string,
    range_hdr: string,
    head_only: bool
) {
    let r = resolve_jailed(share_dir, query_value(path, "path"));
    if r["ok"] != true or string(r["rel"]) == "" or not is_file(string(r["full"])) {
        send_response(conn, 404, "Not found");
        return;
    }
    let full = string(r["full"]);
    let rel = string(r["rel"]);
    let slash = last_index_of(rel, "/");
    let fname = if slash >= 0 {
        rel.slice(slash + 1, len(rel)) } else {
        rel
    };
    let inline_v = query_value(path, "inline") == "1";
    stream_file_response(conn, full, fname, range_hdr, inline_v, head_only);
}

fn handle_api_mkdir(conn: map, path: string, share_dir: string) {
    let r = resolve_jailed(share_dir, query_value(path, "dir"));
    let name = decode_uri_param(query_value(path, "name")).trim();
    if r["ok"] != true or not is_safe_segment(name) {
        send_json(conn, 400, json_write({
            "ok": false, "error": "invalid folder name"
        }));
        return;
    }
    let target = string(r["full"]) + "/" + name;
    let cr = dir_create(target);
    if cr.is_err() {
        send_json(conn, 500, json_write({
            "ok": false, "error": "could not create folder"
        }));
        return;
    }
    send_json(conn, 200, json_write({
        "ok": true
    }));
}

fn handle_api_newfile(conn: map, path: string, share_dir: string) {
    let r = resolve_jailed(share_dir, query_value(path, "dir"));
    let name = decode_uri_param(query_value(path, "name")).trim();
    if r["ok"] != true or not is_safe_segment(name) {
        send_json(conn, 400, json_write({
            "ok": false, "error": "invalid file name"
        }));
        return;
    }
    let target = string(r["full"]) + "/" + name;
    if file_exists(target) or is_dir(target) {
        send_json(conn, 409, json_write({
            "ok": false, "error": "item already exists"
        }));
        return;
    }
    let wr = write_file(target, "");
    if wr.is_err() {
        send_json(conn, 500, json_write({
            "ok": false, "error": "could not create file"
        }));
        return;
    }
    send_json(conn, 200, json_write({
        "ok": true
    }));
}

fn parse_hex_int(s: string) -> int {
    let t = string(s).trim();
    let semi = t.index_of(";");
    if semi >= 0 {
        t = t.slice(0, semi).trim();
    }
    if len(t) == 0 {
        return -1;
    }
    let acc = 0;
    let i = 0;
    while i < len(t) {
        let d = hex_val(t.slice(i, i + 1));
        if d < 0 {
            return -1;
        }
        acc = acc * 16 + d;
        i += 1;
    }
    return acc;
}

fn read_chunked_body(conn: map, max_bytes: int) -> map {
    let out = [];
    let total = 0;
    while true {
        let line = "";
        let n = 0;
        while n < 128 {
            let rb = ns.tp_read_exact(conn, 1, {
            });
            if rb.is_err() {
                return map("ok", false, "data", bytes([]));
            }
            line = line + ns.bytes_to_string(rb.unwrap()["data"]);
            if line.ends_with("\r\n") {
                break;
            }
            n += 1;
        }
        let clen = parse_hex_int(line);
        if clen < 0 {
            return map("ok", false, "data", bytes([]));
        }
        if clen == 0 {
            let _ = ns.tp_read_exact(conn, 2, {
            });
            return map("ok", true, "data", bytes(out));
        }
        if total + clen > max_bytes {
            return map("ok", false, "too_large", true, "data", bytes([]));
        }
        let cr = ns.tp_read_exact(conn, clen, {
        });
        if cr.is_err() {
            return map("ok", false, "data", bytes([]));
        }
        let cbytes = cr.unwrap()["data"];
        let j = 0;
        while j < len(cbytes) {
            out.push(int(cbytes[j]));
            j += 1;
        }
        total += clen;
        let _ = ns.tp_read_exact(conn, 2, {
        });
    }
    return map("ok", true, "data", bytes(out));
}

fn handle_api_save(
    conn: map,
    path: string,
    content_length: int,
    is_chunked: bool,
    share_dir: string
) {
    let r = resolve_jailed(share_dir, query_value(path, "path"));
    if r["ok"] != true or string(r["rel"]) == "" or is_dir(string(r["full"])) {
        send_json(conn, 400, json_write({
            "ok": false, "error": "invalid file path"
        }));
        return;
    }
    if is_chunked {
        let cr = read_chunked_body(conn, MAX_UPLOAD_BYTES);
        if cr["ok"] != true {
            send_json(conn, 400, json_write({
                "ok": false, "error": "incomplete chunked body"
            }));
            return;
        }
        let wb = write_bytes(string(r["full"]), cr["data"]);
        if wb.is_err() {
            send_json(conn, 500, json_write({
                "ok": false, "error": "save failed"
            }));
            return;
        }
        send_json(conn, 200, json_write({
            "ok": true
        }));
        return;
    }
    if content_length < 0 or content_length > MAX_UPLOAD_BYTES {
        send_json(conn, 413, json_write({
            "ok": false, "error": "payload too large"
        }));
        return;
    }
    if content_length == 0 {
        let _ = write_file(string(r["full"]), "");
        send_json(conn, 200, json_write({
            "ok": true
        }));
        return;
    }
    let res = ns.tp_read_exact(conn, content_length, {
    });
    if res.is_err() {
        send_json(conn, 400, json_write({
            "ok": false, "error": "incomplete body"
        }));
        return;
    }
    let wb = write_bytes(string(r["full"]), res.unwrap()["data"]);
    if wb.is_err() {
        send_json(conn, 500, json_write({
            "ok": false, "error": "save failed"
        }));
        return;
    }
    send_json(conn, 200, json_write({
        "ok": true
    }));
}

fn handle_api_rename(conn: map, path: string, share_dir: string) {
    let r = resolve_jailed(share_dir, query_value(path, "path"));
    let new_name = decode_uri_param(query_value(path, "name")).trim();
    if r["ok"] != true or string(r["rel"]) == "" or not is_safe_segment(new_name) {
        send_json(conn, 400, json_write({
            "ok": false, "error": "invalid rename parameters"
        }));
        return;
    }
    let old_full = string(r["full"]);
    let slash = last_index_of(old_full, "/");
    let parent = if slash >= 0 {
        old_full.slice(0, slash) } else {
        share_dir
    };
    let new_full = parent + "/" + new_name;
    if file_exists(new_full) or is_dir(new_full) {
        send_json(conn, 409, json_write({
            "ok": false, "error": "target name already exists"
        }));
        return;
    }
    let rr = rename(old_full, new_full);
    if rr.is_err() {
        send_json(conn, 500, json_write({
            "ok": false, "error": "rename failed"
        }));
        return;
    }
    send_json(conn, 200, json_write({
        "ok": true
    }));
}

fn handle_api_delete(conn: map, path: string, share_dir: string) {
    let r = resolve_jailed(share_dir, query_value(path, "path"));
    if r["ok"] != true or string(r["rel"]) == "" {
        send_json(conn, 400, json_write({
            "ok": false, "error": "invalid delete target"
        }));
        return;
    }
    if not remove_tree_safe(string(r["full"])) {
        send_json(conn, 500, json_write({
            "ok": false, "error": "delete failed"
        }));
        return;
    }
    send_json(conn, 200, json_write({
        "ok": true
    }));
}

/// PUT/POST /upload/<name>?dir=<rel>&token=<t> with raw byte body (BUG-40).
fn handle_upload(
    conn: map,
    path: string,
    content_length: int,
    is_chunked: bool,
    share_dir: string
) {
    if not is_chunked and content_length <= 0 {
        send_response(conn, 400, "<html><body><h1>400 Missing request body</h1></body></html>");
        return;
    }
    let target_dir = share_dir;
    let rel_dir = query_value(path, "dir");
    if rel_dir != "" {
        let jr = resolve_jailed(share_dir, rel_dir);
        if jr["ok"] == true and is_dir(string(jr["full"])) {
            target_dir = string(jr["full"]);
        }
    }
    let prefix = "/upload/";
    let enc_name = "";
    let clean_path = strip_query(path);
    if len(clean_path) > len(prefix) {
        enc_name = clean_path.slice(len(prefix), len(clean_path));
    }
    let slash = last_index_of(enc_name, "/");
    if slash >= 0 {
        enc_name = enc_name.slice(slash + 1, len(enc_name));
    }
    let clean = sanitize_name(url_decode_ascii(enc_name));
    if len(clean) == 0 {
        clean = "file_upload";
    }
    let data = bytes([]);
    if is_chunked {
        let cr = read_chunked_body(conn, MAX_UPLOAD_BYTES);
        if cr["ok"] != true {
            send_response(
                conn,
                400,
                "<html><body><h1>400 Incomplete chunked upload</h1></body></html>"
            );
            return;
        }
        data = cr["data"];
    } else {
        let res = ns.tp_read_exact(conn, content_length, {
        });
        if res.is_err() {
            send_response(conn, 400, "<html><body><h1>400 Incomplete upload</h1></body></html>");
            return;
        }
        data = res.unwrap()["data"];
    }
    let destination = unique_upload_path(target_dir, clean);
    if destination == "" {
        send_response(conn, 409, "<html><body><h1>409 File name unavailable</h1></body></html>");
        return;
    }
    let wb = write_bytes(destination, data);
    if wb.is_err() {
        send_response(conn, 500, "<html><body><h1>500 Could not save file</h1></body></html>");
        return;
    }
    let shown = clean;
    let dslash = last_index_of(destination, "/");
    if dslash >= 0 {
        shown = destination.slice(dslash + 1, len(destination));
    }
    let msg = "<html><body><h1>Upload complete</h1><p>" + shown
    + " saved to the FMSP shared folder.</p></body></html>";
    send_response(conn, 200, msg);
}

fn reason_for(status: int) -> string {
    if status == 400 {
        return "Bad Request";
    }
    if status == 404 {
        return "Not Found";
    }
    if status == 401 {
        return "Unauthorized";
    }
    if status == 409 {
        return "Conflict";
    }
    if status == 413 {
        return "Payload Too Large";
    }
    if status == 500 {
        return "Internal Server Error";
    }
    return "OK";
}

fn send_json(conn: map, status: int, body: string) {
    let raw = bytes(body);
    let head = "HTTP/1.1 " + string(status) + " " + reason_for(status) + "\r\n"
    + "Content-Type: application/json; charset=utf-8\r\n"
    + "X-Content-Type-Options: nosniff\r\n"
    + "Cache-Control: no-store\r\n"
    + "Content-Length: " + string(len(raw)) + "\r\n"
    + "Connection: close\r\n\r\n";
    ns.tp_write(conn, head, {
    });
    ns.tp_write_bytes(conn, raw, {
    });
}

fn send_response(conn: map, status: int, body: string) {
    let raw = bytes(body);
    let head = "HTTP/1.1 " + string(status) + " " + reason_for(status) + "\r\n"
    + "Content-Type: text/html; charset=utf-8\r\n"
    + "X-Content-Type-Options: nosniff\r\n"
    + "Referrer-Policy: no-referrer\r\n"
    + "Cache-Control: no-store\r\n"
    + "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; frame-src 'self' data: blob:; form-action 'self'\r\n"
    + "Content-Length: " + string(len(raw)) + "\r\n"
    + "Connection: close\r\n\r\n";
    ns.tp_write(conn, head, {
    });
    if len(raw) > 0 {
        ns.tp_write_bytes(conn, raw, {
        });
    }
}

fn send_head(conn: map, status: int) {
    let head = "HTTP/1.1 " + string(status) + " " + reason_for(status) + "\r\n"
    + "Content-Type: text/html; charset=utf-8\r\n"
    + "Content-Length: 0\r\n"
    + "Connection: close\r\n\r\n";
    ns.tp_write(conn, head, {
    });
}

// ---------------------------------------------------------------------------
// Free Cloudflare Quick Tunnel (trycloudflare.com) for worldwide transfers
// ---------------------------------------------------------------------------

fn cf_is_windows() -> bool {
    try {
        let os_opt = env("OS");
        if string(os_opt).lower().contains("windows") {
            return true;
        }
    } catch (_e) {
    }
    return file_exists("C:/Windows/System32/cmd.exe");
}

fn is_url_host_char(ch: string) -> bool {
    let c = string(ch).lower();
    return "abcdefghijklmnopqrstuvwxyz0123456789.-".contains(c);
}

/// Extract the public https://<slug>.trycloudflare.com URL from cloudflared logs.
public fn extract_trycloudflare_url(log_text: string) -> string {
    let src = string(log_text);
    let idx = 0;
    let total = len(src);
    while idx < total {
        let pos = src.slice(idx, total).index_of("https://");
        if pos < 0 {
            break;
        }
        let start = idx + pos;
        let end = start + 8;
        while end < total and is_url_host_char(src.slice(end, end + 1)) {
            end += 1;
        }
        let cand = src.slice(start, end);
        let low = cand.lower();
        if low.ends_with(".trycloudflare.com") and low != "https://api.trycloudflare.com" and low != "https://update.trycloudflare.com" and len(low) > len("https://.trycloudflare.com") + 3 {
            return cand;
        }
        idx = end;
    }
    return "";
}

fn find_cloudflared_existing(bin_dir: string) -> string {
    let is_win = cf_is_windows();
    let local_bin = if is_win {
        bin_dir + "/cloudflared.exe" } else {
        bin_dir + "/cloudflared"
    };
    if file_exists(local_bin) {
        return local_bin;
    }
    if is_win {
        let cands = [
        "C:/Program Files/cloudflared/cloudflared.exe",
        "C:/Program Files (x86)/cloudflared/cloudflared.exe",
        ];
        try {
            let lad = env("LOCALAPPDATA");
            if string(lad) != "none" {
                let lbin = string(lad.unwrap()).replace("\\", "/") + "/FMSP/bin/cloudflared.exe";
                cands.push(lbin);
            }
        } catch (_e0) {
        }
        for c in cands {
            if file_exists(string(c)) {
                return string(c);
            }
        }
        try {
            let wr = exec_capture("where", ["cloudflared"], null);
            if wr.is_ok() and int(wr.unwrap()["code"]) == 0 {
                for line in string(wr.unwrap()["stdout"]).split("\n") {
                    let p = string(line).trim();
                    if p != "" and file_exists(p) {
                        return p;
                    }
                }
            }
        } catch (_e) {
        }
    } else {
        try {
            let wr = exec_capture("which", ["cloudflared"], null);
            if wr.is_ok() and int(wr.unwrap()["code"]) == 0 {
                let p = string(wr.unwrap()["stdout"]).trim();
                if p != "" and file_exists(p) {
                    return p;
                }
            }
        } catch (_e) {
        }
    }
    return "";
}

public fn find_or_install_cloudflared(bin_dir: string) -> map {
    let existing = find_cloudflared_existing(bin_dir);
    if existing != "" {
        return errors.ok_result(existing);
    }
    let _ = dir_create(bin_dir);
    let is_win = cf_is_windows();
    if is_win {
        let dest = bin_dir + "/cloudflared.exe";
        let dl_url = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";
        let downloaded = false;
        try {
            let cr = exec_capture(
                "curl.exe",
                ["-fsSL",
                "--retry",
                "2",
                "-o",
                dest.replace("/", "\\"),
                dl_url],
                null
            );
            if cr.is_ok() and int(cr.unwrap()["code"]) == 0 and file_exists(dest) {
                downloaded = true;
            }
        } catch (_e) {
        }
        if not downloaded {
            try {
                let ps_cmd = "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri '" + dl_url + "' -OutFile '" + dest.replace("/", "\\") + "'";
                let pr = exec_capture(
                    "powershell",
                    ["-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    ps_cmd],
                    null
                );
                if pr.is_ok() and int(pr.unwrap()["code"]) == 0 and file_exists(dest) {
                    downloaded = true;
                }
            } catch (_e2) {
            }
        }
        if downloaded {
            try {
                let sr = file_size(dest);
                if sr.is_ok() and int(sr.unwrap()) > 1000000 {
                    return errors.ok_result(dest);
                }
            } catch (_e3) {
            }
        }
        return errors.err_result(
            errors.make(
                "E_TUNNEL_BIN",
                "Could not download cloudflared automatically. Install cloudflared (`winget install Cloudflare.cloudflared`) and try again."
            )
        );
    }

    let is_mac = is_dir("/System/Library");
    let arch = "amd64";
    try {
        let ur = exec_capture("uname", ["-m"], null);
        if ur.is_ok() {
            let m = string(ur.unwrap()["stdout"]).trim().lower();
            if m.contains("arm64") or m.contains("aarch64") {
                arch = "arm64";
            }
        }
    } catch (_e) {
    }
    let dest = bin_dir + "/cloudflared";
    if is_mac {
        let tgz = bin_dir + "/cloudflared.tgz";
        let dl_url = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-" + arch + ".tgz";
        let cr = exec_capture("curl", ["-fsSL", "--retry", "2", "-o", tgz, dl_url], null);
        if cr.is_ok() and int(cr.unwrap()["code"]) == 0 {
            let _ = exec_capture("tar", ["-xzf", tgz, "-C", bin_dir], null);
            try {
                file_delete(tgz);
            } catch (_e) {
            }
            if file_exists(dest) {
                let _ = exec_capture("chmod", ["+x", dest], null);
                return errors.ok_result(dest);
            }
        }
    } else {
        let dl_url = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-" + arch;
        let cr = exec_capture("curl", ["-fsSL", "--retry", "2", "-o", dest, dl_url], null);
        if cr.is_ok() and int(cr.unwrap()["code"]) == 0 and file_exists(dest) {
            let _ = exec_capture("chmod", ["+x", dest], null);
            return errors.ok_result(dest);
        }
    }
    return errors.err_result(
        errors.make(
            "E_TUNNEL_BIN",
            "Could not install cloudflared automatically. Please install cloudflared on PATH and retry."
        )
    );
}

public fn stop_cloudflare_tunnel(state_dir: string, pid_override: string = "") -> map {
    let pid_file = state_dir + "/cloudflared.pid";
    let pid = string(pid_override).trim();
    if pid == "" and file_exists(pid_file) {
        let rr = read_file(pid_file);
        if rr.is_ok() {
            pid = string(rr.unwrap()).trim();
        }
    }
    if pid != "" {
        if cf_is_windows() {
            let _ = exec_capture("taskkill", ["/F", "/T", "/PID", pid], null);
        } else {
            let _ = exec_capture("kill", ["-TERM", pid], null);
        }
    }
    try {
        if file_exists(pid_file) {
            file_delete(pid_file);
        }
    } catch (_e) {
    }
    return errors.ok_result(true);
}

public fn start_cloudflare_tunnel(port: int, share_token: string, state_dir: string) -> map {
    let tok = string(share_token).trim();
    if tok == "" {
        return errors.err_result(errors.make("E_TUNNEL_TOKEN", "missing share token"));
    }
    let _ = dir_create(state_dir);
    let _ = stop_cloudflare_tunnel(state_dir);
    let bin_res = find_or_install_cloudflared(state_dir + "/bin");
    if not errors.is_ok_result(bin_res) {
        return bin_res;
    }
    let bin = string(bin_res["value"]);
    let err_log = state_dir + "/cloudflared.log";
    let out_log = state_dir + "/cloudflared_out.log";
    let pid_file = state_dir + "/cloudflared.pid";
    try {
        if file_exists(err_log) {
            file_delete(err_log);
        }
        if file_exists(out_log) {
            file_delete(out_log);
        }
    } catch (_e) {
    }

    let local_url = "http://127.0.0.1:" + string(port);
    if cf_is_windows() {
        let ps = "$p = Start-Process -FilePath $env:CF_BIN -ArgumentList @('tunnel','--no-autoupdate','--url',$env:CF_URL) -WindowStyle Hidden -PassThru -RedirectStandardError $env:CF_ERR -RedirectStandardOutput $env:CF_OUT; [System.IO.File]::WriteAllText($env:CF_PID, [string]$p.Id)";
        let sr = spawn_process("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps], {
            "hidden": true,
            "detached": true,
            "env": {
                "CF_BIN": bin.replace("/", "\\"),
                "CF_URL": local_url,
                "CF_ERR": err_log.replace("/", "\\"),
                "CF_OUT": out_log.replace("/", "\\"),
                "CF_PID": pid_file.replace("/", "\\"),
            }
            ,
        });
        if sr.is_err() {
            return errors.err_result(
                errors.make(
                    "E_TUNNEL_SPAWN",
                    "failed to start cloudflared",
                    string(sr.unwrap_err())
                )
            );
        }
    } else {
        let sh_cmd = "\"$CF_BIN\" tunnel --no-autoupdate --url \"$CF_URL\" > \"$CF_OUT\" 2> \"$CF_ERR\" & echo $! > \"$CF_PID\"";
        let sr = spawn_process("sh", ["-c", sh_cmd], {
            "hidden": true,
            "detached": true,
            "env": {
                "CF_BIN": bin,
                "CF_URL": local_url,
                "CF_ERR": err_log,
                "CF_OUT": out_log,
                "CF_PID": pid_file,
            }
            ,
        });
        if sr.is_err() {
            return errors.err_result(
                errors.make(
                    "E_TUNNEL_SPAWN",
                    "failed to start cloudflared",
                    string(sr.unwrap_err())
                )
            );
        }
    }

    let found_url = "";
    let waited = 0;
    while waited < 22000 {
        let combined = "";
        if file_exists(err_log) {
            let r1 = read_file(err_log);
            if r1.is_ok() {
                combined = combined + string(r1.unwrap()) + "\n";
            }
        }
        if file_exists(out_log) {
            let r2 = read_file(out_log);
            if r2.is_ok() {
                combined = combined + string(r2.unwrap()) + "\n";
            }
        }
        found_url = extract_trycloudflare_url(combined);
        if found_url != "" {
            break;
        }
        sleep_ms(250);
        waited += 250;
    }

    if found_url == "" {
        let tail_err = "";
        if file_exists(err_log) {
            let r3 = read_file(err_log);
            if r3.is_ok() {
                tail_err = string(r3.unwrap()).trim();
                if len(tail_err) > 220 {
                    tail_err = tail_err.slice(len(tail_err) - 220, len(tail_err));
                }
            }
        }
        let _ = stop_cloudflare_tunnel(state_dir);
        let detail = if tail_err != "" {
            tail_err } else {
            "Timed out waiting for trycloudflare.com URL (check internet connection)."
        };
        return errors.err_result(errors.make("E_TUNNEL_TIMEOUT", detail));
    }

    let pid_val = "";
    if file_exists(pid_file) {
        let rp = read_file(pid_file);
        if rp.is_ok() {
            pid_val = string(rp.unwrap()).trim();
        }
    }
    let full_link = found_url + "/?token=" + tok;
    return errors.ok_result({
        "url": found_url,
        "link": full_link,
        "pid": pid_val,
        "port": port,
    });
}

// ---------------------------------------------------------------------
// Loopback-only Desktop Media Preview Server (127.0.0.1, Range/206 + CORS)
// ---------------------------------------------------------------------

let pv_port = 0;
let pv_tok = "";
let pv_started = false;

fn preview_hex_encode(s: string) -> string {
    let hex_digits = "0123456789abcdef";
    let b = bytes(s);
    let out = [];
    for v in b {
        let hi = v / 16;
        let lo = v - (hi * 16);
        out.push(hex_digits.slice(hi, hi + 1));
        out.push(hex_digits.slice(lo, lo + 1));
    }
    return out.join("");
}

/// Start (or reuse) the unified loopback media server supporting Range/206,
/// CORS/CORP headers, and arbitrary file sizes for desktop thumbnails & players.
public fn ensure_preview_server() -> bool {
    if pv_started and pv_port > 0 and pv_tok != "" {
        return true;
    }
    let mres = start_local_media("");
    if not errors.is_ok_result(mres) {
        return false;
    }
    let info = mres["value"];
    pv_port = int(info["port"]);
    pv_tok = string(info["token"]);
    pv_started = pv_port > 0 and pv_tok != "";
    return pv_started;
}

public fn preview_server_info() -> map {
    if not ensure_preview_server() {
        return {
            "ok": false, "base": "", "port": 0, "token": ""
        };
    }
    return {
        "ok": true,
        "base": "http://127.0.0.1:" + string(pv_port),
        "port": pv_port,
        "token": pv_tok
    };
}

public fn preview_url(abs_path: string) -> string {
    if not pv_started or pv_port <= 0 or pv_tok == "" or abs_path == "" {
        return "";
    }
    return "http://127.0.0.1:" + string(pv_port) + "/media?t=" + pv_tok + "&p=" + preview_hex_encode(abs_path);
}
