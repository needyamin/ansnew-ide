// cli/Fs.mt
// Cross-platform filesystem, path, escaping, template, and source-signature helpers.

public fn is_windows() -> bool {
    let wd = env("WINDIR");
    if string(wd) != "none" {
        return true;
    }
    let os_v = env("OS");
    if string(os_v) != "none" and string(os_v.unwrap()).lower().contains("windows") {
        return true;
    }
    return false;
}

public fn trim_slash(p: string) -> string {
    let t = string(p).replace("\\", "/");
    while t.len() > 1 and t.ends_with("/") {
        t = t.slice(0, t.len() - 1);
    }
    return t;
}

public fn is_abs_path(p: string) -> bool {
    let t = trim_slash(p);
    if t.starts_with("/") {
        return true;
    }
    if t.len() >= 2 and t[1] == ":" {
        return true;
    }
    return false;
}

public fn base_name(p: string) -> string {
    let t = trim_slash(p);
    let parts = t.split("/");
    if parts.len() == 0 {
        return t;
    }
    return parts[parts.len() - 1];
}

public fn dir_name(p: string) -> string {
    let t = trim_slash(p);
    let b = string(base_name(t));
    if t.len() <= b.len() + 1 {
        if t.starts_with("/") {
            return "/";
        }
        return ".";
    }
    return t.slice(0, t.len() - b.len() - 1);
}

public fn join_dir(a: string, b: string) -> string {
    let ta = trim_slash(a);
    if ta == "" or ta == "." {
        return trim_slash(b);
    }
    if ta == "/" {
        return "/" + b;
    }
    return ta + "/" + b;
}

public fn str_find_from(s: string, needle: string, from: int) -> int {
    let n = s.len();
    let nl = needle.len();
    if nl == 0 or nl > n {
        return -1;
    }
    let i = from;
    while i <= n - nl {
        if s.slice(i, i + nl) == needle {
            return i;
        }
        i += 1;
    }
    return -1;
}

/// Framework root: APPSTUDIO_HOME env var, or nearest directory containing frameworks/studio/App.mt.
public fn fw_root() -> string {
    let eh = env("APPSTUDIO_HOME");
    if string(eh) != "none" {
        let hp = trim_slash(string(eh.unwrap()));
        if file_exists(join_dir(hp, "frameworks/studio/App.mt")) {
            return hp;
        }
    }
    for cand in [".", "..", "../.."] {
        if file_exists(join_dir(cand, "frameworks/studio/App.mt")) {
            return cand;
        }
    }
    return ".";
}

public fn frameworks_dir() -> string {
    return join_dir(fw_root(), "frameworks");
}

/// Per-user AppStudio data home: %LOCALAPPDATA%\AppStudio on Windows, ~/.appstudio elsewhere.
/// Override with APPSTUDIO_DATA. Installed SDK, toolchains, caches, logs, and GUI config live
/// here — never inside the framework repo or a user app.
public fn sdk_home() -> string {
    let ov = env("APPSTUDIO_DATA");
    if string(ov) != "none" {
        return trim_slash(string(ov.unwrap()));
    }
    if is_windows() {
        let lad = env("LOCALAPPDATA");
        if string(lad) != "none" {
            return trim_slash(string(lad.unwrap())) + "/AppStudio";
        }
    }
    let h = env("HOME");
    if string(h) != "none" {
        return trim_slash(string(h.unwrap())) + "/.appstudio";
    }
    return join_dir(fw_root(), "downloads");
}

/// Managed toolchains (xtool, wasm-runtime, installers) live in the per-user SDK home.
public fn toolchains_dir() -> string {
    return join_dir(sdk_home(), "toolchains");
}

public fn docs_dir() -> string {
    return join_dir(fw_root(), "docs");
}

public fn examples_dir() -> string {
    return join_dir(fw_root(), "examples");
}

public fn packages_dir() -> string {
    return join_dir(fw_root(), "packages");
}

public fn core_dir() -> string {
    return join_dir(fw_root(), "core");
}

public fn ensure_studio_dirs() {
    let root = fw_root();
    ensure_dir(join_dir(root, "frameworks"));
    ensure_dir(join_dir(root, "packages"));
    ensure_dir(join_dir(root, "docs"));
    ensure_dir(join_dir(root, "docs/guides"));
    ensure_dir(join_dir(root, "docs/tutorials"));
    ensure_dir(join_dir(root, "docs/references"));
    ensure_dir(join_dir(root, "docs/logs"));
    ensure_dir(join_dir(root, "docs/reports"));
    ensure_dir(join_dir(root, "examples"));
    ensure_dir(join_dir(root, "core"));
    let home = sdk_home();
    ensure_dir(join_dir(home, "toolchains"));
    ensure_dir(join_dir(home, "toolchains/xtool"));
    ensure_dir(join_dir(home, "toolchains/wasm-runtime"));
    ensure_dir(join_dir(home, "toolchains/installers"));
    ensure_dir(join_dir(home, "cache"));
    ensure_dir(join_dir(home, "logs"));
}

