// framework/View/TemplateEvaluator.mt
// SpiderBD v3 High-Performance Scoped AST Expression Evaluator & Escaper

public fn tpl_html_escape(value: any) -> string {
    if value == null {
        return "";
    }
    let s = string(value);
    if s == "" {
        return "";
    }
    return s
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&#039;");
}

public fn resolve_property(obj: any, prop: string) -> any {
    if obj == null {
        return null;
    }
    let t = type_of(obj);
    if t == "map" {
        if obj.has(prop) {
            return obj[prop];
        }
        return null;
    }
    if t == "list" {
        try {
            let idx = int(prop);
            if idx >= 0 and idx < obj.len() {
                return obj[idx];
            }
        } catch (_e5) {
        }
        return null;
    }
    if t != "null" and t != "bool" and t != "int" and t != "float" and t != "string" and t != "function" and t != "bytes" {
        try {
            let val = obj.get(prop);
            if val != null {
                return val;
            }
        } catch (_e1) {
        }
        try {
            let attrs = obj.attributes;
            if attrs != null and type_of(attrs) == "map" and attrs.has(prop) {
                return attrs[prop];
            }
        } catch (_e2) {
        }
        return null;
    }
    return null;
}

/// Fast scoped lookup across an optional nested local scope chain (`scope = {"vars": map, "parent": scope|null}`)
/// and the root `base_data` map — ZERO map copying in loops!
public fn resolve_key_scoped(key: string, base_data: any, scope: any) -> any {
    let cur_scope = scope;
    while cur_scope != null {
        let vars = cur_scope["vars"];
        if vars.has(key) {
            return vars[key];
        }
        cur_scope = cur_scope["parent"];
    }
    if base_data != null and type_of(base_data) == "map" and base_data.has(key) {
        return base_data[key];
    }
    return null;
}

/// Fast pre-split path lookup (takes compiled `parts` list, or single `key` when `parts == null`).
public fn resolve_compiled_var(key: string, parts: any, base_data: any, scope: any) -> any {
    if parts == null {
        return resolve_key_scoped(key, base_data, scope);
    }
    let curr = resolve_key_scoped(parts[0], base_data, scope);
    let i = 1;
    let n = parts.len();
    while i < n {
        if curr == null {
            return null;
        }
        curr = resolve_property(curr, parts[i]);
        i = i + 1;
    }
    return curr;
}

public fn resolve_dot_path(path: string, data: any, scope: any = null) -> any {
    if path == "" {
        return null;
    }
    let direct = resolve_key_scoped(path, data, scope);
    if direct != null {
        return direct;
    }
    if not path.contains(".") {
        return null;
    }
    let parts = path.split(".");
    let curr = resolve_key_scoped(parts[0].trim(), data, scope);
    let i = 1;
    let n = parts.len();
    while i < n {
        if curr == null {
            return null;
        }
        curr = resolve_property(curr, parts[i].trim());
        i = i + 1;
    }
    return curr;
}

public fn resolve_expression(raw_expr: string, data: any, scope: any = null) -> any {
    let expr = raw_expr.trim();
    if expr.starts_with("$") {
        expr = expr.slice(1, expr.len()).trim();
    }
    if expr == "" {
        return null;
    }
    return resolve_dot_path(expr, data, scope);
}

public fn resolve_condition_operand(raw_token: string, data: any, scope: any = null) -> any {
    let tok = raw_token.trim();
    if tok == "" {
        return null;
    }
    if (tok.starts_with("'") and tok.ends_with("'")) or (
        tok.starts_with("\"") and tok.ends_with("\"")
    ) {
        return tok.slice(1, tok.len() - 1);
    }
    if tok == "true" {
        return true;
    }
    if tok == "false" {
        return false;
    }
    if tok == "null" or tok == "nil" {
        return null;
    }
    let first_ch = tok.slice(0, 1);
    if "0123456789-".contains(first_ch) {
        if tok.contains(".") {
            try {
                return float(tok);
            } catch (_e) {
            }
        } else {
            try {
                return int(tok);
            } catch (_e2) {
            }
        }
    }
    return resolve_expression(tok, data, scope);
}

public fn compare_values(left: any, op: string, right: any) -> bool {
    if op == "==" {
        if left == null and right == null {
            return true;
        }
        if left == null or right == null {
            return false;
        }
        return string(left) == string(right);
    }
    if op == "!=" {
        if left == null and right == null {
            return false;
        }
        if left == null or right == null {
            return true;
        }
        return string(left) != string(right);
    }
    if left == null or right == null {
        return false;
    }
    try {
        let lf = float(string(left));
        let rf = float(string(right));
        if op == ">=" {
            return lf >= rf;
        }
        if op == "<=" {
            return lf <= rf;
        }
        if op == ">" {
            return lf > rf;
        }
        if op == "<" {
            return lf < rf;
        }
    } catch (_e) {
        let ls = string(left);
        let rs = string(right);
        if op == ">=" {
            return ls >= rs;
        }
        if op == "<=" {
            return ls <= rs;
        }
        if op == ">" {
            return ls > rs;
        }
        if op == "<" {
            return ls < rs;
        }
    }
    return false;
}

