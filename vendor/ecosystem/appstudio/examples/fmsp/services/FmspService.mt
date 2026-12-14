// workspace/fmsp/services/FmspService.mt
// Business logic: saved connection CRUD plus remote FTP operations
// (via the vendored netstack package) and local filesystem operations.

import "studio/Errors" as errors;
import "studio/EventBus" as bus;
import "studio/Log" as logger;
import "config/AppConfig" as cfg;
import "models/Connection" as conn_model;
import "models/FileEntry" as entry_model;

import "netstack/lib" as ns;

public class FmspService {
    private let repo;
    private let cache;
    private let caps;
    private let native_fs;

    fn new (backing_repo, cache_store) {
        self.repo = backing_repo;
        self.cache = cache_store;
        self.caps = null;
        self.native_fs = null;
    }

    /// True on desktop where native list_dir() succeeds; false on Web/WASM (iPhone PWA).
    public fn has_native_fs(self) -> bool {
        if self.native_fs != null {
            return self.native_fs == true;
        }
        try {
            let r = list_dir(".");
            self.native_fs = r.is_ok();
        } catch (_e) {
            self.native_fs = false;
        }
        return self.native_fs == true;
    }

    fn vfs_tree(self) -> map {
        let t = self.repo.load_vfs();
        if t.len() == 0 {
            t = {
                "/": {
                    "is_dir": true, "content": ""
                }
                ,
                "/Documents": {
                    "is_dir": true, "content": ""
                }
                ,
                "/Downloads": {
                    "is_dir": true, "content": ""
                }
                ,
                "/Notes": {
                    "is_dir": true, "content": ""
                }
                ,
                "/Documents/Welcome.md": {
                    "is_dir": false,
                    "content": "# Welcome to FMSP Documents\n\nYou are running FMSP on iPhone / Web.\nCreate folders, write notes, organize files, or connect to your desktop via Wi-Fi Transfer."
                }
                ,
            };
            self.repo.save_vfs(t);
        }
        return t;
    }

    public fn is_local_dir(self, path: string) -> bool {
        if self.has_native_fs() {
            return is_dir(path);
        }
        let p = entry_model.normalize_path(path);
        let t = self.vfs_tree();
        return t.has(p) and t[p]["is_dir"] == true;
    }

    // ------------------------------------------------------------------
    // Saved connections
    // ------------------------------------------------------------------

    public fn all_connections(self) -> list {
        return self.cache.remember(
            "conns:all",
            cfg.CACHE_TTL_MS,
            ["conns"],
            () => self.repo.list_all()
        );
    }

    public fn find_connection(self, id: string) -> any {
        for c in self.all_connections() {
            if string(c["id"]) == id {
                return c;
            }
        }
        return null;
    }

    public fn save_connection(self, draft: map, editing_id: string = "") -> map {
        let port_txt = "";
        if draft.has("port") {
            port_txt = string(draft["port"]);
        }
        let vr = conn_model.validate_connection_input(
            string(draft["label"]),
            string(draft["host"]),
            port_txt,
            string(draft["user"]),
            string(draft["pass"])
        );
        if not errors.is_ok_result(vr) {
            return vr;
        }
        let clean = vr["value"];
        let all = self.repo.list_all();
        let entry = conn_model.make_connection(if editing_id != "" {
            editing_id } else {
            self.repo.next_id()
        }, string(clean["label"]), string(clean["host"]), int(clean["port"]), string(clean["user"]), string(clean["pass"]));
        if editing_id != "" {
            let updated = [];
            for c in all {
                if string(c["id"]) == editing_id {
                    updated.push(entry);
                } else {
                    updated.push(c);
                }
            }
            self.repo.save_all(updated);
        } else {
            all.push(entry);
            self.repo.save_all(all);
        }
        self.cache.invalidate_tag("conns");
        bus.emit("conns:changed", {
            "action": "save", "id": entry["id"]
        });
        logger.info("fmsp", "connection saved", {
            "id": entry["id"]
        });
        return errors.ok_result(entry);
    }

    public fn delete_connection(self, id: string) -> bool {
        let all = self.repo.list_all();
        let kept = [];
        let removed = false;
        for c in all {
            if string(c["id"]) == id {
                removed = true;
            } else {
                kept.push(c);
            }
        }
        if not removed {
            return false;
        }
        self.repo.save_all(kept);
        self.cache.invalidate_tag("conns");
        bus.emit("conns:changed", {
            "action": "delete", "id": id
        });
        return true;
    }

    // ------------------------------------------------------------------
    // Capabilities
    // ------------------------------------------------------------------

    /// Probe the transfer engine once. On web/WASM targets exec_capture is
    /// unavailable, so the probe returns an actionable error instead of crashing.
    public fn capabilities(self) -> map {
        if self.caps != null {
            return self.caps;
        }
        let res = null;
        try {
            res = ns.ft_capabilities();
        } catch (e) {
            self.caps = {
                "ftp": false,
                "error": "FTP engine needs a native desktop build (" + string(e) + ")",
            };
            return self.caps;
        }
        if res.is_err() {
            self.caps = {
                "ftp": false, "error": string(res.unwrap_err())
            };
            return self.caps;
        }
        let m = res.unwrap();
        self.caps = {
            "ftp": m.has("ftp") and m["ftp"] == true
        };
        return self.caps;
    }

    fn transfer_opts(self, conn: map) -> map {
        let _ = self;
        let _ = conn;
        return ns.ft_default_opts();
    }

    fn guard_engine(self) -> map {
        let caps = self.capabilities();
        if caps.has("error") {
            return errors.err_result(errors.make("engine", string(caps["error"])));
        }
        return errors.ok_result(caps);
    }

    // ------------------------------------------------------------------
    // Remote operations (FTP via netstack)
    // ------------------------------------------------------------------

    fn target_for(self, conn: map, remote_path: string) -> map {
        let _ = self;
        return conn_model.build_target(conn, remote_path);
    }

