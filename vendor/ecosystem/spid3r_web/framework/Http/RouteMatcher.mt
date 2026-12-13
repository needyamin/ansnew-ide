// framework/Http/RouteMatcher.mt
// High-performance pre-parsed segment/wildcard route matcher and reverse URL builder.

// Fast pre-parsed segment matching:
//   seg_kinds[i] == 0 -> literal exact match (seg_names[i])
//   seg_kinds[i] == 1 -> parameter capture   (params[seg_names[i]] = a_parts[i])
public fn match_entry_segments(seg_kinds: list, seg_names: list, a_parts: list) -> any {
    let params = {
    };
    let i = 0;
    let n = seg_kinds.len();
    while i < n {
        let kind = seg_kinds[i];
        let a_seg = a_parts[i];
        if kind == 0 {
            if seg_names[i] != a_seg {
                return null;
            }
        } else {
            params[seg_names[i]] = a_seg;
        }
        i += 1;
    }
    return params;
}

public fn match_segments(p_parts: list, a_parts: list) -> any {
    let params = {
    };
    let i = 0;
    let n = p_parts.len();
    while i < n {
        let p_seg = p_parts[i];
        let a_seg = a_parts[i];

        if p_seg.starts_with(":") {
            let param_name = p_seg.slice(1, p_seg.len());
            params[param_name] = a_seg;
        } elif p_seg.starts_with("{") and p_seg.ends_with("}") {
            let param_name = p_seg.slice(1, p_seg.len() - 1).trim();
            params[param_name] = a_seg;
        } elif p_seg != a_seg {
            return null;
        }
        i += 1;
    }
    return params;
}

public fn match_entry_wildcard(seg_kinds: list, seg_names: list, a_parts: list) -> any {
    let p_len = seg_kinds.len();
    let a_len = a_parts.len();
    if a_len < p_len - 1 {
        return null;
    }
    let params = {
    };
    let i = 0;
    while i < p_len {
        let kind = seg_kinds[i];
        if kind == 2 {
            let rest = [];
            let j = i;
            while j < a_len {
                rest.push(a_parts[j]);
                j += 1;
            }
            params[seg_names[i]] = rest.join("/");
            return params;
        }
        if i >= a_len {
            return null;
        }
        let a_seg = a_parts[i];
        if kind == 1 {
            params[seg_names[i]] = a_seg;
        } elif seg_names[i] != a_seg {
            return null;
        }
        i += 1;
    }
    return params;
}

public fn match_wildcard_segments(p_parts: list, a_parts: list) -> any {
    let p_len = p_parts.len();
    let a_len = a_parts.len();
    if a_len < p_len - 1 {
        return null;
    }
    let params = {
    };
    let i = 0;
    while i < p_len {
        let p_seg = p_parts[i];
        if p_seg.starts_with("*") {
            let param_name = p_seg.slice(1, p_seg.len());
            if param_name == "" {
                param_name = "wildcard";
            }
            let rest = [];
            let j = i;
            while j < a_len {
                rest.push(a_parts[j]);
                j += 1;
            }
            params[param_name] = rest.join("/");
            return params;
        }
        if i >= a_len {
            return null;
        }
        let a_seg = a_parts[i];
        if p_seg.starts_with(":") {
            params[p_seg.slice(1, p_seg.len())] = a_seg;
        } elif p_seg.starts_with("{") and p_seg.ends_with("}") {
            params[p_seg.slice(1, p_seg.len() - 1).trim()] = a_seg;
        } elif p_seg != a_seg {
            return null;
        }
        i += 1;
    }
    return params;
}

public fn match_path(pattern: string, actual: string) -> any {
    if pattern == actual {
        return {
        };
    }
    let p_parts = pattern.split("/");
    let a_parts = actual.split("/");
    if p_parts.len() > 0 and p_parts[p_parts.len() - 1].starts_with("*") {
        return match_wildcard_segments(p_parts, a_parts);
    }
    if p_parts.len() != a_parts.len() {
        return null;
    }
    return match_segments(p_parts, a_parts);
}

fn match_candidate_list(cands: list, a_parts: list) -> any {
    let i = 0;
    let n = cands.len();
    while i < n {
        let route = cands[i];
        let params = match_entry_segments(route.seg_kinds, route.seg_names, a_parts);
        if params != null {
            return {
                "route": route, "params": params
            };
        }
        i += 1;
    }
    return null;
}