/// Count files recursively (0 for missing or empty trees).
fn tree_file_count(dir: string) -> int {
    let ld = list_dir(dir);
    if ld.is_err() {
        return 0;
    }
    let n = 0;
    for item in ld.unwrap() {
        let p = join_dir(dir, string(item));
        if is_dir(p) {
            n += tree_file_count(p);
        } elif is_file(p) {
            n += 1;
        }
    }
    return n;
}

/// One-time migration: pull legacy <fw_root>/downloads caches (wasm-runtime, xtool) into the
/// per-user SDK home so the repo stays clean. The multi-GB downloads/installers/ .xip archives
/// are never copied — a hint is printed instead. Safe to call on every toolchain command.
public fn migrate_legacy_downloads() {
    let legacy = join_dir(fw_root(), "downloads");
    if not is_dir(legacy) {
        return;
    }
    let tc = toolchains_dir();
    for name in ["wasm-runtime", "xtool"] {
        let src = join_dir(legacy, name);
        if is_dir(src) {
            let dst = join_dir(tc, name);
            if tree_file_count(dst) == 0 {
                ensure_dir(tc);
                if copy_dir_recursive(src, dst) {
                    dir_remove(src);
                    println("migrated " + src + " -> " + dst);
                }
            } else {
                println("note: legacy cache " + src + " is stale; " + dst + " is already managed.");
            }
        }
    }
    let inst = join_dir(legacy, "installers");
    if is_dir(inst) {
        println("note: legacy " + inst + " detected (Xcode .xip archives).");
        println("      move it to " + join_dir(tc, "installers") + " manually to free the repo.");
    }
    let rest = list_dir(legacy);
    if rest.is_ok() and rest.unwrap().len() == 0 {
        dir_remove(legacy);
    }
}

public fn abs_path(p: string) -> string {
    let t = trim_slash(p);
    if is_abs_path(t) {
        return t;
    }
    let c = cwd();
    if string(c) == "none" {
        return t;
    }
    let base = trim_slash(string(c.unwrap()));
    if t == "." or t == "" {
        return base;
    }
    return join_dir(base, t);
}

public fn file_ext(path: string) -> string {
    let b = string(base_name(path));
    let dot = -1;
    let i = b.len() - 1;
    while i >= 0 {
        if b[i] == "." {
            dot = i;
            break;
        }
        i -= 1;
    }
    if dot <= 0 or dot + 1 >= b.len() {
        return "";
    }
    return b.slice(dot + 1, b.len()).lower();
}

public fn ensure_dir(d: string) {
    if not is_dir(d) {
        dir_create(d);
    }
}

public fn copy_dir_recursive(src: string, dst: string) -> bool {
    let ld = list_dir(src);
    if ld.is_err() {
        return false;
    }
    ensure_dir(dst);
    for item in ld.unwrap() {
        let name = string(item);
        if name == ".git" or name == ".DS_Store" or name == "Thumbs.db" {
            continue;
        }
        let sp = join_dir(src, name);
        let dp = join_dir(dst, name);
        if is_dir(sp) {
            if not copy_dir_recursive(sp, dp) {
                return false;
            }
        } elif is_file(sp) {
            let cp = copy_file(sp, dp);
            if cp.is_err() {
                println("error: copying asset " + sp + " failed: " + string(cp.unwrap_err()));
                return false;
            }
        }
    }
    return true;
}

public fn copy_app_assets(appdir: string, dest_root: string) -> bool {
    let src = join_dir(trim_slash(appdir), "assets");
    if not is_dir(src) {
        return true;
    }
    return copy_dir_recursive(src, join_dir(trim_slash(dest_root), "assets"));
}

public fn write_checked(path: string, content: string) -> bool {
    let wr = write_file(path, content);
    if wr.is_err() {
        println("error: writing " + path + " failed: " + string(wr.unwrap_err()));
        return false;
    }
    return true;
}

fn is_alnum_ascii(c: string) -> bool {
    return (c >= "a" and c <= "z") or (c >= "A" and c <= "Z") or (c >= "0" and c <= "9");
}

fn is_digit_ascii(c: string) -> bool {
    return c >= "0" and c <= "9";
}

public fn sanitize_swift_ident(raw: string) -> string {
    let out = "";
    let i = 0;
    let s = string(raw);
    while i < s.len() {
        let c = s[i];
        if is_alnum_ascii(c) or c == "_" {
            out += c;
        }
        i += 1;
    }
    if out == "" or is_digit_ascii(out[0]) {
        out = "App" + out;
    }
    return out;
}

