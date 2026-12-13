// framework/View/BD.mt
// SpiderBD v3 Compiled AST Template Engine
// Compiles templates once into flat AST opcodes, eliminates per-iteration map
// deep-copies, prevents double-interpolation XSS, and skips disk stat in cache mode.

import "framework/Http/Response";
import {
    Config,
    is_production
}
from "framework/Foundation/Config";
import "TemplateEvaluator";
import "TemplateCompiler";

public fn html_escape(value: any) -> string {
    return tpl_html_escape(value);
}

/// SpiderBD v3 HTML template compiler, AST cache, and zero-copy evaluator (`@if`, `@foreach`, `@csrf`, `@method`).
public class BD {
    public let views_path;
    public let template_cache;
    public let compiled_cache;
    public let path_cache;
    public let shared_data;
    public let cache_forever;
    private let cache_lock;

    fn new (views_path: string = "resources/views") {
        self.views_path = views_path;
        self.template_cache = {
        };
        self.compiled_cache = {
        };
        self.path_cache = {
        };
        self.shared_data = {
        };
        let env_vc = env("SPID3R_VIEW_CACHE").unwrap_or("").trim();
        self.cache_forever = if env_vc != "" {
            env_vc == "1" or env_vc.lower() == "true"
        } else {
            is_production()
        };
        self.cache_lock = mutex(true);
    }

    public fn share(self, key: string, value: any) -> BD {
        let _g = self.cache_lock.lock();
        try {
            self.shared_data[key] = value;
        } finally {
            self.cache_lock.unlock();
        }
        return self;
    }

    public fn clear_cache(self) {
        let _g = self.cache_lock.lock();
        try {
            self.template_cache = {
            };
            self.compiled_cache = {
            };
            self.path_cache = {
            };
        } finally {
            self.cache_lock.unlock();
        }
    }

    public fn store_compiled(self, file_path: string, entry: map) {
        let _g = self.cache_lock.lock();
        try {
            self.compiled_cache[file_path] = entry;
        } finally {
            self.cache_lock.unlock();
        }
    }

    public fn load_template(self, file_path: string) -> any {
        if self.cache_forever and self.template_cache.has(file_path) {
            return self.template_cache[file_path];
        }
        let res = read_file(file_path);
        if res.is_err() {
            return null;
        }
        let content = res.unwrap();
        if self.cache_forever {
            let _g = self.cache_lock.lock();
            try {
                self.template_cache[file_path] = content;
            } finally {
                self.cache_lock.unlock();
            }
        }
        return content;
    }

    public fn resolve_view_path(self, view_name: string) -> string {
        if self.path_cache.has(view_name) {
            return self.path_cache[view_name];
        }
        let clean = view_name.replace(".", "/");
        let cfg_views = string(Config.get("app.paths.views", "resources/views")).replace("\\", "/").trim();
        while cfg_views.ends_with("/") and cfg_views.len() > 1 {
            cfg_views = cfg_views.slice(0, cfg_views.len() - 1);
        }
        if cfg_views == "" {
            cfg_views = "resources/views";
        }
        let candidates = [
        "{self.views_path}/{clean}.bd.html",
        "{self.views_path}/{clean}.html"
        ];
        if cfg_views != self.views_path {
            candidates.push("{cfg_views}/{clean}.bd.html");
            candidates.push("{cfg_views}/{clean}.html");
        }
        for p in candidates {
            if file_exists(p) {
                let _g = self.cache_lock.lock();
                try {
                    self.path_cache[view_name] = p;
                } finally {
                    self.cache_lock.unlock();
                }
                return p;
            }
        }
        return "{self.views_path}/{clean}.bd.html";
    }

    private fn prepare_data(self, data: any) -> any {
        if self.shared_data.len() == 0 {
            if data != null and type_of(data) == "map" {
                return data;
            }
            return {
            };
        }
        let merged = {
        };
        for (sk, sv) in self.shared_data {
            merged[sk] = sv;
        }
        if data != null and type_of(data) == "map" {
            for (k, v) in data {
                merged[k] = v;
            }
        }
        return merged;
    }

    public fn render(self, view_name: string, data: any = null) -> string {
        let base_data = self.prepare_data(data);
        let file_path = self.resolve_view_path(view_name);
        let ast = null;
        if self.cache_forever and self.compiled_cache.has(file_path) {
            ast = self.compiled_cache[file_path]["ast"];
        } else {
            ast = compile_view_ast(self, file_path, self.cache_forever);
        }
        if ast == null {
            let cur_dir = cwd().unwrap_or(".");
            throw "BD Error: View '{view_name}' not found at '{file_path}' (cwd: {cur_dir})";
        }
        let out = [];
        eval_ast_nodes(ast, base_data, null, out);
        return out.join("");
    }

    public fn render_string(self, template: string, data: any = null) -> string {
        let base_data = self.prepare_data(data);
        let lines = expand_form_directives(template).split("\n");
        let ast = compile_lines_to_ast(lines);
        let out = [];
        eval_ast_nodes(ast, base_data, null, out);
        return out.join("");
    }
}

public let global_bd = new BD();

public fn view(view_name: string, data: any = null) -> Response {
    let rendered = global_bd.render(view_name, data);
    let res = response(rendered, 200);
    res.headers["content-type"] = "text/html; charset=utf-8";
    return res;
}

public fn bd_view(view_name: string, data: any = null) -> Response {
    return view(view_name, data);
}
