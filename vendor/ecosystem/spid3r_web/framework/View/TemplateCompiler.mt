// framework/View/TemplateCompiler.mt
// SpiderBD v3 AST Compiler — resolves @extends, @section/@yield, @include,
// @csrf/@method, and compiles @if/@foreach/{{ }}/{!! !!} into flat AST nodes once.

import "TemplateEvaluator";

public fn extract_quoted_arg(line: string, prefix: string) -> string {
    let inner = line.slice(prefix.len(), line.len());
    if inner.ends_with(")") {
        inner = inner.slice(0, inner.len() - 1);
    }
    inner = inner.trim();
    if (inner.starts_with("'") and inner.ends_with("'")) or (
        inner.starts_with("\"") and inner.ends_with("\"")
    ) {
        return inner.slice(1, inner.len() - 1);
    }
    return inner;
}

public fn expand_form_directives(text: string) -> string {
    let out_lines = [];
    for raw_line in text.split("\n") {
        let line = raw_line;
        if line.contains("@csrf") {
            line = line.replace(
                "@csrf",
                "<input type=\"hidden\" name=\"_csrf\" value=\"{{ csrf_token }}\">"
            );
        }
        while line.contains("@method(") {
            let m_start = line.index_of("@method(");
            let after_m = line.slice(m_start, line.len());
            let m_end = after_m.index_of(")");
            if m_end > 8 {
                let call_str = after_m.slice(0, m_end + 1);
                let verb = tpl_html_escape(extract_quoted_arg(call_str, "@method(").upper());
                line = line.replace(
                    call_str,
                    "<input type=\"hidden\" name=\"_method\" value=\"{verb}\">"
                );
            } else {
                break;
            }
        }
        out_lines.push(line);
    }
    return out_lines.join("\n");
}

public fn parse_sections(template: string) -> map {
    let sections = {
    };
    let current_section = "";
    let current_content = [];
    let in_section = false;

    for raw_line in template.split("\n") {
        let line = raw_line.trim();
        if line.starts_with("@section(") and line.contains(",") and line.ends_with(")") {
            let inner = line.slice(9, line.len() - 1).trim();
            let comma_idx = inner.index_of(",");
            if comma_idx > 0 {
                let sec_name = inner.slice(0, comma_idx).trim().replace("'", "").replace("\"", "");
                let raw_val = inner.slice(comma_idx + 1, inner.len()).trim();
                let sec_val = raw_val;
                if (raw_val.starts_with("'") and raw_val.ends_with("'")) or (
                    raw_val.starts_with("\"") and raw_val.ends_with("\"")
                ) {
                    sec_val = raw_val.slice(1, raw_val.len() - 1);
                } else {
                    sec_val = "{{{raw_val}}}";
                }
                sections[sec_name] = sec_val;
            }
            continue;
        }
        if line.starts_with("@section(") and line.ends_with(")") {
            current_section = extract_quoted_arg(line, "@section(");
            current_content = [];
            in_section = true;
            continue;
        }
        if in_section and (line == "@endsection" or line == "@stop") {
            sections[current_section] = current_content.join("\n");
            in_section = false;
            current_section = "";
            continue;
        }
        if in_section {
            current_content.push(raw_line);
        }
    }
    return sections;
}

