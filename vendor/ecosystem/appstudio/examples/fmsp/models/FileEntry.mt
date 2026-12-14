// workspace/fmsp/models/FileEntry.mt
// Pure helpers for normalizing, formatting, and sorting file listings from
// both the local filesystem and the netstack remote transfer layer.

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

fn list_concat(a: list, b: list) -> list {
    let out = [];
    for x in a {
        out.push(x);
    }
    for x in b {
        out.push(x);
    }
    return out;
}

/// Approved-design file classification: emoji glyph, badge color, and a
/// human type label for the row subtitle. Colors follow the mockup tints:
/// amber folders, crimson PDFs, emerald sheets/code, blue media/archives.
public fn kind_of(name: string, is_dir_v: bool) -> map {
    if is_dir_v {
        return {
            "glyph": "📁", "color": "accent", "type": "Folder"
        };
    }
    let low = string(name).lower();
    let pdf = [".pdf"];
    let docs = [".doc", ".docx", ".odt", ".rtf", ".pages"];
    let sheets = [".xls", ".xlsx", ".ods", ".csv", ".tsv", ".numbers"];
    let slides = [".ppt", ".pptx", ".odp", ".key"];
    let images = [".png", ".jpg", ".jpeg", ".jfif", ".gif", ".webp", ".svg", ".bmp", ".heic", ".ico", ".avif"];
    let videos = [".mp4", ".mkv", ".webm", ".avi", ".mov", ".m4v", ".ogv", ".3gp"];
    let audios = [".mp3", ".wav", ".flac", ".ogg", ".oga", ".m4a", ".aac", ".opus", ".wma"];
    let archives = [".zip", ".rar", ".7z", ".tar", ".gz", ".bz2", ".iso"];
    let code = [".mt", ".matrix", ".js", ".ts", ".py", ".json", ".html", ".css", ".c", ".cpp", ".h", ".rs", ".go", ".sh", ".bat", ".ps1", ".toml", ".yml", ".yaml", ".xml", ".sql"];
    let texts = [".txt", ".md", ".log", ".srt", ".ini", ".cfg", ".env"];
    if ends_any(low, pdf) {
        return {
            "glyph": "📕", "color": "danger", "type": "PDF document"
        };
    }
    if ends_any(low, docs) {
        return {
            "glyph": "📘", "color": "primary", "type": "Document"
        };
    }
    if ends_any(low, sheets) {
        return {
            "glyph": "📊", "color": "success", "type": "Spreadsheet"
        };
    }
    if ends_any(low, slides) {
        return {
            "glyph": "📙", "color": "accent", "type": "Presentation"
        };
    }
    if ends_any(low, images) {
        return {
            "glyph": "🖼", "color": "primary", "type": "Image"
        };
    }
    if ends_any(low, videos) {
        return {
            "glyph": "🎬", "color": "primary", "type": "Video"
        };
    }
    if ends_any(low, audios) {
        return {
            "glyph": "🎵", "color": "primary", "type": "Audio"
        };
    }
    if ends_any(low, archives) {
        return {
            "glyph": "🗜", "color": "accent", "type": "Archive"
        };
    }
    if ends_any(low, code) {
        return {
            "glyph": "📜", "color": "success", "type": "Source code"
        };
    }
    if ends_any(low, texts) {
        return {
            "glyph": "📄", "color": "success", "type": "Text"
        };
    }
    return {
        "glyph": "📄", "color": "primary", "type": "File"
    };
}

fn ends_any(low: string, exts: list) -> bool {
    for e in exts {
        if low.ends_with(string(e)) {
            return true;
        }
    }
    return false;
}

public fn make_entry(name: string, is_dir: bool, size: int, path: string, mtime: int = 0) -> map {
    let mod_lbl = if mtime > 0 {
        format_epoch(mtime)
    } else {
        ""
    };
    return {
        "name": name,
        "is_dir": is_dir,
        "size": size,
        "path": path,
        "mtime": mtime,
        "size_label": if is_dir {
            "" } else {
            format_size(size)
        },
        "modified_label": mod_lbl,
        "kind": kind_of(name, is_dir),
    };
}

