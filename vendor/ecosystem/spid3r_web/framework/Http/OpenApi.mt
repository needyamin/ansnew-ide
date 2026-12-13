// framework/Http/OpenApi.mt
// Spid3rWeb v2.0 Automatic OpenAPI 3.1 Spec Generator & Interactive Docs UI
// Zero external dependencies: introspects `app.router.routes()` + `.doc()` metadata.

import "framework/Http/Response";
import "framework/View/BD";

fn to_openapi_path(route_path: string) -> string {
    let segs = route_path.split("/");
    let out = [];
    for s in segs {
        if s.starts_with(":") {
            let nm = s.slice(1, s.len());
            out.push("{" + nm + "}");
        } elif s.starts_with("*") {
            let nm = s.slice(1, s.len());
            if nm == "" {
                nm = "wildcard";
            }
            out.push("{" + nm + "}");
        } else {
            out.push(s);
        }
    }
    let joined = out.join("/");
    if joined == "" {
        return "/";
    }
    return joined;
}

fn infer_json_schema_from_fields(fields_map: map) -> map {
    let props = {
    };
    let req_fields = [];
    for (k, v) in fields_map {
        let rule_s = string(v).lower();
        let otype = "string";
        if rule_s.contains("int") {
            otype = "integer";
        } elif rule_s.contains("float") or rule_s.contains("numeric") or rule_s.contains("number") {
            otype = "number";
        } elif rule_s.contains("bool") {
            otype = "boolean";
        } elif rule_s.contains("array") or rule_s.contains("list") {
            otype = "array";
        } elif rule_s.contains("map") or rule_s.contains("object") {
            otype = "object";
        }
        props[string(k)] = {
            "type": otype
        };
        if rule_s.contains("required") {
            req_fields.push(string(k));
        }
    }
    let schema = {
        "type": "object", "properties": props
    };
    if req_fields.len() > 0 {
        schema["required"] = req_fields;
    }
    return schema;
}

/// Generate an OpenAPI 3.1.0 specification map by introspecting all registered routes on `app`.
public fn generate_openapi_spec(app: any, info: any = null) -> map {
    let title = "Spid3rWeb API";
    let version = "1.0.0";
    let description = "Auto-generated OpenAPI 3.1 documentation for Spid3rWeb.";
    if info != null and type_of(info) == "map" {
        if info.has("title") {
            title = string(info["title"]);
        }
        if info.has("version") {
            version = string(info["version"]);
        }
        if info.has("description") {
            description = string(info["description"]);
        }
    }

    let paths = {
    };
    let routes = app.router.routes();
    let i = 0;
    let n = routes.len();
    while i < n {
        let r = routes[i];
        let meta = r.meta;
        if meta.has("hidden") and meta["hidden"] == true {
            i += 1;
            continue;
        }
        let oa_path = to_openapi_path(r.path);
        let method_l = string(r.method).lower();
        if not paths.has(oa_path) {
            paths[oa_path] = {
            };
        }

        let op = {
            "summary": if meta.has("summary") {
                string(meta["summary"])
            } else {
                r.method + " " + r.path
            }
            ,
            "responses": {
                "200": {
                    "description": "Successful response"
                }
            }
        };
        if meta.has("description") {
            op["description"] = string(meta["description"]);
        }
        if meta.has("tags") {
            op["tags"] = meta["tags"];
        }
        if r.route_name != "" {
            op["operationId"] = r.route_name;
        }

        // Extract path parameters from pre-parsed RouteEntry segment descriptors
        let parameters = [];
        let si = 0;
        let sn = r.seg_kinds.len();
        while si < sn {
            if r.seg_kinds[si] == 1 or r.seg_kinds[si] == 2 {
                parameters.push({
                    "name": r.seg_names[si],
                    "in": "path",
                    "required": true,
                    "schema": {
                        "type": "string"
                    }
                });
            }
            si += 1;
        }
        if meta.has("query") and type_of(meta["query"]) == "map" {
            for (qk, qv) in meta["query"] {
                parameters.push({
                    "name": string(qk),
                    "in": "query",
                    "required": string(qv).lower().contains("required"),
                    "schema": {
                        "type": "string"
                    }
                });
            }
        }
        if parameters.len() > 0 {
            op["parameters"] = parameters;
        }

        if meta.has("body") and type_of(meta["body"]) == "map" {
            op["requestBody"] = {
                "required": true,
                "content": {
                    "application/json": {
                        "schema": infer_json_schema_from_fields(meta["body"])
                    }
                }
            };
        }

        if meta.has("responses") and type_of(meta["responses"]) == "map" {
            op["responses"] = meta["responses"];
        }

        // Auto-detect auth middleware for OpenAPI security annotations
        let sec = [];
        for mw in r.middleware_list {
            if type_of(mw) == "string" {
                let ml = string(mw).lower();
                if ml == "auth" or ml.starts_with("auth:jwt") {
                    sec.push({
                        "bearerAuth": []
                    });
                } elif ml == "api_key" or ml.starts_with("api_key:") {
                    sec.push({
                        "apiKeyAuth": []
                    });
                }
            }
        }
        if sec.len() > 0 {
            op["security"] = sec;
        }

        paths[oa_path][method_l] = op;
        i += 1;
    }

    return {
        "openapi": "3.1.0",
        "info": {
            "title": title,
            "version": version,
            "description": description
        }
        ,
        "paths": paths,
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "bearerFormat": "JWT"
                }
                ,
                "apiKeyAuth": {
                    "type": "apiKey",
                    "in": "header",
                    "name": "X-API-Key"
                }
            }
        }
    };
}