    public fn list_remote(self, conn: map, remote_path: string) -> map {
        let g = self.guard_engine();
        if not errors.is_ok_result(g) {
            return g;
        }
        let tr = self.target_for(conn, remote_path);
        if not errors.is_ok_result(tr) {
            return tr;
        }
        let res = null;
        try {
            res = ns.ft_list_remote(tr["value"], self.transfer_opts(conn));
        } catch (e) {
            return errors.err_result(errors.make("remote", "listing failed", string(e)));
        }
        if res.is_err() {
            return errors.err_result(
                errors.make("remote", "listing failed", string(res.unwrap_err()))
            );
        }
        let raw_entries = res.unwrap()["entries"];
        let out = [];
        for e in raw_entries {
            let item = entry_model.from_remote(e, remote_path);
            if not item.has("skipped") {
                out.push(item);
            }
        }
        return errors.ok_result(entry_model.sort_entries(out));
    }

    public fn mkdir_remote(self, conn: map, remote_path: string) -> map {
        let g = self.guard_engine();
        if not errors.is_ok_result(g) {
            return g;
        }
        let tr = self.target_for(conn, remote_path);
        if not errors.is_ok_result(tr) {
            return tr;
        }
        try {
            return self.wrap_op(
                "mkdir",
                ns.ft_mkdir(tr["value"], self.transfer_opts(conn))
            );
        } catch (e) {
            return errors.err_result(errors.make("remote", "mkdir failed", string(e)));
        }
    }

    public fn delete_remote(self, conn: map, remote_path: string) -> map {
        let g = self.guard_engine();
        if not errors.is_ok_result(g) {
            return g;
        }
        let tr = self.target_for(conn, remote_path);
        if not errors.is_ok_result(tr) {
            return tr;
        }
        try {
            return self.wrap_op(
                "delete",
                ns.ft_delete(tr["value"], self.transfer_opts(conn))
            );
        } catch (e) {
            return errors.err_result(errors.make("remote", "delete failed", string(e)));
        }
    }

    public fn download_remote(self, conn: map, remote_path: string, local_path: string) -> map {
        let g = self.guard_engine();
        if not errors.is_ok_result(g) {
            return g;
        }
        let tr = self.target_for(conn, remote_path);
        if not errors.is_ok_result(tr) {
            return tr;
        }
        try {
            return self.wrap_op(
                "download",
                ns.ft_download(tr["value"], local_path, self.transfer_opts(conn))
            );
        } catch (e) {
            return errors.err_result(errors.make("remote", "download failed", string(e)));
        }
    }

    public fn upload_remote(self, conn: map, local_path: string, remote_path: string) -> map {
        let g = self.guard_engine();
        if not errors.is_ok_result(g) {
            return g;
        }
        let tr = self.target_for(conn, remote_path);
        if not errors.is_ok_result(tr) {
            return tr;
        }
        try {
            return self.wrap_op(
                "upload",
                ns.ft_upload(tr["value"], local_path, self.transfer_opts(conn))
            );
        } catch (e) {
            return errors.err_result(errors.make("remote", "upload failed", string(e)));
        }
    }

    /// Rename/move a remote entry via netstack 0.2.0 native `ft_rename`
    /// (supports FTP/FTPS RNFR/RNTO and SFTP rename).
    public fn rename_remote(self, conn: map, old_path: string, new_path: string) -> map {
        let g = self.guard_engine();
        if not errors.is_ok_result(g) {
            return g;
        }
        if old_path.contains("\r") or old_path.contains("\n") or new_path.contains("\r") or new_path.contains("\n") {
            return errors.err_result(
                errors.make("remote", "rename failed", "path contains a control character")
            );
        }
        let tr = self.target_for(conn, old_path);
        if not errors.is_ok_result(tr) {
            return tr;
        }
        try {
            return self.wrap_op(
                "rename",
                ns.ft_rename(tr["value"], new_path, self.transfer_opts(conn))
            );
        } catch (e) {
            return errors.err_result(errors.make("remote", "rename failed", string(e)));
        }
    }

    fn wrap_op(self, op_name: string, res) -> map {
        let _ = self;
        // netstack ft_* return builtin Results; convert to studio results.
        if res.is_err() {
            return errors.err_result(
                errors.make("remote", op_name + " failed", string(res.unwrap_err()))
            );
        }
        return errors.ok_result(res.unwrap());
    }

    // ------------------------------------------------------------------
    // Local filesystem operations
    // ------------------------------------------------------------------

    public fn list_local(self, dir: string) -> map {
        if not self.has_native_fs() {
            let d = entry_model.normalize_path(dir);
            let t = self.vfs_tree();
            if not t.has(d) or t[d]["is_dir"] != true {
                d = "/";
            }
            let out = [];
            for (k, node) in t {
                let kp = string(k);
                if kp == d {
                    continue;
                }
                if entry_model.parent_path(kp) == d {
                    let nm = entry_model.base_name(kp);
                    let is_d = node["is_dir"] == true;
                    let sz = if is_d {
                        0 } else {
                        len(string(node["content"]))
                    };
                    out.push(entry_model.make_entry(nm, is_d, sz, kp, 0));
                }
            }
            return errors.ok_result(entry_model.sort_entries(out));
        }
        let ld = list_dir(dir);
        if ld.is_err() {
            return errors.err_result(
                errors.make("local", "cannot read directory", ld.unwrap_err())
            );
        }
        let out = [];
        for name in ld.unwrap() {
            out.push(entry_model.from_local(string(name), dir));
        }
        return errors.ok_result(entry_model.sort_entries(out));
    }

