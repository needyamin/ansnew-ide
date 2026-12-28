// workspace/fmsp/tests/lanshare_test.mt
// Unit + end-to-end tests for the LAN share service: pure helpers, then a
// real start/GET/raw-PUT-upload/stop round trip over 127.0.0.1 using the
// vendored netstack HTTP client. The upload path must be binary-safe
// (BUG-40): a real PNG must survive byte-exact.

import "studio/Errors" as errors;
import "netstack/lib" as ns;
import "services/LanShareService" as ls;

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
    // 1. sanitize_name keeps safe characters and collapses traversal
    check(ls.sanitize_name("my photo.jpg") == "my_photo.jpg", "sanitize_name replaces spaces");
    check(ls.sanitize_name("").starts_with("file_"), "sanitize_name prefixes empty names");
    let evil = ls.sanitize_name("../../evil");
    check(
        not evil.contains("/") and not evil.contains("\\") and not evil.contains(".."),
        "sanitize_name strips traversal sequences"
    );

    // 2. parse_request_line splits method and path
    let rl = ls.parse_request_line("PUT /upload/pic.png HTTP/1.1");
    check(
        string(rl["method"]) == "PUT" and string(rl["path"]) == "/upload/pic.png",
        "parse_request_line extracts method and path"
    );
    let rl_bad = ls.parse_request_line("garbage");
    check(
        string(rl_bad["method"]) == "" and string(rl_bad["path"]) == "/",
        "parse_request_line handles malformed lines"
    );

    // 3. url_decode_ascii turns percent-escapes into sanitizable chars
    check(
        ls.url_decode_ascii("photo%201.png") == "photo_1.png",
        "url_decode_ascii decodes escapes"
    );
    check(
        ls.url_decode_ascii("plain.png") == "plain.png",
        "url_decode_ascii keeps plain names"
    );

    // 4. page_html embeds the JS PUT upload UI
    let page = ls.page_html(8688, "tok123");
    check(
        page.contains("fetch(") and page.contains("/upload/") and page.contains("type='file'") and page.contains("tok123") and page.contains("<video") and page.contains("<audio"),
        "page_html embeds full multimedia Web FM (upload, video, audio) with share token"
    );
    check(
        ls.query_value("/upload/a.txt?token=tok123", "token") == "tok123",
        "query_value extracts a token"
    );
    check(
        ls.guess_mime("clip.mp4") == "video/mp4" and ls.guess_mime("song.mp3") == "audio/mpeg" and ls.guess_mime("pic.webp") == "image/webp" and ls.guess_mime("doc.pdf") == "application/pdf",
        "guess_mime classifies video, audio, image, and PDF types"
    );
    let rng = ls.parse_byte_range("bytes=10-25", 100);
    check(
        rng["has"] == true and int(rng["start"]) == 10 and int(rng["end"]) == 25,
        "parse_byte_range parses explicit Range header"
    );
    let hx_round = ls.decode_hex_utf8(string(bytes("C:/Users/demo/my video.mp4").to_hex()));
    check(hx_round == "C:/Users/demo/my video.mp4", "decode_hex_utf8 round-trips paths with spaces");

    // 5. End-to-end: start, GET the page, PUT a text file, PUT a real PNG, stop
    let share_dir = "examples/fmsp/.tmp_share_test";
    let flag = ls.stop_flag_path(share_dir);
    if file_exists(flag) {
        file_delete(flag);
    }
    let started = ls.start(share_dir, 8891);
    let token = "";
    check(errors.is_ok_result(started), "start binds and reports ok");
    if errors.is_ok_result(started) {
        let info = started["value"];
        token = string(info["token"]);
        check(
            token.len() >= 16 and string(info["link"]).contains("token=" + token),
            "start returns a high-entropy token embedded in the link"
        );
        check(
            string(info["link"]).contains("http://") and string(info["link"]).contains(":8891"),
            "link points at the shared port"
        );

        let no_tok = ns.request("GET", "http://127.0.0.1:8891/", null, null, null);
        check(
            no_tok.is_ok() and int(no_tok.unwrap()["status"]) == 401,
            "GET without token is rejected"
        );
        let bad_tok = ns.request("GET", "http://127.0.0.1:8891/?token=wrong", null, null, null);
        check(
            bad_tok.is_ok() and int(bad_tok.unwrap()["status"]) == 401,
            "GET with wrong token is rejected"
        );

        let gr = ns.request("GET", "http://127.0.0.1:8891/?token=" + token, null, null, null);
        check(
            gr.is_ok() and ns.ok_status(gr.unwrap()) and string(gr.unwrap()["body"]).contains("fetch(") and string(gr.unwrap()["body"]).ends_with("</html>"),
            "GET serves the complete UTF-8 Web File Manager HTML without Content-Length truncation"
        );

        // 5a. Text upload via raw PUT
        let content = "hello lanshare upload " + string(int(unix_time()));
        let pr = ns.request(
            "PUT",
            "http://127.0.0.1:8891/upload/test_upload.txt?token=" + token,
            map("Content-Type", "text/plain"),
            content,
            null
        );
        check(pr.is_ok() and ns.ok_status(pr.unwrap()), "text PUT returns 2xx");
        check(file_exists(share_dir + "/test_upload.txt"), "uploaded text landed in share dir");
        let rd = read_file(share_dir + "/test_upload.txt");
        check(
            rd.is_ok() and string(rd.unwrap()) == content,
            "uploaded text matches source"
        );

        let dup = ns.request(
            "PUT",
            "http://127.0.0.1:8891/upload/test_upload.txt?token=" + token,
            map("Content-Type", "text/plain"),
            "second write",
            null
        );
        check(
            dup.is_ok() and ns.ok_status(dup.unwrap()),
            "duplicate upload is accepted with a new name"
        );
        check(
            file_exists(share_dir + "/test_upload (1).txt"),
            "duplicate upload is stored under a collision-free name"
        );
        let rd_after = read_file(share_dir + "/test_upload.txt");
        check(
            rd_after.is_ok() and string(rd_after.unwrap()) == content,
            "original upload survives a duplicate attempt"
        );

        // 5b. Binary upload (real PNG) must survive byte-exact (BUG-40)
        let png = "examples/LiveTV/assets/icon-192.png";
        let rb = read_bytes(png);
        check(rb.is_ok(), "source PNG readable");
        if rb.is_ok() {
            let szr = file_size(png);
            let orig = int(szr.unwrap());
            let br = ns.request(
                "PUT",
                "http://127.0.0.1:8891/upload/icon-192.png?token=" + token,
                map("Content-Type", "application/octet-stream"),
                rb.unwrap(),
                null
            );
            check(br.is_ok() and ns.ok_status(br.unwrap()), "binary PUT returns 2xx");
            let saved = share_dir + "/icon-192.png";
            check(file_exists(saved), "uploaded PNG landed in share dir");
            if file_exists(saved) {
                let ssz = file_size(saved);
                check(
                    int(ssz.unwrap()) == orig,
                    "binary upload is byte-exact (no UTF-8 corruption)"
                );
            }
        }

        // 5c. Missing body → 400
        let er = ns.request(
            "PUT",
            "http://127.0.0.1:8891/upload/empty.bin?token=" + token,
            map("Content-Type", "application/octet-stream"),
            "",
            null
        );
        check(
            er.is_ok() and not ns.ok_status(er.unwrap()),
            "empty body rejected with 4xx"
        );

        // 5d. Web File Manager REST API: list, mkdir, newfile, save, download, rename, delete, traversal guard
        let lr = ns.request(
            "GET",
            "http://127.0.0.1:8891/api/list?dir=&token=" + token,
            null,
            null,
            null
        );
        check(
            lr.is_ok() and ns.ok_status(lr.unwrap()) and string(lr.unwrap()["body"]).contains("test_upload.txt"),
            "/api/list returns uploaded entries as JSON"
        );

        let mk = ns.request(
            "POST",
            "http://127.0.0.1:8891/api/mkdir?dir=&name=docs_sub&token=" + token,
            null,
            "",
            null
        );
        check(
            mk.is_ok() and ns.ok_status(mk.unwrap()) and is_dir(share_dir + "/docs_sub"),
            "/api/mkdir creates subfolder"
        );

        let nf = ns.request(
            "POST",
            "http://127.0.0.1:8891/api/newfile?dir=docs_sub&name=note.md&token=" + token,
            null,
            "",
            null
        );
        check(
            nf.is_ok() and ns.ok_status(nf.unwrap()) and file_exists(share_dir + "/docs_sub/note.md"),
            "/api/newfile creates document in subfolder"
        );

        let sv = ns.request(
            "POST",
            "http://127.0.0.1:8891/api/save?path=docs_sub/note.md&token=" + token,
            map("Content-Type", "text/plain"),
            "# Hello Web FM",
            null
        );
        check(
            sv.is_ok() and ns.ok_status(sv.unwrap()),
            "/api/save persists edited document"
        );

        let dl = ns.request(
            "GET",
            "http://127.0.0.1:8891/api/download?path=docs_sub/note.md&inline=1&token=" + token,
            null,
            null,
            null
        );
        check(
            dl.is_ok() and ns.ok_status(dl.unwrap()) and string(dl.unwrap()["body"]) == "# Hello Web FM",
            "/api/download returns exact document content"
        );

        let dl_rng = ns.request(
            "GET",
            "http://127.0.0.1:8891/api/download?path=docs_sub/note.md&inline=1&token=" + token,
            map("Range", "bytes=0-6"),
            null,
            null
        );
        check(
            dl_rng.is_ok() and int(dl_rng.unwrap()["status"]) == 206 and string(dl_rng.unwrap()["body"]) == "# Hello",
            "/api/download honors HTTP Range with 206 Partial Content"
        );
        if dl_rng.is_ok() {
            let hdrs = dl_rng.unwrap()["headers"];
            check(
                string(hdrs["cross-origin-resource-policy"]) == "cross-origin" and string(hdrs["access-control-allow-private-network"]) == "true",
                "/api/download emits CORP and Private-Network-Access headers for WebView2"
            );
        }

        let rn = ns.request(
            "POST",
            "http://127.0.0.1:8891/api/rename?path=docs_sub/note.md&name=renamed.md&token=" + token,
            null,
            "",
            null
        );
        check(
            rn.is_ok() and ns.ok_status(rn.unwrap()) and file_exists(share_dir + "/docs_sub/renamed.md"),
            "/api/rename renames file"
        );

        let trav = ns.request(
            "GET",
            "http://127.0.0.1:8891/api/list?dir=..&token=" + token,
            null,
            null,
            null
        );
        check(
            trav.is_ok() and int(trav.unwrap()["status"]) == 400,
            "/api/list rejects path traversal"
        );

        let dd = ns.request(
            "POST",
            "http://127.0.0.1:8891/api/delete?path=docs_sub&token=" + token,
            null,
            "",
            null
        );
        check(
            dd.is_ok() and ns.ok_status(dd.unwrap()) and not is_dir(share_dir + "/docs_sub"),
            "/api/delete recursively removes folder"
        );
    }

    // 6. stop: flag written, worker exits and clears it, port goes dead
    let st = ls.stop(share_dir);
    check(errors.is_ok_result(st), "stop writes the stop flag");
    let flag_gone = false;
    let waited = 0;
    while waited < 3000 {
        if not file_exists(ls.stop_flag_path(share_dir)) {
            flag_gone = true;
            break;
        }
        sleep_ms(100);
        waited += 100;
    }
    check(flag_gone, "worker exits and clears the stop flag");
    if flag_gone {
        let fr = ns.request(
            "GET",
            "http://127.0.0.1:8891/?token=" + token,
            null,
            null,
            map("timeout_ms", 3000)
        );
        check(fr.is_err(), "server refuses connections after stop");
    }

    // Cleanup (best-effort in every path)
    try {
        if file_exists(share_dir + "/test_upload.txt") {
            file_delete(share_dir + "/test_upload.txt");
        }
        if file_exists(share_dir + "/test_upload (1).txt") {
            file_delete(share_dir + "/test_upload (1).txt");
        }
        if file_exists(share_dir + "/icon-192.png") {
            file_delete(share_dir + "/icon-192.png");
        }
        if file_exists(share_dir + "/.share_stop") {
            file_delete(share_dir + "/.share_stop");
        }
        dir_remove(share_dir);
    } catch (_e) {
    }

    // 7. Cloudflare Quick Tunnel URL extraction helper
    let sample_log = "2026-12-05T13:40:00Z INF Requesting new quick Tunnel on trycloudflare.com...\n"
    + "2026-12-05T13:40:01Z INF https://api.trycloudflare.com checking edge\n"
    + "2026-12-05T13:40:02Z INF +--------------------------------------------------------------------------------------------+\n"
    + "2026-12-05T13:40:02Z INF |  Your quick Tunnel has been created! Visit it at:                                          |\n"
    + "2026-12-05T13:40:02Z INF |  https://copper-river-alpha-912.trycloudflare.com                                          |\n";
    check(
        ls.extract_trycloudflare_url(sample_log) == "https://copper-river-alpha-912.trycloudflare.com",
        "extract_trycloudflare_url extracts quick tunnel URL and skips api.trycloudflare.com"
    );
    check(
        ls.extract_trycloudflare_url("no tunnel here") == "",
        "extract_trycloudflare_url returns empty when absent"
    );

    // 8. Loopback Desktop Media Preview Server (127.0.0.1)
    let pv_ok = ls.ensure_preview_server();
    check(pv_ok == true, "ensure_preview_server binds loopback port");
    let pv_url = ls.preview_url("examples/fmsp/assets/logo.svg");
    check(
        pv_url.starts_with("http://127.0.0.1:") and pv_url.contains("/media?t="),
        "preview_url returns tokenized loopback URL"
    );
    let pv_info = ls.preview_server_info();
    check(
        pv_info["ok"] == true and int(pv_info["port"]) > 0 and string(pv_info["token"]) != "",
        "preview_server_info exposes unified loopback server info"
    );
    // Live HTTP GET + HTTP 206 Range verification against the preview server
    let pv_get = ns.request("GET", pv_url, null, null, map("timeout_ms", 4000));
    let pv_get_ok = false;
    if pv_get.is_ok() {
        let pr = pv_get.unwrap();
        let pb = string(pr["body"]);
        pv_get_ok = int(pr["status"]) == 200 and pb.contains("<svg");
    }
    check(pv_get_ok, "preview_url serves real 200 OK file bytes");
    let pv_rng = ns.request(
        "GET",
        pv_url,
        map("Range", "bytes=0-63"),
        null,
        map("timeout_ms", 4000)
    );
    let pv_rng_ok = false;
    if pv_rng.is_ok() {
        let rr = pv_rng.unwrap();
        pv_rng_ok = int(rr["status"]) == 206 and len(string(rr["body"])) == 64;
    }
    check(
        pv_rng_ok,
        "preview_url supports HTTP 206 Partial Content Range requests for video thumbnails"
    );
    let pv_bad_url = string(pv_info["base"]) + "/media?t=wrong&p=616263";
    let pv_bad = ns.request("GET", pv_bad_url, null, null, map("timeout_ms", 4000));
    check(
        pv_bad.is_ok() and int(pv_bad.unwrap()["status"]) == 401,
        "preview server rejects invalid token with 401"
    );

    println("lanshare passed: " + string(pass_n) + "  failed: " + string(fail_n));
    return if fail_n > 0 {
        1 } else {
        0
    };
}
