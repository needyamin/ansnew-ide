// cli/DevWeb.mt
// Built-in pure-Spid3r HTTP dev server with file watcher for `studio dev --target web`.

import "Fs" as fs;

fn mime_for(path: string) -> string {
    let ext = fs.file_ext(path);
    if ext == "html" or ext == "htm" {
        return "text/html; charset=utf-8";
    }
    if ext == "js" or ext == "mjs" {
        return "application/javascript; charset=utf-8";
    }
    if ext == "wasm" {
        return "application/wasm";
    }
    if ext == "css" {
        return "text/css; charset=utf-8";
    }
    if ext == "json" {
        return "application/json; charset=utf-8";
    }
    if ext == "svg" {
        return "image/svg+xml";
    }
    if ext == "png" {
        return "image/png";
    }
    if ext == "jpg" or ext == "jpeg" {
        return "image/jpeg";
    }
    if ext == "mt" {
        return "text/plain; charset=utf-8";
    }
    return "application/octet-stream";
}

fn parse_req_path(raw: string) -> string {
    let lines = raw.split("\n");
    if lines.len() == 0 {
        return "index.html";
    }
    let first = string(lines[0]).trim();
    let parts = first.split(" ");
    if parts.len() < 2 {
        return "index.html";
    }
    let target = string(parts[1]).trim();
    let q = fs.str_find_from(target, "?", 0);
    if q >= 0 {
        target = target.slice(0, q);
    }
    if target == "" or target == "/" {
        return "index.html";
    }
    while target.starts_with("/") {
        target = target.slice(1, target.len());
    }
    if target == "" {
        return "index.html";
    }
    if target.contains("..") or target.contains("\\") {
        return "";
    }
    return target;
}

/// Exact UTF-8 byte length of a string for HTTP Content-Length headers.
public fn utf8_byte_len(s: string) -> int {
    let n = s.len();
    let total = n;
    let i = 0;
    while i < n {
        let cp = ord(s[i]);
        if cp >= 128 {
            if cp < 2048 {
                total += 1;
            } elif cp < 65536 {
                total += 2;
            } else {
                total += 3;
            }
        }
        i += 1;
    }
    return total;
}

fn send_not_found(conn) {
    let body = "404 Not Found";
    let hdr = "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: "
    + string(utf8_byte_len(body)) + "\r\nConnection: close\r\n\r\n";
    tcp_write(conn, hdr + body);
    tcp_close(conn);
}

const LIVERELOAD_JS = r#"(function(){
  var ver = null;
  function poll() {
    fetch('/__studio_reload', { cache: 'no-store' }).then(function(r) {
      return r.ok ? r.json() : null;
    }).then(function(d) {
      if (!d || typeof d.version !== 'string') { return; }
      if (ver === null) { ver = d.version; }
      else if (d.version !== ver) { location.reload(); }
    }).catch(function() {});
  }
  poll();
  setInterval(poll, 700);
})();
"#

;

/// Read the current dev live-reload build token stored in web_dir (A-23).
public fn read_reload_version(web_dir: string) -> string {
    let r = read_file(fs.join_dir(web_dir, ".__studio_dev_ver"));
    if r.is_ok() {
        let v = string(r.unwrap()).trim();
        if v != "" {
            return v;
        }
    }
    return "0";
}

/// Write a new dev live-reload build token into web_dir (A-23).
public fn write_reload_version(web_dir: string, ver: string) -> bool {
    return fs.write_checked(fs.join_dir(web_dir, ".__studio_dev_ver"), ver);
}

/// Inject the dev-only live-reload script tag into served index.html (A-23).
public fn inject_livereload_html(html: string) -> string {
    let tag = "<script src=\"/__studio_livereload.js\"></script>";
    if html.contains("/__studio_livereload.js") {
        return html;
    }
    if html.contains("</body>") {
        return html.replace("</body>", tag + "\n</body>");
    }
    return html + "\n" + tag;
}

fn send_text_ok(conn, mime: string, body: string) {
    let hdr = "HTTP/1.1 200 OK\r\nContent-Type: " + mime
    + "\r\nCache-Control: no-store\r\nContent-Length: " + string(utf8_byte_len(body))
    + "\r\nConnection: close\r\n\r\n";
    tcp_write(conn, hdr + body);
    tcp_close(conn);
}