    public fn local_mkdir(self, dir: string) -> map {
        if not self.has_native_fs() {
            let p = entry_model.normalize_path(dir);
            let t = self.vfs_tree();
            if t.has(p) {
                return errors.err_result(
                    errors.make("local", "an item with that name already exists")
                );
            }
            t[p] = {
                "is_dir": true, "content": ""
            };
            self.repo.save_vfs(t);
            return errors.ok_result({
                "op": "mkdir", "path": p
            });
        }
        let r = dir_create(dir);
        if r.is_err() {
            return errors.err_result(errors.make("local", "mkdir failed", r.unwrap_err()));
        }
        return errors.ok_result({
            "op": "mkdir", "path": dir
        });
    }

    public fn local_delete(self, path: string) -> map {
        if not self.has_native_fs() {
            let p = entry_model.normalize_path(path);
            if p == "/" {
                return errors.err_result(errors.make("local", "cannot delete root folder"));
            }
            let t = self.vfs_tree();
            let next = {
            };
            for (k, v) in t {
                let ks = string(k);
                if ks == p or ks.starts_with(p + "/") {
                    continue;
                }
                next[ks] = v;
            }
            self.repo.save_vfs(next);
            return errors.ok_result({
                "op": "delete", "path": p
            });
        }
        if is_dir(path) {
            let r = self.remove_dir_recursive(path);
            if not errors.is_ok_result(r) {
                return r;
            }
            return errors.ok_result({
                "op": "delete", "path": path
            });
        }
        let r = file_delete(path);
        if r.is_err() {
            return errors.err_result(
                errors.make("local", "delete file failed", r.unwrap_err())
            );
        }
        return errors.ok_result({
            "op": "delete", "path": path
        });
    }

    fn remove_dir_recursive(self, dir: string) -> map {
        let ld = list_dir(dir);
        if ld.is_ok() {
            for child in ld.unwrap() {
                let p = entry_model.join_path(dir, string(child));
                if is_dir(p) {
                    let sub = self.remove_dir_recursive(p);
                    if not errors.is_ok_result(sub) {
                        return sub;
                    }
                } else {
                    let dr = file_delete(p);
                    if dr.is_err() {
                        return errors.err_result(
                            errors.make("local", "delete child failed", dr.unwrap_err())
                        );
                    }
                }
            }
        }
        let r = dir_remove(dir);
        if r.is_err() {
            return errors.err_result(
                errors.make("local", "delete folder failed", r.unwrap_err())
            );
        }
        return errors.ok_result({
            "op": "delete", "path": dir
        });
    }

    /// Atomic rename/move for both files and folders via native rename().
    public fn local_rename(self, old_path: string, new_path: string) -> map {
        if not self.has_native_fs() {
            let op = entry_model.normalize_path(old_path);
            let np = entry_model.normalize_path(new_path);
            let t = self.vfs_tree();
            if not t.has(op) {
                return errors.err_result(errors.make("local", "item not found"));
            }
            if t.has(np) {
                return errors.err_result(
                    errors.make("local", "an item with that name already exists")
                );
            }
            let next = {
            };
            for (k, v) in t {
                let ks = string(k);
                if ks == op {
                    next[np] = v;
                } elif ks.starts_with(op + "/") {
                    next[np + ks.slice(len(op), len(ks))] = v;
                } else {
                    next[ks] = v;
                }
            }
            self.repo.save_vfs(next);
            return errors.ok_result({
                "op": "rename", "from": op, "to": np
            });
        }
        if old_path == new_path {
            return errors.err_result(
                errors.make("local", "the new name is the same as the current name")
            );
        }
        if file_exists(new_path) or is_dir(new_path) {
            return errors.err_result(
                errors.make("local", "an item with that name already exists")
            );
        }
        let rr = rename(old_path, new_path);
        if rr.is_err() {
            // Cross-volume fallback for files: copy + delete.
            if not is_dir(old_path) {
                let cr = copy_file(old_path, new_path);
                if cr.is_err() {
                    return errors.err_result(
                        errors.make("local", "rename failed", cr.unwrap_err())
                    );
                }
                let dr = file_delete(old_path);
                if dr.is_err() {
                    return errors.err_result(
                        errors.make(
                            "local",
                            "copy created, but the original could not be removed",
                            dr.unwrap_err()
                        )
                    );
                }
                return errors.ok_result({
                    "op": "rename", "from": old_path, "to": new_path
                });
            }
            return errors.err_result(
                errors.make("local", "rename failed", rr.unwrap_err())
            );
        }
        return errors.ok_result({
            "op": "rename", "from": old_path, "to": new_path
        });
    }

    fn unique_dest_path(self, dest_dir: string, base: string) -> string {
        let _ = self;
        let cand = entry_model.join_path(dest_dir, base);
        if not file_exists(cand) and not is_dir(cand) {
            return cand;
        }
        let n = 1;
        while n <= 999 {
            let prefix = if n == 1 {
                "Copy of " } else {
                "Copy (" + string(n) + ") of "
            };
            let alt = entry_model.join_path(dest_dir, prefix + base);
            if not file_exists(alt) and not is_dir(alt) {
                return alt;
            }
            n += 1;
        }
        return entry_model.join_path(dest_dir, "Copy_" + base);
    }

    fn copy_dir_recursive(self, src: string, dst: string) -> map {
        let mk = dir_create(dst);
        if mk.is_err() {
            return errors.err_result(
                errors.make("local", "cannot create folder", mk.unwrap_err())
            );
        }
        let ld = list_dir(src);
        if ld.is_err() {
            return errors.err_result(
                errors.make("local", "cannot read source folder", ld.unwrap_err())
            );
        }
        for child in ld.unwrap() {
            let cname = string(child);
            let sp = entry_model.join_path(src, cname);
            let dp = entry_model.join_path(dst, cname);
            if is_dir(sp) {
                let sub = self.copy_dir_recursive(sp, dp);
                if not errors.is_ok_result(sub) {
                    return sub;
                }
            } else {
                let cr = copy_file(sp, dp);
                if cr.is_err() {
                    return errors.err_result(
                        errors.make("local", "copy file failed", cr.unwrap_err())
                    );
                }
            }
        }
        return errors.ok_result({
            "op": "copy", "from": src, "to": dst
        });
    }