/// Normalize a raw netstack listing entry ({name, is_dir, size, raw}) into a
/// UI entry with a full path appended.
public fn from_remote(raw: map, parent: string) -> map {
    let name = string(raw["name"]);
    if not valid_child_name(name) {
        return map("skipped", true);
    }
    let is_dir_v = raw.has("is_dir") and raw["is_dir"] == true;
    let size_v = 0;
    if raw.has("size") and type_of(raw["size"]) == "int" {
        size_v = int(raw["size"]);
    }
    return make_entry(name, is_dir_v, size_v, join_path(parent, name));
}

/// Normalize a local list_dir entry (plain name string) into a UI entry.
public fn from_local(name: string, parent: string) -> map {
    let full = join_path(parent, name);
    let is_dir_v = is_dir(full);
    let size_v = 0;
    let mtime_v = 0;
    if not is_dir_v {
        try {
            let sr = file_size(full);
            if sr.is_ok() {
                size_v = int(sr.unwrap());
            }
        } catch (_e) {
            let _ = _e;
        }
    }
    try {
        let mr = file_mtime(full);
        if mr.is_ok() {
            mtime_v = int(mr.unwrap());
        }
    } catch (_e) {
        let _ = _e;
    }
    return make_entry(name, is_dir_v, size_v, full, mtime_v);
}

public fn normalize_path(p: string) -> string {
    let s = string(p).trim().replace("\\", "/");
    if s == "" {
        return "/";
    }
    if s.len() == 2 and s.slice(1, 2) == ":" {
        return s + "/";
    }
    while s.len() > 1 and s.ends_with("/") {
        if s.len() == 3 and s.slice(1, 2) == ":" {
            break;
        }
        s = s.slice(0, s.len() - 1);
    }
    return s;
}

/// Split a path into clickable Windows-style breadcrumb segments [{label, path}].
public fn breadcrumbs_of(p: string) -> list {
    let s = normalize_path(p);
    let crumbs = [];
    if s == "/" {
        crumbs.push({
            "label": "/", "path": "/"
        });
        return crumbs;
    }
    // Windows drive prefix (e.g. C:/Users/name)
    if s.len() >= 2 and s.slice(1, 2) == ":" {
        let drive = s.slice(0, 2);
        let root = drive + "/";
        crumbs.push({
            "label": drive, "path": root
        });
        if s.len() <= 3 {
            return crumbs;
        }
        let rest = s.slice(3, s.len());
        let parts = rest.split("/");
        let cur = drive;
        for part in parts {
            let seg = string(part).trim();
            if seg == "" {
                continue;
            }
            cur = cur + "/" + seg;
            crumbs.push({
                "label": seg, "path": cur
            });
        }
        return crumbs;
    }
    let cur = "";
    if s.starts_with("/") {
        crumbs.push({
            "label": "/", "path": "/"
        });
    }
    let parts = s.split("/");
    for part in parts {
        let seg = string(part).trim();
        if seg == "" {
            continue;
        }
        if cur == "" {
            cur = if s.starts_with("/") {
                "/" + seg } else {
                seg
            };
        } else {
            cur = cur + "/" + seg;
        }
        crumbs.push({
            "label": seg, "path": cur
        });
    }
    return crumbs;
}

public fn join_path(base: string, name: string) -> string {
    let b = string(base).trim();
    let n = string(name).trim();
    if n == "" or n == "." or n == ".." {
        return b;
    }
    if b == "" or b == "/" {
        return "/" + n;
    }
    if b.ends_with("/") {
        return b + n;
    }
    return b + "/" + n;
}