public fn match_dynamic_bucket(bucket: map, a_parts: list) -> any {
    let a_len = a_parts.len();
    if a_len > 2 {
        let s12 = a_parts[1] + "/" + a_parts[2];
        let sec = bucket["second_seg"];
        if sec.has(s12) {
            let hit2 = match_candidate_list(sec[s12], a_parts);
            if hit2 != null {
                return hit2;
            }
        }
    }
    if a_len > 1 {
        let s1 = a_parts[1];
        let fst = bucket["first_seg"];
        if fst.has(s1) {
            let hit1 = match_candidate_list(fst[s1], a_parts);
            if hit1 != null {
                return hit1;
            }
        }
    }
    return match_candidate_list(bucket["param_first"], a_parts);
}

public fn match_wildcard_list(w_list: list, a_parts: list) -> any {
    let i = 0;
    let n = w_list.len();
    while i < n {
        let route = w_list[i];
        let params = match_entry_wildcard(route.seg_kinds, route.seg_names, a_parts);
        if params != null {
            return {
                "route": route, "params": params
            };
        }
        i += 1;
    }
    return null;
}

public fn build_route_url(entry: any, name: string, params: any) -> string {
    if params == null or type_of(params) != "map" {
        return entry.path;
    }

    let used_keys = {
    };
    let out_segs = [];
    let kinds = entry.seg_kinds;
    let names = entry.seg_names;
    let i = 0;
    let n = kinds.len();
    while i < n {
        let kind = kinds[i];
        let nm = names[i];
        if kind == 1 {
            if not params.has(nm) {
                throw "Router: missing required parameter '{nm}' for route '{name}'";
            }
            used_keys[nm] = true;
            out_segs.push(string(params[nm]));
        } elif kind == 2 {
            if params.has(nm) {
                used_keys[nm] = true;
                out_segs.push(string(params[nm]));
            }
        } else {
            out_segs.push(nm);
        }
        i += 1;
    }

    let built = out_segs.join("/");
    if built == "" {
        built = "/";
    }

    let qs_parts = [];
    for (k, v) in params {
        if not used_keys.has(k) and v != null {
            let sk = string(k);
            let sv = string(v);
            qs_parts.push("{sk}={sv}");
        }
    }
    if qs_parts.len() > 0 {
        built = built + "?" + qs_parts.join("&");
    }
    return built;
}

public fn index_dynamic_route(dynamic_by_len: map, m: string, entry: any) {
    if not dynamic_by_len.has(m) {
        dynamic_by_len[m] = {
        };
    }
    let seg_key = string(entry.segments.len());
    if not dynamic_by_len[m].has(seg_key) {
        dynamic_by_len[m][seg_key] = {
            "all": [], "first_seg": {
            }
            , "second_seg": {
            }
            , "param_first": []
        };
    }
    let bucket = dynamic_by_len[m][seg_key];
    bucket["all"].push(entry);

    let s1_kind = 1;
    let s1 = "";
    if entry.seg_kinds.len() > 1 {
        s1_kind = entry.seg_kinds[1];
        s1 = entry.seg_names[1];
    }
    if s1_kind != 0 or s1 == "" {
        bucket["param_first"].push(entry);
    } else {
        if not bucket["first_seg"].has(s1) {
            bucket["first_seg"][s1] = [];
        }
        bucket["first_seg"][s1].push(entry);
        if entry.seg_kinds.len() > 2 and entry.seg_kinds[2] == 0 {
            let s12 = s1 + "/" + entry.seg_names[2];
            if not bucket["second_seg"].has(s12) {
                bucket["second_seg"][s12] = [];
            }
            bucket["second_seg"][s12].push(entry);
        }
    }
}