    /// Paste a copied or cut file/folder into dest_dir.
    public fn local_paste(self, src_path: string, dest_dir: string, is_cut: bool) -> map {
        let src = entry_model.normalize_path(src_path);
        let ddir = entry_model.normalize_path(dest_dir);
        if not self.has_native_fs() {
            let t = self.vfs_tree();
            if not t.has(src) {
                return errors.err_result(errors.make("local", "source item no longer exists"));
            }
            let base = entry_model.base_name(src);
            if is_cut {
                return self.local_rename(src, entry_model.join_path(ddir, base));
            }
            let target = entry_model.join_path(ddir, base);
            if t.has(target) {
                target = entry_model.join_path(ddir, "Copy of " + base);
            }
            t[target] = t[src];
            self.repo.save_vfs(t);
            return errors.ok_result({
                "op": "copy", "from": src, "to": target
            });
        }
        if not file_exists(src) and not is_dir(src) {
            return errors.err_result(errors.make("local", "source item no longer exists"));
        }
        if is_dir(src) and (ddir == src or ddir.starts_with(src + "/")) {
            return errors.err_result(
                errors.make("local", "cannot paste a folder inside itself")
            );
        }
        let base = entry_model.base_name(src);
        if base == "" {
            return errors.err_result(errors.make("local", "invalid source path"));
        }
        if is_cut {
            let target = entry_model.join_path(ddir, base);
            if target == src {
                return errors.ok_result({
                    "op": "move", "from": src, "to": target
                });
            }
            return self.local_rename(src, target);
        }
        let target = self.unique_dest_path(ddir, base);
        if is_dir(src) {
            return self.copy_dir_recursive(src, target);
        }
        return self.local_copy(src, target);
    }

    public fn local_duplicate(self, src_path: string) -> map {
        let parent = entry_model.parent_path(src_path);
        return self.local_paste(src_path, parent, false);
    }

    public fn local_copy(self, old_path: string, new_path: string) -> map {
        let _ = self;
        let cr = copy_file(old_path, new_path);
        if cr.is_err() {
            return errors.err_result(errors.make("local", "copy failed", cr.unwrap_err()));
        }
        return errors.ok_result({
            "op": "copy", "from": old_path, "to": new_path
        });
    }

    /// Read an image file as a base64 data URI (capped at 12 MB; excludes SVG/HEIC).
    public fn read_image_data_url(self, path: string) -> map {
        let _ = self;
        let low = entry_model.base_name(path).lower();
        if low.ends_with(".svg") or low.ends_with(".heic") {
            return errors.err_result(
                errors.make("local", "format requires stream or system viewer")
            );
        }
        let sr = file_size(path);
        if sr.is_ok() and int(sr.unwrap()) > 12582912 {
            return errors.err_result(
                errors.make("local", "image is larger than 12 MB; open with system app instead")
            );
        }
        let br = read_bytes(path);
        if br.is_err() {
            return errors.err_result(
                errors.make("local", "cannot read image", br.unwrap_err())
            );
        }
        let b64 = base64_encode(br.unwrap());
        let mime = entry_model.image_mime(entry_model.base_name(path));
        return errors.ok_result("data:" + mime + ";base64," + b64);
    }

    /// Cached thumbnail data URI for images <= 512 KB (returns "" if larger or unsupported).
    public fn read_thumb_data_url(self, path: string) -> string {
        let low = entry_model.base_name(path).lower();
        if low.ends_with(".svg") or low.ends_with(".heic") {
            return "";
        }
        if entry_model.media_category(entry_model.base_name(path), false) != "image" {
            return "";
        }
        return string(self.cache.remember("thumb:" + path, cfg.CACHE_TTL_MS, ["thumbs"], () => {
            try {
                let sr = file_size(path);
                if sr.is_err() or int(sr.unwrap()) <= 0 or int(sr.unwrap()) > 524288 {
                    return "";
                }
                let br = read_bytes(path);
                if br.is_err() {
                    return "";
                }
                let mime = entry_model.image_mime(entry_model.base_name(path));
                if not mime.starts_with("image/") or mime == "image/svg+xml" {
                    return "";
                }
                return "data:" + mime + ";base64," + base64_encode(br.unwrap());
            } catch (_e) {
                return "";
            }
        }));
    }

    /// Read any binary file (PDF, audio, video) as base64 up to max_bytes for same-origin Blob mounting.
    public fn read_file_base64(self, path: string, max_bytes: int = 16777216) -> map {
        let _ = self;
        let sr = file_size(path);
        if sr.is_err() {
            return errors.err_result(
                errors.make("local", "cannot stat file", sr.unwrap_err())
            );
        }
        if int(sr.unwrap()) > max_bytes {
            return errors.err_result(errors.make("local", "file exceeds inline buffer limit"));
        }
        let br = read_bytes(path);
        if br.is_err() {
            return errors.err_result(
                errors.make("local", "cannot read file", br.unwrap_err())
            );
        }
        return errors.ok_result(base64_encode(br.unwrap()));
    }

    /// List entries inside a .zip archive.
    public fn list_zip(self, path: string) -> map {
        let _ = self;
        let br = read_bytes(path);
        if br.is_err() {
            return errors.err_result(
                errors.make("local", "cannot read archive", br.unwrap_err())
            );
        }
        let lr = zip_list(br.unwrap());
        if lr.is_err() {
            return errors.err_result(
                errors.make("local", "invalid zip archive", lr.unwrap_err())
            );
        }
        return errors.ok_result(lr.unwrap());
    }