public fn apply_yields(layout: string, sections: map) -> string {
    let out_lines = [];
    for raw_line in layout.split("\n") {
        let line = raw_line;
        while line.contains("@yield(") {
            let start_idx = line.index_of("@yield(");
            let after = line.slice(start_idx, line.len());
            let rel_end = after.index_of(")");
            if start_idx >= 0 and rel_end > 0 {
                let yield_call = after.slice(0, rel_end + 1);
                let inner = yield_call.slice(7, yield_call.len() - 1).trim();
                let replacement = "";
                let comma_idx = inner.index_of(",");
                if comma_idx > 0 {
                    let sec_name = inner.slice(0, comma_idx).trim().replace("'", "").replace("\"", "");
                    let def_raw = inner.slice(comma_idx + 1, inner.len()).trim();
                    let def_val = def_raw;
                    if (def_raw.starts_with("'") and def_raw.ends_with("'")) or (
                        def_raw.starts_with("\"") and def_raw.ends_with("\"")
                    ) {
                        def_val = def_raw.slice(1, def_raw.len() - 1);
                    }
                    if sections.has(sec_name) {
                        replacement = sections[sec_name];
                    } else {
                        replacement = def_val;
                    }
                } else {
                    let sec_name = inner.trim().replace("'", "").replace("\"", "");
                    if sections.has(sec_name) {
                        replacement = sections[sec_name];
                    }
                }
                line = line.replace(yield_call, replacement);
            } else {
                break;
            }
        }
        out_lines.push(line);
    }
    return out_lines.join("\n");
}

public fn apply_includes(bd: any, template: string, depth: int) -> string {
    if depth > 5 {
        return template;
    }
    let out_lines = [];
    for raw_line in template.split("\n") {
        let line = raw_line.trim();
        if line.starts_with("@include(") and line.ends_with(")") {
            let partial_name = extract_quoted_arg(line, "@include(");
            let p_file = bd.resolve_view_path(partial_name);
            let p_content = bd.load_template(p_file);
            if p_content != null {
                out_lines.push(apply_includes(bd, p_content, depth + 1));
            } else {
                out_lines.push("<!-- BD Include Error: {partial_name} -->");
            }
        } else {
            out_lines.push(raw_line);
        }
    }
    return out_lines.join("\n");
}

fn push_text_node(nodes: list, text: string) {
    if text == "" {
        return;
    }
    let n = nodes.len();
    if n > 0 and nodes[n - 1]["t"] == 0 {
        nodes[n - 1]["v"] = nodes[n - 1]["v"] + text;
    } else {
        nodes.push({
            "t": 0, "v": text
        });
    }
}

fn make_var_node(raw_expr: string, is_raw: bool) -> map {
    let expr = raw_expr.trim();
    if expr.starts_with("$") {
        expr = expr.slice(1, expr.len()).trim();
    }
    let parts = null;
    if expr.contains(".") {
        let raw_parts = expr.split(".");
        parts = [];
        for rp in raw_parts {
            parts.push(rp.trim());
        }
    }
    return {
        "t": 1, "k": expr, "p": parts, "raw": is_raw
    };
}

/// Compile inline `{{ var }}` and `{!! raw !!}` expressions within a text segment into AST nodes.
fn compile_interpolations(text: string, nodes: list) {
    let remaining = text;
    while true {
        let raw_idx = remaining.index_of("{!!");
        let esc_idx = remaining.index_of("{{");
        if raw_idx < 0 and esc_idx < 0 {
            push_text_node(nodes, remaining);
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
            push_text_node(nodes, remaining.slice(0, start_idx));
        }
        let after_open = remaining.slice(start_idx + open_len, remaining.len());
        let end_idx = after_open.index_of(close_tag);
        if end_idx < 0 {
            let open_str = if is_raw {
                "{!!"
            } else {
                "{{"
            };
            push_text_node(nodes, open_str + after_open);
            break;
        }
        let expr = after_open.slice(0, end_idx);
        nodes.push(make_var_node(expr, is_raw));
        remaining = after_open.slice(end_idx + close_tag.len(), after_open.len());
    }
}