fn handle_conn(conn, web_dir: string) {
    let req_r = tcp_read(conn, 4096);
    if req_r.is_err() {
        tcp_close(conn);
        return;
    }
    let req_txt = string(req_r.unwrap());
    if req_txt.trim() == "" {
        tcp_close(conn);
        return;
    }
    let rel = parse_req_path(req_txt);
    if rel == "" {
        send_not_found(conn);
        return;
    }
    if rel == "__studio_reload" {
        let ver = read_reload_version(web_dir);
        send_text_ok(conn, "application/json; charset=utf-8", json_write({
            "version": ver
        }));
        return;
    }
    if rel == "__studio_livereload.js" {
        send_text_ok(conn, "application/javascript; charset=utf-8", LIVERELOAD_JS);
        return;
    }
    let fpath = fs.join_dir(web_dir, rel);
    if not is_file(fpath) {
        println("[http] 404 /" + rel);
        send_not_found(conn);
        return;
    }
    if rel == "index.html" {
        let tr = read_file(fpath);
        if tr.is_err() {
            send_not_found(conn);
            return;
        }
        let html_out = inject_livereload_html(string(tr.unwrap()));
        send_text_ok(conn, "text/html; charset=utf-8", html_out);
        println("[http] 200 /" + rel);
        return;
    }
    let br = read_bytes(fpath);
    if br.is_err() {
        send_not_found(conn);
        return;
    }
    let raw = br.unwrap();
    let hdr = "HTTP/1.1 200 OK\r\nContent-Type: " + mime_for(fpath)
    + "\r\nCache-Control: no-store\r\nContent-Length: " + string(raw.len())
    + "\r\nConnection: close\r\n\r\n";
    tcp_write(conn, hdr);
    tcp_write_bytes(conn, raw);
    tcp_close(conn);
    println("[http] 200 /" + rel);
}

public fn cmd_dev_web(
    appdir: string,
    host: string,
    port: string,
    once: bool,
    rebuild_fn
) -> int {
    let rc = rebuild_fn();
    if rc != 0 {
        return rc;
    }
    let clean_dir = fs.trim_slash(appdir);
    let web_dir = fs.join_dir(clean_dir, "build/web");
    let _init_ver = write_reload_version(web_dir, "1");
    let bind_host = host.trim();
    if bind_host == "" {
        bind_host = "127.0.0.1";
    }
    let p = port.trim();
    if p == "" {
        p = "8080";
    }
    let url_host = if bind_host == "0.0.0.0" {
        "127.0.0.1"
    } else {
        bind_host
    };
    if once {
        if not (
            file_exists(fs.join_dir(web_dir, "index.html")) and file_exists(fs.join_dir(web_dir, "spid3r.wasm")) and file_exists(fs.join_dir(web_dir, "wasmworker.js"))
        ) {
            println("error: web build outputs missing in " + web_dir);
            return 1;
        }
        println(
            "web dev ready -> http://" + url_host + ":" + p + "/index.html (bind " + bind_host + ", once)"
        );
        return 0;
    }

    let addr = bind_host + ":" + p;
    let lr = tcp_listen(addr);
    if lr.is_err() {
        println("error: failed to bind " + addr + ": " + string(lr.unwrap_err()));
        return 1;
    }
    let srv = lr.unwrap();
    println(
        "serving " + web_dir + " at http://" + addr + "/index.html (local: http://" + url_host + ":" + p + "/index.html; watching for changes)"
    );
    if bind_host == "0.0.0.0" {
        println(
            "LAN access enabled — open http://<your-pc-lan-ip>:" + p + "/index.html on your phone."
        );
    }

    let watch_web_dir = web_dir;
    spawn fn() {
        let sig = fs.source_signature(clean_dir);
        let rev = 1;
        while true {
            sleep_ms(500);
            let next_sig = fs.source_signature(clean_dir);
            if next_sig != sig {
                sig = next_sig;
                println("change detected — rebuilding web bundle...");
                let brc = rebuild_fn();
                if brc == 0 {
                    rev += 1;
                    let _wv = write_reload_version(watch_web_dir, string(rev));
                    println(
                        "rebuild complete — live-reload triggered (rev " + string(rev) + ")."
                    );
                }
            }
        }
    };

    while true {
        let ar = tcp_accept(srv);
        if ar.is_err() {
            break;
        }
        let c = ar.unwrap();
        let wd = web_dir;
        spawn fn() {
            handle_conn(c, wd);
        };
    }
    tcp_close(srv);
    return 0;
}