    /// Extract a .zip archive safely into dest_dir (rejects path traversal entries).
    public fn extract_zip(self, zip_path: string, dest_dir: string) -> map {
        let _ = self;
        let br = read_bytes(zip_path);
        if br.is_err() {
            return errors.err_result(
                errors.make("local", "cannot read archive", br.unwrap_err())
            );
        }
        let zr = zip_read(br.unwrap());
        if zr.is_err() {
            return errors.err_result(
                errors.make("local", "invalid zip archive", zr.unwrap_err())
            );
        }
        let entries = zr.unwrap();
        let extracted = 0;
        let skipped = 0;
        for (raw_name, content) in entries {
            let ename = string(raw_name).replace("\\", "/");
            if ename == "" or ename.starts_with("/") or ename.contains("..") or ename.contains(":") {
                skipped += 1;
                continue;
            }
            if ename.ends_with("/") {
                let _ = dir_create(
                    entry_model.join_path(dest_dir, ename.slice(0, ename.len() - 1))
                );
                continue;
            }
            let out_p = entry_model.join_path(dest_dir, ename);
            let out_parent = entry_model.parent_path(out_p);
            if out_parent != "" and not is_dir(out_parent) {
                let _ = dir_create(out_parent);
            }
            let wr = write_bytes(out_p, content);
            if wr.is_err() {
                return errors.err_result(
                    errors.make("local", "extract failed for " + ename, wr.unwrap_err())
                );
            }
            extracted += 1;
        }
        return errors.ok_result({
            "extracted": extracted, "skipped": skipped, "dest": dest_dir
        });
    }

    /// Compress a single file into a .zip archive next to it.
    public fn create_zip_for_file(self, src_path: string, out_zip_path: string) -> map {
        let _ = self;
        if not is_file(src_path) {
            return errors.err_result(errors.make("local", "source file not found"));
        }
        let br = read_bytes(src_path);
        if br.is_err() {
            return errors.err_result(
                errors.make("local", "cannot read source file", br.unwrap_err())
            );
        }
        let zname = entry_model.base_name(src_path);
        let zbytes = null;
        try {
            zbytes = zip_create([{
                "name": zname, "data": br.unwrap()
            }
            ]);
        } catch (e) {
            return errors.err_result(errors.make("local", "zip failed", string(e)));
        }
        let wr = write_bytes(out_zip_path, zbytes);
        if wr.is_err() {
            return errors.err_result(
                errors.make("local", "cannot write zip file", wr.unwrap_err())
            );
        }
        return errors.ok_result({
            "path": out_zip_path, "name": entry_model.base_name(out_zip_path)
        });
    }

    /// Launch any local file or folder directly in the operating system's default app.
    public fn open_with_system(self, path: string) -> map {
        if not self.has_native_fs() {
            return errors.err_result(
                errors.make("local", "system open requires native desktop or mobile app")
            );
        }
        let p = entry_model.normalize_path(path);
        if p == "" or (not file_exists(p) and not is_dir(p)) {
            return errors.err_result(errors.make("local", "file not found: " + p));
        }
        let spec = self.system_open_spec(p);
        let cmd = string(spec["cmd"]);
        let args = spec["args"];
        let opts = spec["opts"];
        let sr = spawn_process(cmd, args, opts);
        if sr.is_err() {
            return errors.err_result(
                errors.make("local", "cannot launch system app", string(sr.unwrap_err()))
            );
        }
        return errors.ok_result({
            "op": "open_system", "path": p, "cmd": cmd
        });
    }

    public fn system_open_spec(self, raw_path: string) -> map {
        let _ = self;
        let p = entry_model.normalize_path(raw_path);
        let is_win = false;
        try {
            let os_opt = env("OS");
            if string(os_opt).lower().contains("windows") {
                is_win = true;
            }
        } catch (_e) {
            let _ = _e;
        }
        if p.len() >= 2 and p.slice(1, 2) == ":" {
            is_win = true;
        }
        if is_win {
            let winp = p.replace("/", "\\");
            return {
                "cmd": "powershell",
                "args": [
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "Start-Process -FilePath $env:FMSP_TARGET",
                ],
                "opts": {
                    "hidden": true,
                    "detached": true,
                    "env": {
                        "FMSP_TARGET": winp
                    }
                    ,
                }
                ,
            };
        }
        let open_cmd = if is_dir("/System/Library") {
            "open" } else {
            "xdg-open"
        };
        return {
            "cmd": open_cmd,
            "args": [p],
            "opts": {
                "hidden": true,
                "detached": true,
            }
            ,
        };
    }

    /// Return the OS Pictures directory on Windows/macOS/Linux if available.
    public fn pictures_dir(self) -> string {
        if not self.has_native_fs() {
            return "";
        }
        let home = "";
        try {
            let up = env("USERPROFILE");
            if up.is_some() and string(up.unwrap()).trim() != "" {
                home = entry_model.normalize_path(string(up.unwrap()).trim());
            }
        } catch (_e) {
            let _ = _e;
        }
        if home == "" {
            try {
                let h = env("HOME");
                if h.is_some() and string(h.unwrap()).trim() != "" {
                    home = entry_model.normalize_path(string(h.unwrap()).trim());
                }
            } catch (_e) {
                let _ = _e;
            }
        }
        if home == "" {
            return "";
        }
        let pic = entry_model.join_path(home, "Pictures");
        if is_dir(pic) {
            return pic;
        }
        return "";
    }

    /// Build the OS command specification to reveal/select a file in Explorer or Finder.
    public fn reveal_spec(self, raw_path: string) -> map {
        let _ = self;
        let p = entry_model.normalize_path(raw_path);
        let is_win = false;
        try {
            let os_opt = env("OS");
            if string(os_opt).lower().contains("windows") {
                is_win = true;
            }
        } catch (_e) {
            let _ = _e;
        }
        if p.len() >= 2 and p.slice(1, 2) == ":" {
            is_win = true;
        }
        if is_win {
            let winp = p.replace("/", "\\");
            return {
                "cmd": "explorer.exe",
                "args": ["/select," + winp],
                "opts": {
                    "hidden": false,
                    "detached": true,
                }
                ,
            };
        }
        if is_dir("/System/Library") {
            return {
                "cmd": "open",
                "args": ["-R", p],
                "opts": {
                    "hidden": true,
                    "detached": true,
                }
                ,
            };
        }
        let target = if is_dir(p) {
            p } else {
            entry_model.parent_path(p)
        };
        return {
            "cmd": "xdg-open",
            "args": [target],
            "opts": {
                "hidden": true,
                "detached": true,
            }
            ,
        };
    }

