// framework/Http/ErrorRenderer.mt
// Spid3rWeb HTTP Error Pages — JSON-aware 404/500 rendering.
// Extracted from Application.mt so the kernel stays focused on
// request coordination; output is byte-identical to the original.

import "framework/Http/Response";
import "framework/View/BD";
import "framework/Http/HttpException";
import "framework/Http/RequestSecurity";

fn wants_json_error(req: any) -> bool {
    let api_pfx = resolve_api_prefix();
    if api_pfx != "" and req.path.starts_with(api_pfx) {
        return true;
    }
    if req.header("accept", "").lower().contains("application/json") {
        return true;
    }
    return req.header("content-type", "").lower().contains("application/json");
}

/// Renders JSON-aware HTTP error responses (404, 419 CSRF, 4xx, 500) without leaking stack traces.
public class ErrorRenderer {
    // Typed HTTP exceptions (HttpException.mt): correct status, JSON
    // for API clients, a status-aware HTML card otherwise. The client never
    // sees stack traces; only the message and optional field errors.
    public static fn http_error(req: any, e: map) -> map {
        let _ = self;
        let status = int(e["status"]);
        let message = string(e["message"]);
        if wants_json_error(req) {
            let body = {
                "error": message, "status": status
            };
            let rid = req.request_id();
            if rid != "" {
                body["request_id"] = rid;
            }
            if e.has("errors") and e["errors"] != null {
                body["errors"] = e["errors"];
            }
            return json(body, status).to_http();
        }
        let errors_html = "";
        if e.has("errors") and e["errors"] != null {
            errors_html = errors_html + "<ul class='errors'>";
            if type_of(e["errors"]) == "map" {
                for (field, val) in e["errors"] {
                    let fk = html_escape(string(field));
                    let fv = html_escape(string(val));
                    errors_html = "{errors_html}<li><strong>{fk}</strong>: {fv}</li>";
                }
            } else {
                let ev = html_escape(string(e["errors"]));
                errors_html = "{errors_html}<li>{ev}</li>";
            }
            errors_html = errors_html + "</ul>";
        }
        let msg_esc = html_escape(message);
        let html_content = "<!DOCTYPE html>
<html lang='en'>
<head><meta charset='utf-8'><title>{status} - Spid3rWeb</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
  .card { background: #1e293b; padding: 2.5rem 3rem; border-radius: 1rem; border: 1px solid #334155; text-align: center; max-width: 500px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); }
  h1 { font-size: 4rem; margin: 0; color: #38bdf8; font-weight: 800; }
  p { color: #94a3b8; font-size: 1.1rem; margin: 1rem 0 2rem; }
  a { background: #38bdf8; color: #0f172a; text-decoration: none; padding: 0.75rem 1.5rem; border-radius: 0.5rem; font-weight: 600; }
  .errors { text-align: left; color: #fca5a5; margin: 0 0 1.5rem; padding-left: 1.25rem; }
</style>
</head>
<body>
  <div class='card'>
    <h1>{status}</h1>
    <p>{msg_esc}</p>
    {errors_html}
    <a href='/'>Return to Home</a>
  </div>
</body>
</html>"

        ;
        return html(html_content, status).to_http();
    }

    // 404: JSON payload for API/JSON clients, dark-theme card page otherwise.
    public static fn not_found(req: any) -> map {
        let _ = self;
        if wants_json_error(req) {
            let body = {
                "error": "Not Found",
                "message": "The requested endpoint was not found.",
                "status": 404
            };
            let rid = req.request_id();
            if rid != "" {
                body["request_id"] = rid;
            }
            return json(body, 404).to_http();
        }
        let m_esc = html_escape(req.method);
        let p_esc = html_escape(req.path);
        let html_content = "<!DOCTYPE html>
<html lang='en'>
<head><meta charset='utf-8'><title>404 Not Found - Spid3rWeb</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
  .card { background: #1e293b; padding: 2.5rem 3rem; border-radius: 1rem; border: 1px solid #334155; text-align: center; max-width: 500px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); }
  h1 { font-size: 4rem; margin: 0; color: #38bdf8; font-weight: 800; }
  p { color: #94a3b8; font-size: 1.1rem; margin: 1rem 0 2rem; }
  a { background: #38bdf8; color: #0f172a; text-decoration: none; padding: 0.75rem 1.5rem; border-radius: 0.5rem; font-weight: 600; }
</style>
</head>
<body>
  <div class='card'>
    <h1>404</h1>
    <h2>Route Not Found</h2>
    <p>No route defined matching <code>{m_esc} {p_esc}</code></p>
    <a href='/'>Return to Home</a>
  </div>
</body>
</html>"

        ;
        return html(html_content, 404).to_http();
    }

    // 419: CSRF token missing/invalid on a cookie-session form post.
    public static fn csrf_timeout(req: any) -> map {
        let _ = self;
        if wants_json_error(req) {
            return json({
                "error": "CSRF Token Mismatch",
                "message": "Missing or invalid CSRF token."
            }, 419).to_http();
        }
        return html(
            "<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'><title>419 Page Expired - Spid3rWeb</title></head><body><h1>419 — Page Expired</h1><p>Your form session token was missing or invalid. Please go back, refresh the page, and try again.</p></body></html>",
            419
        ).to_http();
    }

    // 500: full exception detail stays server-side (println log); clients
    // get a generic message so driver errors can never leak SQL fragments
    // or schema details.
    public static fn server_error(req: any, exception: any) -> map {
        let _ = self;
        let err_str = string(exception);
        println("[Spid3rWeb] 500 error on {req.method} {req.path}: {err_str}");
        if wants_json_error(req) {
            return json({
                "error": "Internal Server Error",
                "message": "An unexpected error occurred."
            }, 500).to_http();
        }
        let m_esc = html_escape(req.method);
        let p_esc = html_escape(req.path);
        let html_content = "<!DOCTYPE html>
<html lang='en'>
<head><meta charset='utf-8'><title>500 Error - Spid3rWeb</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0b0f17; color: #f1f5f9; padding: 3rem; }
  .box { background: #1e293b; border-left: 6px solid #ef4444; border-radius: 8px; padding: 2rem; }
  h1 { color: #ef4444; font-size: 1.8rem; margin: 0 0 1rem; }
  p { color: #94a3b8; }
</style>
</head>
<body>
  <div class='box'>
    <h1>Spid3rWeb Internal Server Error</h1>
    <p><strong>Route:</strong> <code>{m_esc} {p_esc}</code></p>
    <p>Something went wrong while processing your request. Check the server logs for details.</p>
    <a href='/' style='color:#38bdf8;'>Return to Home</a>
  </div>
</body>
</html>"

        ;
        return html(html_content, 500).to_http();
    }
}