/// Mount live OpenAPI 3.1 JSON (`spec_path`) and a self-contained zero-dependency interactive docs page (`docs_path`).
public fn mount_openapi(
    app: any,
    spec_path: string = "/api/openapi.json",
    docs_path: string = "/api/docs",
    info: any = null
) {
    let app_ref = app;
    let info_cfg = info;
    app.get(spec_path, fn(_req) {
        return json(generate_openapi_spec(app_ref, info_cfg), 200);
    }).doc({
        "hidden": true
    });

    let title = "Spid3rWeb API Docs";
    if info != null and type_of(info) == "map" and info.has("title") {
        title = html_escape(string(info["title"]));
    }
    let sp_esc = html_escape(spec_path);
    app.get(docs_path, fn(_req) {
        let css = "body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:2rem;}"
        + "h1{color:#38bdf8;margin-top:0}.ep{background:#1e293b;border:1px solid #334155;border-radius:8px;padding:1rem;margin:.75rem 0}"
        + ".m{display:inline-block;font-weight:700;padding:.2rem .55rem;border-radius:4px;margin-right:.6rem;font-size:.8rem;background:#0ea5e9;color:#0f172a}"
        + "code{color:#a5f3fc}";
        let js_body = "fetch('" + sp_esc + "').then(function(r){return r.json();}).then(function(spec){"
        + "var h='';var paths=spec.paths||{};for(var p in paths){var ops=paths[p];for(var m in ops){"
        + "var o=ops[m];h+='<div class=\"ep\"><span class=\"m\">'+m.toUpperCase()+'</span><code>'+p+'</code> — '+(o.summary||'')+'</div>';}}"
        + "document.getElementById('root').innerHTML=h||'<p>No endpoints documented yet.</p>';});";
        let page = "<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'><title>" + title + "</title>"
        + "<style>" + css + "</style></head><body><h1>" + title + "</h1>"
        + "<p>OpenAPI 3.1 Spec: <a style='color:#38bdf8' href='" + sp_esc + "'>" + sp_esc + "</a></p>"
        + "<div id='root'>Loading endpoints...</div><script>" + js_body + "</script></body></html>";
        let res = html(page, 200);
        res.csp(
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'"
        );
        return res;
    }).doc({
        "hidden": true
    });
}