/// Compile a single text line containing optional inline `@if(...)...@else...@endif` into AST nodes.
fn compile_inline_line(raw: string, nodes: list) {
    if not (raw.contains("@if(") and raw.contains("@endif")) {
        compile_interpolations(raw, nodes);
        return;
    }
    let cur = raw;
    let guard = 0;
    while cur.contains("@if(") and cur.contains("@endif") and guard < 10 {
        guard += 1;
        let start = cur.index_of("@if(");
        let after_if = cur.slice(start + 4, cur.len());
        let close_paren = after_if.index_of(")");
        let endif_rel = after_if.index_of("@endif");
        if close_paren < 0 or endif_rel < 0 or close_paren > endif_rel {
            break;
        }
        if start > 0 {
            compile_interpolations(cur.slice(0, start), nodes);
        }
        let cond_str = after_if.slice(0, close_paren).trim();
        let body_str = after_if.slice(close_paren + 1, endif_rel);
        let true_str = body_str;
        let false_str = "";
        let else_idx = body_str.index_of("@else");
        if else_idx >= 0 {
            true_str = body_str.slice(0, else_idx);
            false_str = body_str.slice(else_idx + 5, body_str.len());
        }
        let true_nodes = [];
        compile_interpolations(true_str, true_nodes);
        let branches = [{
            "cond": cond_str, "nodes": true_nodes
        }
        ];
        if false_str != "" {
            let false_nodes = [];
            compile_interpolations(false_str, false_nodes);
            branches.push({
                "cond": "__ELSE__", "nodes": false_nodes
            });
        }
        nodes.push({
            "t": 2, "branches": branches
        });
        cur = after_if.slice(endif_rel + 6, after_if.len());
    }
    if cur != "" {
        compile_interpolations(cur, nodes);
    }
}

/// Compile preprocessed template lines into a flat SpiderBD v3 AST node list.
public fn compile_lines_to_ast(lines: list) -> list {
    let nodes = [];
    let i = 0;
    let n = lines.len();
    let emitted_any = false;

    while i < n {
        let raw = lines[i];
        let line = raw.trim();

        if line.starts_with("@if(") and line.ends_with(")") {
            let first_cond = extract_quoted_arg(line, "@if(");
            let branches = [];
            let current_lines = [];
            let current_cond = first_cond;

            i = i + 1;
            let depth = 0;
            while i < n {
                let l2 = lines[i].trim();
                if l2.starts_with("@if(") and l2.ends_with(")") {
                    depth = depth + 1;
                    current_lines.push(lines[i]);
                } elif l2 == "@endif" {
                    if depth == 0 {
                        branches.push({
                            "cond": current_cond, "nodes": compile_lines_to_ast(current_lines)
                        });
                        break;
                    }
                    depth = depth - 1;
                    current_lines.push(lines[i]);
                } elif depth == 0 and l2.starts_with("@elif(") and l2.ends_with(")") {
                    branches.push({
                        "cond": current_cond, "nodes": compile_lines_to_ast(current_lines)
                    });
                    current_cond = extract_quoted_arg(l2, "@elif(");
                    current_lines = [];
                } elif depth == 0 and l2.starts_with("@elseif(") and l2.ends_with(")") {
                    branches.push({
                        "cond": current_cond, "nodes": compile_lines_to_ast(current_lines)
                    });
                    current_cond = extract_quoted_arg(l2, "@elseif(");
                    current_lines = [];
                } elif depth == 0 and l2 == "@else" {
                    branches.push({
                        "cond": current_cond, "nodes": compile_lines_to_ast(current_lines)
                    });
                    current_cond = "__ELSE__";
                    current_lines = [];
                } else {
                    current_lines.push(lines[i]);
                }
                i = i + 1;
            }
            i = i + 1;
            if emitted_any {
                push_text_node(nodes, "\n");
            }
            nodes.push({
                "t": 2, "branches": branches
            });
            emitted_any = true;
            continue;
        }

        if line.starts_with("@foreach(") and line.ends_with(")") {
            let expr = line.slice(9, line.len() - 1).trim();
            let loop_list_name = "";
            let loop_item_name = "";
            if expr.contains(" in ") {
                let in_parts = expr.split(" in ");
                if in_parts.len() == 2 {
                    loop_list_name = in_parts[1].trim();
                    loop_item_name = in_parts[0].trim();
                }
            } else {
                let parts = expr.split(" as ");
                if parts.len() == 2 {
                    loop_list_name = parts[0].trim();
                    loop_item_name = parts[1].trim();
                }
            }
            if loop_item_name.starts_with("$") {
                loop_item_name = loop_item_name.slice(1, loop_item_name.len()).trim();
            }
            if loop_list_name.starts_with("$") {
                loop_list_name = loop_list_name.slice(1, loop_list_name.len()).trim();
            }

            i = i + 1;
            let body_lines = [];
            let depth = 0;
            while i < n {
                let l2 = lines[i].trim();
                if l2.starts_with("@foreach(") and l2.ends_with(")") {
                    depth = depth + 1;
                    body_lines.push(lines[i]);
                } elif l2 == "@endforeach" {
                    if depth == 0 {
                        break;
                    }
                    depth = depth - 1;
                    body_lines.push(lines[i]);
                } else {
                    body_lines.push(lines[i]);
                }
                i = i + 1;
            }
            i = i + 1;

            let list_parts = null;
            if loop_list_name.contains(".") {
                list_parts = [];
                for lp in loop_list_name.split(".") {
                    list_parts.push(lp.trim());
                }
            }
            let body_ast = compile_lines_to_ast(body_lines);
            push_text_node(body_ast, "\n");
            let uses_loop = body_lines.join("\n").contains("loop.");
            if emitted_any {
                push_text_node(nodes, "\n");
            }
            nodes.push({
                "t": 3,
                "lk": loop_list_name,
                "lp": list_parts,
                "item": loop_item_name,
                "body": body_ast,
                "uses_loop": uses_loop
            });
            emitted_any = true;
            continue;
        }

        if line == "@else" or line == "@endif" or line == "@endforeach" or line.starts_with("@elif(") or line.starts_with("@elseif(") {
            i = i + 1;
            continue;
        }

        if emitted_any {
            push_text_node(nodes, "\n");
        }
        compile_inline_line(raw, nodes);
        emitted_any = true;
        i = i + 1;
    }

    return nodes;
}