public fn evaluate_truthiness(cond_expr: string, data: any, scope: any = null) -> bool {
    let effective = string(cond_expr).trim();
    if effective == "" {
        return false;
    }
    if effective.contains(" or ") {
        for part in effective.split(" or ") {
            if evaluate_truthiness(part, data, scope) {
                return true;
            }
        }
        return false;
    }
    if effective.contains(" || ") {
        for part in effective.split(" || ") {
            if evaluate_truthiness(part, data, scope) {
                return true;
            }
        }
        return false;
    }
    if effective.contains(" and ") {
        for part in effective.split(" and ") {
            if not evaluate_truthiness(part, data, scope) {
                return false;
            }
        }
        return true;
    }
    if effective.contains(" && ") {
        for part in effective.split(" && ") {
            if not evaluate_truthiness(part, data, scope) {
                return false;
            }
        }
        return true;
    }
    if effective.starts_with("not ") {
        return not evaluate_truthiness(
            effective.slice(4, effective.len()).trim(),
            data,
            scope
        );
    }
    if effective.starts_with("!") and not effective.starts_with("!=") {
        return not evaluate_truthiness(
            effective.slice(1, effective.len()).trim(),
            data,
            scope
        );
    }

    for op in ["==", "!=", ">=", "<=", ">", "<"] {
        let op_idx = effective.index_of(op);
        if op_idx > 0 {
            let lhs_val = resolve_condition_operand(
                effective.slice(0, op_idx).trim(),
                data,
                scope
            );
            let rhs_val = resolve_condition_operand(
                effective.slice(op_idx + op.len(), effective.len()).trim(),
                data,
                scope
            );
            return compare_values(lhs_val, op, rhs_val);
        }
    }

    let val = resolve_condition_operand(effective, data, scope);
    if val == null {
        return false;
    }
    let t = type_of(val);
    if t == "bool" {
        return val == true;
    }
    if t == "string" {
        return val != "" and val != "0" and val != "false";
    }
    if t == "int" {
        return val > 0;
    }
    if t == "float" {
        return val > 0.0;
    }
    if t == "list" or t == "map" {
        return val.len() > 0;
    }
    return true;
}

/// Evaluate a compiled SpiderBD v3 AST node list into chunk list `out` in a single pass.
public fn eval_ast_nodes(nodes: list, base_data: any, scope: any, out: list) {
    let i = 0;
    let n = nodes.len();
    while i < n {
        let node = nodes[i];
        let kind = node["t"];
        if kind == 0 {
            // Literal text chunk
            out.push(node["v"]);
        } elif kind == 1 {
            // Interpolated variable (escaped or raw)
            let val = resolve_compiled_var(node["k"], node["p"], base_data, scope);
            if val != null {
                if node["raw"] {
                    out.push(string(val));
                } else {
                    out.push(tpl_html_escape(val));
                }
            }
        } elif kind == 2 {
            // Conditional @if / @elif / @else
            let branches = node["branches"];
            let bi = 0;
            let bn = branches.len();
            while bi < bn {
                let b = branches[bi];
                let bc = b["cond"];
                if bc == "__ELSE__" or evaluate_truthiness(bc, base_data, scope) {
                    eval_ast_nodes(b["nodes"], base_data, scope, out);
                    break;
                }
                bi += 1;
            }
        } elif kind == 3 {
            // @foreach loop with zero-copy 2-level scope overlay
            let items = resolve_compiled_var(node["lk"], node["lp"], base_data, scope);
            if items != null and type_of(items) == "list" {
                let total_items = items.len();
                let item_name = node["item"];
                let body_nodes = node["body"];
                let uses_loop = node.has("uses_loop") and node["uses_loop"] == true;
                let local_vars = {
                };
                let child_scope = {
                    "vars": local_vars, "parent": scope
                };
                let idx = 0;
                while idx < total_items {
                    local_vars[item_name] = items[idx];
                    if uses_loop {
                        local_vars["loop"] = {
                            "index": idx,
                            "iteration": idx + 1,
                            "first": idx == 0,
                            "last": idx == total_items - 1,
                            "count": total_items
                        };
                    }
                    eval_ast_nodes(body_nodes, base_data, child_scope, out);
                    idx += 1;
                }
            }
        }
        i += 1;
    }
}

/// Backward-compatible single-pass variable interpolation helper (O(N) chunk list).
public fn evaluate_variables(text: string, data: any) -> string {
    let out = [];
    let remaining = text;

    while true {
        let raw_idx = remaining.index_of("{!!");
        let esc_idx = remaining.index_of("{{");
        if raw_idx < 0 and esc_idx < 0 {
            if remaining != "" {
                out.push(remaining);
            }
            break;
        }
        let is_raw = raw_idx >= 0 and (esc_idx < 0 or raw_idx < esc_idx);
        let start_idx = esc_idx;
        let open_len = 2;
        let close_tag = "}}";
        if is_raw {
            start_idx = raw_idx;
            open_len = 3;
            close_tag = "!!}";
        }
        if start_idx > 0 {
            out.push(remaining.slice(0, start_idx));
        }
        let after_open = remaining.slice(start_idx + open_len, remaining.len());
        let end_idx = after_open.index_of(close_tag);
        if end_idx < 0 {
            let open_str = if is_raw {
                "{!!"
            } else {
                "{{"
            };
            out.push(open_str);
            out.push(after_open);
            break;
        }
        let expr = after_open.slice(0, end_idx).trim();
        remaining = after_open.slice(end_idx + close_tag.len(), after_open.len());

        let val = resolve_expression(expr, data, null);
        if val != null {
            if is_raw {
                out.push(string(val));
            } else {
                out.push(tpl_html_escape(val));
            }
        }
    }

    return out.join("");
}