    /// Reveal and highlight a file or folder in Windows Explorer / macOS Finder.
    public fn reveal_in_file_manager(self, path: string) -> map {
        if not self.has_native_fs() {
            return errors.err_result(
                errors.make("local", "reveal requires native desktop app")
            );
        }
        let p = entry_model.normalize_path(path);
        if p == "" or (not file_exists(p) and not is_dir(p)) {
            return errors.err_result(errors.make("local", "file not found: " + p));
        }
        let spec = self.reveal_spec(p);
        let sr = spawn_process(string(spec["cmd"]), spec["args"], spec["opts"]);
        if sr.is_err() {
            return errors.err_result(
                errors.make("local", "cannot reveal item", string(sr.unwrap_err()))
            );
        }
        return errors.ok_result({
            "op": "reveal", "path": p, "cmd": string(spec["cmd"])
        });
    }

    /// Single-pass OS + all-drives scanner populating all 5 categories
    /// (folders, images, videos, audio, docs) plus exact counts in one walk.
    public fn scan_os_categories(
        self,
        max_per_cat: int = 500,
        force: bool = false
    ) -> map {
        if not self.has_native_fs() {
            return {
                "folders": 0, "images": 0, "videos": 0, "audio": 0, "docs": 0, "total": 0
            };
        }
        if not force {
            let cached_c = self.cache.get("os_cat_counts");
            if cached_c != null and type_of(cached_c) == "map" {
                return cached_c;
            }
        }
        let skip_dirs = {
            "node_modules": true,
            ".git": true,
            "target": true,
            ".build": true,
            "build": true,
            "dist": true,
            "venv": true,
            ".venv": true,
            "__pycache__": true,
            "appdata": true,
            "library": true,
            "$recycle.bin": true,
            "system volume information": true,
            ".cache": true,
            "cache": true,
            "windows": true,
            "program files": true,
            "program files (x86)": true,
            "programdata": true,
            "recovery": true,
            "perflogs": true,
            "msocache": true,
            "intel": true,
            "amd": true,
            "nvidia": true,
            "system": true,
            "applications": true,
            "usr": true,
            "bin": true,
            "sbin": true,
            "var": true,
            "dev": true,
            "proc": true,
            "sys": true,
            "private": true,
        };
        let queue = [];
        let seen_dirs = {
        };
        let seen_items = {
        };
        for pl in self.system_places() {
            let pp = entry_model.normalize_path(string(pl["path"]));
            let plk = pp.lower();
            if pp != "" and is_dir(pp) and not seen_dirs.has(plk) {
                seen_dirs[plk] = true;
                queue.push({
                    "dir": pp, "depth": 0
                });
            }
        }
        for drv in self.all_os_drives() {
            let dp = entry_model.normalize_path(string(drv["path"]));
            let dlk = dp.lower();
            if dp != "" and is_dir(dp) and not seen_dirs.has(dlk) {
                seen_dirs[dlk] = true;
                queue.push({
                    "dir": dp, "depth": 0
                });
            }
        }
        let folders_list = [];
        let images_list = [];
        let videos_list = [];
        let audio_list = [];
        let docs_list = [];
        let folders_n = 0;
        let images_n = 0;
        let videos_n = 0;
        let audio_n = 0;
        let docs_n = 0;
        let total_n = 0;
        let qi = 0;
        let max_dirs = 600;
        let dirs_visited = 0;
        while qi < queue.len() and dirs_visited < max_dirs {
            let cur = queue[qi];
            qi += 1;
            let dir = string(cur["dir"]);
            let depth = int(cur["depth"]);
            dirs_visited += 1;
            let lr = list_dir(dir);
            if lr.is_err() {
                continue;
            }
            for raw in lr.unwrap() {
                let name = string(raw);
                if name == "" or name.starts_with(".") {
                    continue;
                }
                let full = entry_model.join_path(dir, name);
                let lk = full.lower();
                if seen_items.has(lk) {
                    continue;
                }
                let is_d = is_dir(full);
                if is_d {
                    let lname = name.lower();
                    if skip_dirs.has(lname) {
                        continue;
                    }
                    seen_items[lk] = true;
                    folders_n += 1;
                    total_n += 1;
                    if folders_list.len() < max_per_cat {
                        let mt = 0;
                        let mr = file_mtime(full);
                        if mr.is_ok() {
                            mt = int(mr.unwrap());
                        }
                        folders_list.push(entry_model.make_entry(name, true, 0, full, mt));
                    }
                    if depth < 3 and not seen_dirs.has(lk) {
                        seen_dirs[lk] = true;
                        queue.push({
                            "dir": full, "depth": depth + 1
                        });
                    }
                } else {
                    seen_items[lk] = true;
                    total_n += 1;
                    let mc = entry_model.media_category(name, false);
                    if mc == "image" {
                        images_n += 1;
                        if images_list.len() < max_per_cat {
                            let sz = 0;
                            let sr = file_size(full);
                            if sr.is_ok() {
                                sz = int(sr.unwrap());
                            }
                            let mt = 0;
                            let mr = file_mtime(full);
                            if mr.is_ok() {
                                mt = int(mr.unwrap());
                            }
                            images_list.push(entry_model.make_entry(name, false, sz, full, mt));
                        }
                    } elif mc == "video" {
                        videos_n += 1;
                        if videos_list.len() < max_per_cat {
                            let sz = 0;
                            let sr = file_size(full);
                            if sr.is_ok() {
                                sz = int(sr.unwrap());
                            }
                            let mt = 0;
                            let mr = file_mtime(full);
                            if mr.is_ok() {
                                mt = int(mr.unwrap());
                            }
                            videos_list.push(entry_model.make_entry(name, false, sz, full, mt));
                        }
                    } elif mc == "audio" {
                        audio_n += 1;
                        if audio_list.len() < max_per_cat {
                            let sz = 0;
                            let sr = file_size(full);
                            if sr.is_ok() {
                                sz = int(sr.unwrap());
                            }
                            let mt = 0;
                            let mr = file_mtime(full);
                            if mr.is_ok() {
                                mt = int(mr.unwrap());
                            }
                            audio_list.push(entry_model.make_entry(name, false, sz, full, mt));
                        }
                    } elif mc == "doc" {
                        docs_n += 1;
                        if docs_list.len() < max_per_cat {
                            let sz = 0;
                            let sr = file_size(full);
                            if sr.is_ok() {
                                sz = int(sr.unwrap());
                            }
                            let mt = 0;
                            let mr = file_mtime(full);
                            if mr.is_ok() {
                                mt = int(mr.unwrap());
                            }
                            docs_list.push(entry_model.make_entry(name, false, sz, full, mt));
                        }
                    }
                }
            }
        }
        let counts = {
            "folders": folders_n,
            "images": images_n,
            "videos": videos_n,
            "audio": audio_n,
            "docs": docs_n,
            "total": total_n,
        };
        self.cache.set("os_cat:folders", folders_list);
        self.cache.set("os_cat:images", images_list);
        self.cache.set("os_cat:videos", videos_list);
        self.cache.set("os_cat:audio", audio_list);
        self.cache.set("os_cat:docs", docs_list);
        self.cache.set("os_cat_counts", counts);
        return counts;
    }