public fn parent_path(p: string) -> string {
    let s = string(p).trim();
    if s == "" or s == "/" {
        return "/";
    }
    // Windows drive roots must remain roots instead of collapsing to "/".
    if s.len() == 2 and s.slice(1, 2) == ":" {
        return s + "/";
    }
    if s.len() == 3 and s.slice(1, 2) == ":" and s.slice(2, 3) == "/" {
        return s;
    }
    let cut = s.len() - 1;
    if s.ends_with("/") {
        cut = s.len() - 2;
    }
    if cut < 0 {
        return "/";
    }
    let body = s.slice(0, cut + 1);
    let slash = last_index_of(body, "/");
    if slash < 0 {
        return "/";
    }
    if slash == 2 and body.slice(1, 2) == ":" {
        return body.slice(0, 3);
    }
    if slash == 0 {
        return "/";
    }
    return body.slice(0, slash);
}

/// Validate a single user-entered file/folder name before joining it to a path.
/// Rejects traversal, absolute paths, separators and Windows-reserved characters.
public fn valid_child_name(name: string) -> bool {
    let s = string(name).trim();
    if s == "" or s == "." or s == ".." or s.len() > 255 {
        return false;
    }
    if s.contains("/") or s.contains("\\") or s.contains(":") {
        return false;
    }
    let reserved = "<>\"|?*";
    let i = 0;
    while i < s.len() {
        let ch = s.slice(i, i + 1);
        if reserved.contains(ch) {
            return false;
        }
        i += 1;
    }
    return true;
}

public fn base_name(p: string) -> string {
    let s = string(p).trim();
    if s == "" {
        return "";
    }
    let body = s.replace("\\", "/");
    if body.ends_with("/") {
        body = body.slice(0, body.len() - 1);
    }
    let slash = last_index_of(body, "/");
    if slash < 0 {
        return body;
    }
    return body.slice(slash + 1, body.len());
}

/// Return a filename only when it is safe to use as a local child path.
public fn safe_base_name(p: string) -> string {
    let name = base_name(p);
    if not valid_child_name(name) {
        return "";
    }
    return name;
}

/// Dirs first, then sorted by key ("name" | "size" | "type" | "mtime") and direction.
public fn sort_entries(items: list) -> list {
    return sort_entries_by(items, "name", true);
}

public fn sort_entries_by(items: list, key: string, asc: bool) -> list {
    let dirs = [];
    let files = [];
    for e in items {
        if e.has("is_dir") and e["is_dir"] == true {
            dirs.push(e);
        } else {
            files.push(e);
        }
    }
    return list_concat(sort_group(dirs, key, asc), sort_group(files, key, asc));
}

fn entry_after(a: map, b: map, key: string, asc: bool) -> bool {
    let cmp = 0;
    if key == "size" {
        let sa = if a.has("size") {
            int(a["size"]) } else {
            0
        };
        let sb = if b.has("size") {
            int(b["size"]) } else {
            0
        };
        if sa > sb {
            cmp = 1;
        } else if sa < sb {
            cmp = -1;
        }
    } else if key == "mtime" {
        let ma = if a.has("mtime") {
            int(a["mtime"]) } else {
            0
        };
        let mb = if b.has("mtime") {
            int(b["mtime"]) } else {
            0
        };
        if ma > mb {
            cmp = 1;
        } else if ma < mb {
            cmp = -1;
        }
    } else if key == "type" {
        let ta = if a.has("kind") {
            string(a["kind"]["type"]).lower() } else {
            ""
        };
        let tb = if b.has("kind") {
            string(b["kind"]["type"]).lower() } else {
            ""
        };
        if ta > tb {
            cmp = 1;
        } else if ta < tb {
            cmp = -1;
        }
    }
    if cmp == 0 {
        let na = string(a["name"]).lower();
        let nb = string(b["name"]).lower();
        if na > nb {
            cmp = 1;
        } else if na < nb {
            cmp = -1;
        }
    }
    return if asc {
        cmp > 0 } else {
        cmp < 0
    };
}

fn sort_group(items: list, key: string, asc: bool) -> list {
    let out = [];
    for e in items {
        let placed = false;
        let i = 0;
        while i < out.len() {
            if entry_after(out[i], e, key, asc) {
                out.insert(i, e);
                placed = true;
                break;
            }
            i += 1;
        }
        if not placed {
            out.push(e);
        }
    }
    return out;
}

