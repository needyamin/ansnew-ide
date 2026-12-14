// tests/test_v2_bd_v3.mt
// Phase 3 Verification: SpiderBD v3 Compiled AST Engine, Zero-Copy Loop Scope,
// Double-Interpolation XSS Prevention, and Production View Caching.

import "framework/View/BD";

fn assert_eq(actual: any, expected: any, label: string) {
    if string(actual) != string(expected) {
        throw "FAIL [{label}]: expected '{expected}', got '{actual}'";
    }
}

fn test_double_interpolation_xss_prevented() {
    let bd = new BD();
    let tpl = "<ul>\n@foreach(items as item)\n<li>{{ item }}</li>\n@endforeach\n</ul>";
    let html = bd.render_string(tpl, {
        "secret": "LEAKED_TOP_SECRET",
        "items": ["{{ secret }}", "<script>alert(1)</script>", "safe"]
    });
    assert(
        html.contains("<li>{{ secret }}</li>"),
        "template syntax in user data must render literally"
    );
    assert(
        not html.contains("LEAKED_TOP_SECRET"),
        "secret variable must never be double-interpolated"
    );
    assert(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"), "HTML tags are escaped");
    println("  [PASS] test_double_interpolation_xss_prevented");
}

fn test_nested_foreach_and_if_scope_isolation() {
    let bd = new BD();
    let tpl = "<h1>{{ title }}</h1>\n@foreach(groups as g)\n@if(g.active)\n<div data-idx=\"{{ loop.index }}\">{{ g.name }}:\n@foreach(g.tags as tag)\n<span>{{ tag }}</span>\n@endforeach\n</div>\n@endif\n@endforeach";
    let out = bd.render_string(tpl, {
        "title": "Board",
        "groups": [
        {
            "name": "Core", "active": true, "tags": ["fast", "clean"]
        }
        ,
        {
            "name": "Hidden", "active": false, "tags": ["skip"]
        }
        ]
    });
    assert(out.contains("<h1>Board</h1>"), "root title rendered");
    assert(out.contains("Core:"), "active group rendered");
    assert(not out.contains("Hidden"), "inactive group skipped");
    assert(out.contains("<span>fast</span>"), "nested loop item 1 rendered");
    assert(out.contains("<span>clean</span>"), "nested loop item 2 rendered");
    println("  [PASS] test_nested_foreach_and_if_scope_isolation");
}

fn test_inline_conditionals_and_form_directives() {
    let bd = new BD();
    let tpl = "<form>@csrf @method('PUT')<p>@if(ok)YES@elseNO@endif</p></form>";
    let out = bd.render_string(tpl, {
        "csrf_token": "tok_123", "ok": true
    });
    assert(out.contains("name=\"_csrf\" value=\"tok_123\""), "@csrf expanded");
    assert(out.contains("name=\"_method\" value=\"PUT\""), "@method expanded");
    assert(out.contains("<p>YES</p>"), "inline @if true branch rendered");
    let out2 = bd.render_string(tpl, {
        "csrf_token": "tok_123", "ok": false
    });
    assert(out2.contains("<p>NO</p>"), "inline @if false branch rendered");
    println("  [PASS] test_inline_conditionals_and_form_directives");
}

fn test_compiled_file_view_and_cache_forever() {
    let bd = new BD();
    bd.cache_forever = true;
    let out1 = bd.render("bench", {
        "title": "Speed", "items": ["a", "b"]
    });
    let out2 = bd.render("bench", {
        "title": "Speed2", "items": ["x"]
    });
    assert(out1.contains("Speed"), "first cached render");
    assert(
        out2.contains("Speed2") and out2.contains("x"),
        "second cached render uses fresh data"
    );
    println("  [PASS] test_compiled_file_view_and_cache_forever");
}

fn main() -> int {
    println("\n=== Running v2.0 Phase 3 SpiderBD v3 AST Suite ===");
    test_double_interpolation_xss_prevented();
    test_nested_foreach_and_if_scope_isolation();
    test_inline_conditionals_and_form_directives();
    test_compiled_file_view_and_cache_forever();
    println("=== All Phase 3 SpiderBD v3 Tests Passed! ===\n");
    return 0;
}
