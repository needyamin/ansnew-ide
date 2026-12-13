// framework/Http/ApiVersioning.mt
// Spid3rWeb v2.0 Header & URI API Version Negotiation Middleware
//
// Rewrites unversioned `/api/<resource>` paths to `/api/<version>/<resource>` using
// `X-API-Version` header or `Accept: application/vnd.*.v2+json` vendor media type,
// and echoes `X-API-Version` on the HTTP response.

public class ApiVersionMiddleware {
    public let default_version;
    public let api_prefix;

    fn new (default_version: string = "v1", api_prefix: string = "/api") {
        self.default_version = string(default_version).trim();
        self.api_prefix = string(api_prefix).trim();
    }

    private fn extract_version(self, req: any) -> string {
        let hdr = string(req.header("x-api-version", "")).trim();
        if hdr != "" {
            if not hdr.starts_with("v") {
                return "v" + hdr;
            }
            return hdr;
        }
        let accept = string(req.header("accept", "")).lower();
        let idx = accept.index_of(".v");
        if idx >= 0 {
            let rest = accept.slice(idx + 1, accept.len());
            let plus = rest.index_of("+");
            if plus > 1 {
                return rest.slice(0, plus).trim();
            }
        }
        return self.default_version;
    }

    public fn handle(self, req: any, next: any = null) -> any {
        let ver = self.extract_version(req);
        let p = req.path;
        let pfx = self.api_prefix + "/";
        if p.starts_with(pfx) {
            let tail = p.slice(pfx.len(), p.len());
            // Only rewrite when URI does not already start with a version segment like `v1/`
            let already_versioned = false;
            if tail.starts_with("v") and tail.len() >= 2 {
                let c2 = tail.slice(1, 2);
                if "0123456789".contains(c2) {
                    already_versioned = true;
                    let sl = tail.index_of("/");
                    if sl > 0 {
                        ver = tail.slice(0, sl);
                    } else {
                        ver = tail;
                    }
                }
            }
            if not already_versioned and ver != "" {
                let direct_hit = req.app != null and req.app.router.match_route(req.method, p) != null;
                if not direct_hit {
                    req.path = "{self.api_prefix}/{ver}/{tail}";
                }
            }
        }
        if next != null {
            let res = next(req);
            if res != null and (type_of(res) == "Response" or type_of(res) == "instance") {
                res.header("x-api-version", ver);
            }
            return res;
        }
        return null;
    }
}