public fn register_resource_routes(
    router: any,
    path: string,
    controller: any,
    opts: any = null
) {
    let base = path;
    if base.len() > 1 and base.ends_with("/") {
        base = base.slice(0, base.len() - 1);
    }
    let only_set = null;
    let except_set = {
    };
    let extra_mw = [];
    if opts != null and type_of(opts) == "map" {
        if opts.has("only") and type_of(opts["only"]) == "list" {
            only_set = {
            };
            for a in opts["only"] {
                only_set[string(a)] = true;
            }
        }
        if opts.has("except") and type_of(opts["except"]) == "list" {
            for a in opts["except"] {
                except_set[string(a)] = true;
            }
        }
        if opts.has("middleware") {
            let m = opts["middleware"];
            extra_mw = if type_of(m) == "list" {
                m
            } else {
                [m]
            };
        }
    }
    let allow_action = fn(act: string) -> bool {
        if except_set.has(act) {
            return false;
        }
        if only_set != null {
            return only_set.has(act);
        }
        return true;
    };
    let ctl = controller;
    if allow_action("index") {
        let e = router.add("GET", base, fn(req) {
            return ctl.index(req);
        }, 1);
        if extra_mw.len() > 0 {
            e.middleware(extra_mw);
        }
    }
    if allow_action("store") {
        let e = router.add("POST", base, fn(req) {
            return ctl.store(req);
        }, 1);
        if extra_mw.len() > 0 {
            e.middleware(extra_mw);
        }
    }
    if allow_action("show") {
        let e = router.add("GET", "{base}/:id", fn(req) {
            return ctl.show(req);
        }, 1);
        if extra_mw.len() > 0 {
            e.middleware(extra_mw);
        }
    }
    if allow_action("update") {
        let e1 = router.add("PUT", "{base}/:id", fn(req) {
            return ctl.update(req);
        }, 1);
        let e2 = router.add("PATCH", "{base}/:id", fn(req) {
            return ctl.update(req);
        }, 1);
        if extra_mw.len() > 0 {
            e1.middleware(extra_mw);
            e2.middleware(extra_mw);
        }
    }
    if allow_action("destroy") {
        let e = router.add("DELETE", "{base}/:id", fn(req) {
            return ctl.destroy(req);
        }, 1);
        if extra_mw.len() > 0 {
            e.middleware(extra_mw);
        }
    }
}

public fn parse_route_segments(segments: list) -> map {
    let seg_kinds = [];
    let seg_names = [];
    let is_static = true;
    let has_wildcard = false;
    let i = 0;
    let n = segments.len();
    while i < n {
        let seg = segments[i];
        if seg.starts_with(":") {
            is_static = false;
            seg_kinds.push(1);
            seg_names.push(seg.slice(1, seg.len()));
        } elif seg.starts_with("{") and seg.ends_with("}") {
            is_static = false;
            seg_kinds.push(1);
            seg_names.push(seg.slice(1, seg.len() - 1).trim());
        } elif seg.starts_with("*") {
            is_static = false;
            has_wildcard = true;
            seg_kinds.push(2);
            let wn = seg.slice(1, seg.len());
            if wn == "" {
                wn = "wildcard";
            }
            seg_names.push(wn);
        } else {
            seg_kinds.push(0);
            seg_names.push(seg);
        }
        i += 1;
    }
    return {
        "kinds": seg_kinds,
        "names": seg_names,
        "is_static": is_static,
        "has_wildcard": has_wildcard
    };
}

/// O(1)-per-method allowed-methods lookup using static_flat, dynamic buckets, and wildcard lists (no routes_list scan).
public fn find_allowed_methods(
    registered_methods: map,
    static_flat: map,
    dynamic_by_len: map,
    wildcard_routes: map,
    target_path: string
) -> list {
    let found = [];
    let a_parts = null;
    let seg_key = "";
    for (m, _flag) in registered_methods {
        if static_flat.has(m + " " + target_path) {
            found.push(m);
            continue;
        }
        if dynamic_by_len.has(m) {
            if a_parts == null {
                a_parts = target_path.split("/");
                seg_key = string(a_parts.len());
            }
            let m_dyn = dynamic_by_len[m];
            if m_dyn.has(seg_key) and match_dynamic_bucket(m_dyn[seg_key], a_parts) != null {
                found.push(m);
                continue;
            }
        }
        if wildcard_routes.has(m) {
            if a_parts == null {
                a_parts = target_path.split("/");
                seg_key = string(a_parts.len());
            }
            if match_wildcard_list(wildcard_routes[m], a_parts) != null {
                found.push(m);
            }
        }
    }
    return found;
}

public fn dispatch_route_entry(entry: any, req: any) -> any {
    let handler = entry.handler;
    if entry.arity == 1 {
        return handler(req);
    }
    if entry.arity == 2 {
        let res_obj = req.ensure_res();
        let out = handler(req, res_obj);
        return if out == null {
            res_obj
        } else {
            out
        };
    }
    try {
        let out1 = handler(req);
        entry.arity = 1;
        return out1;
    } catch (e) {
        let em = string(e).lower();
        let is_arity = em.contains("arity mismatch")
        or (
            (em.contains("expects ") or em.contains("expected ")) and em.contains("argument") and em.contains("got ")
        );
        if is_arity {
            let res_obj = req.ensure_res();
            let out2 = handler(req, res_obj);
            entry.arity = 2;
            return if out2 == null {
                res_obj
            } else {
                out2
            };
        }
        throw e;
    }
}