    public fn os_category_counts(self) -> map {
        let c = self.cache.get("os_cat_counts");
        if c != null and type_of(c) == "map" {
            return c;
        }
        return {
        };
    }

    /// Scan all desktop OS user libraries & mounted drives for a category:
    /// folders | images | videos | audio | docs.
    public fn list_os_by_category(
        self,
        category: string,
        max_items: int = 500,
        force: bool = false
    ) -> list {
        if not self.has_native_fs() {
            return [];
        }
        let _ = self.scan_os_categories(max_items, force);
        let ckey = "os_cat:" + category;
        let cached = self.cache.get(ckey);
        if cached != null and type_of(cached) == "list" {
            return cached;
        }
        return [];
    }

    /// Detailed metadata for the Properties dialog / Document Inspector.
    public fn file_properties(self, path: string) -> map {
        let p = entry_model.normalize_path(path);
        let name = entry_model.base_name(p);
        if not self.has_native_fs() {
            let t = self.vfs_tree();
            let is_d = t.has(p) and t[p]["is_dir"] == true;
            let sz = if not is_d and t.has(p) {
                len(string(t[p]["content"])) } else {
                0
            };
            let kind = entry_model.kind_of(name, is_d);
            return {
                "name": name,
                "path": p,
                "is_dir": is_d,
                "type": string(kind["type"]),
                "glyph": string(kind["glyph"]),
                "size": sz,
                "size_label": if is_d {
                    "Folder" } else {
                    entry_model.format_size(sz)
                }
                ,
                "modified_label": "On device",
                "item_count": -1,
            };
        }
        let is_d = is_dir(p);
        let size_v = 0;
        let mtime_v = 0;
        let items_n = -1;
        if is_d {
            try {
                let ld = list_dir(p);
                if ld.is_ok() {
                    items_n = ld.unwrap().len();
                }
            } catch (_e) {
                let _ = _e;
            }
        } else {
            try {
                let sr = file_size(p);
                if sr.is_ok() {
                    size_v = int(sr.unwrap());
                }
            } catch (_e) {
                let _ = _e;
            }
        }
        try {
            let mr = file_mtime(p);
            if mr.is_ok() {
                mtime_v = int(mr.unwrap());
            }
        } catch (_e) {
            let _ = _e;
        }
        let kind = entry_model.kind_of(name, is_d);
        let size_lbl = entry_model.format_size(size_v);
        if is_d {
            if items_n >= 0 {
                size_lbl = string(items_n) + " items";
            } else {
                size_lbl = "Folder";
            }
        }
        let mod_lbl = "—";
        if mtime_v > 0 {
            mod_lbl = entry_model.format_epoch(mtime_v);
        }
        return {
            "name": name,
            "path": p,
            "is_dir": is_d,
            "type": string(kind["type"]),
            "glyph": string(kind["glyph"]),
            "size": size_v,
            "size_label": size_lbl,
            "modified_label": mod_lbl,
            "item_count": items_n,
        };
    }

    /// Discover standard user folders (including OneDrive-redirected Desktop/Documents/Pictures)
    /// & Windows drives (on Web/WASM returns Virtual Documents places).
    /// Return all mounted OS drives (C:..Z: on Windows, /Volumes/* on macOS).
    public fn all_os_drives(self) -> list {
        if not self.has_native_fs() {
            return [];
        }
        let out = [];
        let letters = ["C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z"];
        for ch in letters {
            let drv = ch + ":/";
            if is_dir(drv) {
                out.push({
                    "label": "Local Disk (" + ch + ":)", "icon": "💾", "path": drv
                });
            }
        }
        if is_dir("/Volumes") {
            let vr = list_dir("/Volumes");
            if vr.is_ok() {
                for vname in vr.unwrap() {
                    let vn = string(vname);
                    if vn != "" and not vn.starts_with(".") {
                        let vp = "/Volumes/" + vn;
                        if is_dir(vp) {
                            out.push({
                                "label": vn, "icon": "💾", "path": vp
                            });
                        }
                    }
                }
            }
        }
        return out;
    }