public fn sanitize_android_pkg(bundle_id: string) -> string {
    let raw_parts = string(bundle_id).lower().split(".");
    let clean_parts = [];
    for rp in raw_parts {
        let seg = "";
        let s = string(rp);
        let i = 0;
        while i < s.len() {
            let c = s[i];
            if (c >= "a" and c <= "z") or is_digit_ascii(c) or c == "_" {
                seg += c;
            }
            i += 1;
        }
        if seg == "" {
            continue;
        }
        if is_digit_ascii(seg[0]) {
            seg = "a" + seg;
        }
        clean_parts.push(seg);
    }
    if clean_parts.len() == 0 {
        return "com.example.app";
    }
    if clean_parts.len() == 1 {
        return "com.example." + clean_parts[0];
    }
    return clean_parts.join(".");
}

public fn html_escape(s: string) -> string {
    let t = string(s);
    t = t.replace("&", "&amp;");
    t = t.replace("<", "&lt;");
    t = t.replace(">", "&gt;");
    t = t.replace("\"", "&quot;");
    t = t.replace("'", "&#39;");
    return t;
}

public fn kotlin_str_escape(s: string) -> string {
    return string(s).replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r").replace("$", "\\$");
}

public fn yaml_quote(s: string) -> string {
    let t = string(s).replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t");
    return "\"" + t + "\"";
}

public fn safe_script_json(v) -> string {
    let s = json_write(v);
    s = s.replace("</", "<\\/");
    s = s.replace("<!--", "<\\!--");
    return s;
}

public fn render_template(rel_path: string, vars: map) -> string {
    let full_rel = rel_path;
    if not full_rel.starts_with("frameworks/") and file_exists(
        join_dir(fw_root(), "frameworks/" + full_rel)
    ) {
        full_rel = "frameworks/" + full_rel;
    }
    let r = read_file(join_dir(fw_root(), full_rel));
    if r.is_err() {
        println("error: missing template " + full_rel);
        return "";
    }
    let out = string(r.unwrap());
    for (k, v) in vars {
        let pat = "\{\{" + string(k) + "\}\}";
        out = out.replace(pat, string(v));
    }
    return out;
}

/// Make "studio/...", "gui/...", "core/...", "tools/..." imports resolve across Windows (';') and Unix (':').
public fn setup_import_path() {
    let root = abs_path(fw_root());
    let fw_d = join_dir(root, "frameworks");
    let core_d = join_dir(root, "core");
    let cli_d = join_dir(root, "core/cli");
    let sep = if is_windows() {
        ";" } else {
        ":"
    };
    let req = root + sep + fw_d + sep + core_d + sep + cli_d;
    let existing = "";
    let cur = env("SPID3R_PATH");
    if string(cur) != "none" {
        existing = string(cur.unwrap());
    }
    if existing == "" {
        env_set("SPID3R_PATH", req);
        return;
    }
    if not existing.contains(fw_d) {
        env_set("SPID3R_PATH", req + sep + existing);
    }
}

/// Include an app directory (and its vendor/ directory if present) ahead of framework search roots.
public fn setup_import_path_for(appdir: string) {
    setup_import_path();
    let clean = trim_slash(appdir);
    if clean == "" {
        return;
    }
    let sep = if is_windows() {
        ";"
    } else {
        ":"
    };
    let app_abs = abs_path(clean);
    let prefix = app_abs;
    let vend = join_dir(app_abs, "vendor");
    if is_dir(vend) {
        prefix += sep + vend;
    }
    let existing = "";
    let cur = env("SPID3R_PATH");
    if string(cur) != "none" {
        existing = string(cur.unwrap());
    }
    if existing == "" {
        env_set("SPID3R_PATH", prefix);
    } elif not existing.contains(app_abs) {
        env_set("SPID3R_PATH", prefix + sep + existing);
    }
}

/// Resolve the host page: app-local targets/host.html wins, else frameworks/targets/host.html.
public fn host_page(appdir: string) -> string {
    let local = join_dir(appdir, "targets/host.html");
    if file_exists(local) {
        return local;
    }
    return join_dir(fw_root(), "frameworks/targets/host.html");
}

public fn walk_sources(dir: string, out: list) {
    let ld = list_dir(dir);
    if ld.is_err() {
        return;
    }
    for name in ld.unwrap() {
        let p = join_dir(dir, string(name));
        if is_dir(p) {
            let b = string(name);
            if b != "build" and b != ".git" and b != "storage" and b != "dist" {
                walk_sources(p, out);
            }
        } elif is_file(p) {
            let f = string(name);
            if f.ends_with(".mt") or f == "studio.json" or f.ends_with(".html") or f.ends_with(".toml") {
                out.push(p);
            }
        }
    }
}

public fn source_signature(appdir: string) -> string {
    let files = [];
    walk_sources(trim_slash(appdir), files);
    let fw = join_dir(fw_root(), "frameworks/studio");
    if not is_dir(join_dir(appdir, "vendor/studio")) {
        walk_sources(fw, files);
    }
    files.sort();
    let sig = "";
    for f in files {
        let mt = file_mtime(f);
        let sz = file_size(f);
        sig += f + ":" + string(mt) + ":" + string(sz) + ";";
    }
    return sig;
}