public fn format_size(n: int) -> string {
    let v = float(n);
    if n < 1024 {
        return string(n) + " B";
    }
    if n < 1048576 {
        return trim_num(v / 1024.0) + " KB";
    }
    if n < 1073741824 {
        return trim_num(v / 1048576.0) + " MB";
    }
    return trim_num(v / 1073741824.0) + " GB";
}

fn trim_num(v: float) -> string {
    let r = float(int(v * 10.0)) / 10.0;
    let txt = string(r);
    if txt.ends_with(".0") {
        return txt.slice(0, txt.len() - 2);
    }
    return txt;
}

fn pad2(n: int) -> string {
    if n < 10 {
        return "0" + string(n);
    }
    return string(n);
}

/// Pure UTC epoch-seconds formatter (YYYY-MM-DD HH:MM) for Windows-style modified dates.
public fn format_epoch(secs: int) -> string {
    if secs <= 0 {
        return "";
    }
    let days = secs / 86400;
    let rem = secs % 86400;
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    // Howard Hinnant civil_from_days algorithm (exact proleptic Gregorian)
    let z = days + 719468;
    let era = if z >= 0 {
        z / 146097 } else {
        (z - 146096) / 146097
    };
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 {
        mp + 3 } else {
        mp - 9
    };
    if m <= 2 {
        y += 1;
    }
    return string(y) + "-" + pad2(m) + "-" + pad2(d) + " " + pad2(hh) + ":" + pad2(mm);
}

/// Classify how FMSP should open a file ("text" | "image" | "video" | "audio" | "pdf" | "zip" | "document").
public fn viewer_kind(name: string) -> string {
    let low = string(name).lower();
    let text_exts = [".txt", ".md", ".log", ".srt", ".ini", ".cfg", ".env", ".csv", ".tsv", ".mt", ".matrix", ".js", ".ts", ".py", ".json", ".html", ".htm", ".css", ".c", ".cpp", ".h", ".rs", ".go", ".sh", ".bat", ".ps1", ".toml", ".yml", ".yaml", ".xml", ".sql"];
    if ends_any(low, text_exts) {
        return "text";
    }
    let img_exts = [".png", ".jpg", ".jpeg", ".jfif", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif"];
    if ends_any(low, img_exts) {
        return "image";
    }
    let vid_exts = [".mp4", ".m4v", ".webm", ".mov", ".ogv", ".mkv", ".avi", ".3gp"];
    if ends_any(low, vid_exts) {
        return "video";
    }
    let aud_exts = [".mp3", ".wav", ".ogg", ".oga", ".flac", ".m4a", ".aac", ".opus", ".wma"];
    if ends_any(low, aud_exts) {
        return "audio";
    }
    if low.ends_with(".pdf") {
        return "pdf";
    }
    if low.ends_with(".zip") {
        return "zip";
    }
    return "document";
}

/// High-level media category for sidebar filtering ("folder"|"image"|"video"|"audio"|"doc"|"archive"|"other").
public fn media_category(name: string, is_dir_v: bool) -> string {
    if is_dir_v {
        return "folder";
    }
    let vk = viewer_kind(name);
    if vk == "image" or vk == "video" or vk == "audio" {
        return vk;
    }
    if vk == "zip" {
        return "archive";
    }
    let low = string(name).lower();
    if vk == "text" or vk == "pdf" or ends_any(low, [".doc", ".docx", ".odt", ".rtf", ".xls", ".xlsx", ".ods", ".ppt", ".pptx"]) {
        return "doc";
    }
    return "other";
}

public fn image_mime(name: string) -> string {
    let low = string(name).lower();
    if low.ends_with(".png") {
        return "image/png";
    }
    if low.ends_with(".jpg") or low.ends_with(".jpeg") {
        return "image/jpeg";
    }
    if low.ends_with(".gif") {
        return "image/gif";
    }
    if low.ends_with(".webp") {
        return "image/webp";
    }
    if low.ends_with(".svg") {
        return "image/svg+xml";
    }
    if low.ends_with(".bmp") {
        return "image/bmp";
    }
    if low.ends_with(".ico") {
        return "image/x-icon";
    }
    return "application/octet-stream";
}