public fn compile_view_ast(bd: any, file_path: string, skip_stat: bool = false) -> any {
    if skip_stat and bd.compiled_cache.has(file_path) {
        return bd.compiled_cache[file_path]["ast"];
    }

    let cur_mtime = 0;
    let mt_res = file_mtime(file_path);
    if mt_res.is_ok() {
        cur_mtime = int(mt_res.unwrap());
    }
    if bd.compiled_cache.has(file_path) {
        let entry = bd.compiled_cache[file_path];
        if int(entry["mtime"]) == cur_mtime and cur_mtime > 0 {
            return entry["ast"];
        }
    }

    let template = bd.load_template(file_path);
    if template == null {
        return null;
    }

    let layout_name = "";
    for line in template.split("\n") {
        let s = line.trim();
        if s.starts_with("@extends(") and s.ends_with(")") {
            layout_name = extract_quoted_arg(s, "@extends(");
            break;
        }
    }

    let sections = parse_sections(template);
    let output = template;
    if layout_name != "" {
        let layout_file = bd.resolve_view_path(layout_name);
        let layout_res = bd.load_template(layout_file);
        if layout_res != null {
            output = apply_yields(layout_res, sections);
        }
    }

    output = apply_includes(bd, output, 0);
    output = expand_form_directives(output);

    let lines = output.split("\n");
    let ast = compile_lines_to_ast(lines);
    bd.store_compiled(file_path, {
        "mtime": cur_mtime, "lines": lines, "ast": ast
    });
    return ast;
}

public fn compile_view_lines(bd: any, file_path: string) -> any {
    let _ = compile_view_ast(bd, file_path, false);
    if bd.compiled_cache.has(file_path) {
        return bd.compiled_cache[file_path]["lines"];
    }
    return null;
}