    public fn system_places(self) -> list {
        if not self.has_native_fs() {
            return [
            {
                "label": "My Files", "icon": "📁", "path": "/"
            }
            ,
            {
                "label": "Documents", "icon": "📄", "path": "/Documents"
            }
            ,
            {
                "label": "Downloads", "icon": "⬇️", "path": "/Downloads"
            }
            ,
            {
                "label": "Notes", "icon": "📝", "path": "/Notes"
            }
            ,
            ];
        }
        let places = [];
        let seen = {
        };
        let dl = entry_model.normalize_path(cfg.downloads_dir());
        places.push({
            "label": "App Files", "icon": "📥", "path": dl
        });
        seen[dl.lower()] = true;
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
            if home != "" and is_dir(home) {
                let od_opt = env("OneDrive");
                let od = "";
                if string(od_opt) != "none" {
                    od = entry_model.normalize_path(string(od_opt.unwrap()));
                } elif is_dir(home + "/OneDrive") {
                    od = home + "/OneDrive";
                }
                let desktop_p = if od != "" and is_dir(od + "/Desktop") {
                    od + "/Desktop" } else {
                    home + "/Desktop"
                };
                let docs_p = if od != "" and is_dir(od + "/Documents") {
                    od + "/Documents" } else {
                    home + "/Documents"
                };
                let pics_p = if od != "" and is_dir(od + "/Pictures") {
                    od + "/Pictures" } else {
                    home + "/Pictures"
                };
                let cand = [
                ["Downloads", "⬇️", home + "/Downloads"],
                ["Desktop", "🖥️", desktop_p],
                ["Documents", "📄", docs_p],
                ["Pictures", "🖼", pics_p],
                ["Videos", "🎬", home + "/Videos"],
                ["Music", "🎵", home + "/Music"],
                ["Home", "🏠", home],
                ];
                for c in cand {
                    let cp = entry_model.normalize_path(string(c[2]));
                    let lk = cp.lower();
                    if is_dir(cp) and not seen.has(lk) {
                        seen[lk] = true;
                        places.push({
                            "label": string(c[0]), "icon": string(c[1]), "path": cp
                        });
                    }
                }
            }
            for drv in self.all_os_drives() {
                let dp = entry_model.normalize_path(string(drv["path"]));
                let lk = dp.lower();
                if is_dir(dp) and not seen.has(lk) {
                    seen[lk] = true;
                    places.push(drv);
                }
            }
        } catch (_e) {
            let _ = _e;
        }
        return places;
    }

    // ------------------------------------------------------------------
    // Favorites & Recent files (persisted via repo)
    // ------------------------------------------------------------------

    public fn favorites(self) -> list {
        return self.repo.list_favorites();
    }

    public fn toggle_favorite(self, path: string) -> bool {
        let norm = entry_model.normalize_path(path);
        let cur = self.repo.list_favorites();
        let next = [];
        let found = false;
        for f in cur {
            if string(f) == norm {
                found = true;
            } else {
                next.push(string(f));
            }
        }
        if not found {
            next.push(norm);
        }
        self.repo.save_favorites(next);
        return not found;
    }

    public fn recent_files(self) -> list {
        return self.repo.list_recents();
    }

    public fn record_recent(self, path: string) {
        let norm = entry_model.normalize_path(path);
        let cur = self.repo.list_recents();
        let next = [norm];
        for r in cur {
            let s = string(r);
            if s != norm and next.len() < 8 {
                next.push(s);
            }
        }
        self.repo.save_recents(next);
    }

    public fn create_text_file(self, path: string) -> map {
        if not self.has_native_fs() {
            let p = entry_model.normalize_path(path);
            let t = self.vfs_tree();
            if t.has(p) {
                return errors.err_result(
                    errors.make("local", "an item with that name already exists")
                );
            }
            t[p] = {
                "is_dir": false, "content": ""
            };
            self.repo.save_vfs(t);
            return errors.ok_result({
                "op": "create", "path": p
            });
        }
        if file_exists(path) or is_dir(path) {
            return errors.err_result(
                errors.make("local", "an item with that name already exists")
            );
        }
        let r = write_file(path, "");
        if r.is_err() {
            return errors.err_result(
                errors.make("local", "cannot create file", r.unwrap_err())
            );
        }
        return errors.ok_result({
            "op": "create", "path": path
        });
    }

    public fn read_text(self, path: string) -> map {
        if not self.has_native_fs() {
            let p = entry_model.normalize_path(path);
            let t = self.vfs_tree();
            if not t.has(p) or t[p]["is_dir"] == true {
                return errors.err_result(errors.make("local", "file not found"));
            }
            return errors.ok_result(string(t[p]["content"]));
        }
        let r = read_file(path);
        if r.is_err() {
            return errors.err_result(
                errors.make("local", "cannot open file", r.unwrap_err())
            );
        }
        return errors.ok_result(string(r.unwrap()));
    }

    public fn write_text(self, path: string, content: string) -> map {
        if not self.has_native_fs() {
            let p = entry_model.normalize_path(path);
            let t = self.vfs_tree();
            t[p] = {
                "is_dir": false, "content": content
            };
            self.repo.save_vfs(t);
            return errors.ok_result({
                "op": "save", "path": p
            });
        }
        let r = write_file(path, content);
        if r.is_err() {
            return errors.err_result(
                errors.make("local", "cannot save file", r.unwrap_err())
            );
        }
        return errors.ok_result({
            "op": "save", "path": path
        });
    }

    // ------------------------------------------------------------------
    // Housekeeping
    // ------------------------------------------------------------------

    /// Ensure the storage/downloads dirs exist; safe to call on every boot.
    public fn ensure_dirs(self) -> bool {
        let _ = self;
        let dr = dir_create(cfg.data_dir());
        let dd = dir_create(cfg.downloads_dir());
        return dr.is_ok() and dd.is_ok();
    }

    public fn reset_connections(self) -> list {
        self.repo.reset_store();
        self.cache.invalidate_tag("conns");
        bus.emit("conns:changed", {
            "action": "reset"
        });
        return self.all_connections();
    }
}
