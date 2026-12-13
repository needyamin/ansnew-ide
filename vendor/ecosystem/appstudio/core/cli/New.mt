// cli/New.mt
// Scaffold a new self-contained AppStudio project from templates/starter/ (mvc or minimal).

import "Fs" as fs;

fn render_mvc_file(rel_tmpl: string, dest_path: string, vars: map) -> bool {
    let txt = fs.render_template(rel_tmpl, vars);
    if txt == "" {
        return false;
    }
    return fs.write_checked(dest_path, txt);
}

public fn cmd_new(name: string, outdir: string, template: string = "mvc") -> int {
    if name == "" {
        println("error: new requires an app name");
        return 2;
    }
    let tpl = string(template).trim().lower();
    if tpl == "" {
        tpl = "mvc";
    }
    if tpl != "mvc" and tpl != "minimal" {
        println("error: unknown template '" + tpl + "' (use mvc or minimal)");
        return 2;
    }
    let dir = outdir;
    if dir == "" {
        dir = name;
    }
    dir = fs.trim_slash(dir);
    if file_exists(dir) and not is_dir(dir) {
        println("error: " + dir + " exists and is not a directory");
        return 2;
    }
    let mk = dir_create(dir);
    if mk.is_err() {
        println("error: cannot create " + dir + ": " + string(mk.unwrap_err()));
        return 2;
    }

    dir_create(dir + "/targets");
    dir_create(dir + "/storage");
    dir_create(dir + "/assets");

    // vendor all runtime framework modules from frameworks/studio/
    let root = fs.fw_root();
    dir_create(dir + "/vendor");
    dir_create(dir + "/vendor/studio");
    let ld = list_dir(fs.join_dir(root, "frameworks/studio"));
    if ld.is_err() {
        println(
            "error: cannot read frameworks/studio/ (set APPSTUDIO_HOME or run from AppStudio root)"
        );
        return 2;
    }
    for f in ld.unwrap() {
        let fname = string(f);
        if fname.ends_with(".mt") {
            let cp = copy_file(
                fs.join_dir(root, "frameworks/studio/" + fname),
                dir + "/vendor/studio/" + fname
            );
            if cp.is_err() {
                println("error: vendoring " + fname + " failed: " + string(cp.unwrap_err()));
                return 2;
            }
        }
    }
    let host_cp = copy_file(
        fs.join_dir(root, "frameworks/targets/host.html"),
        dir + "/targets/host.html"
    );
    if host_cp.is_err() {
        println("error: copying host page failed: " + string(host_cp.unwrap_err()));
        return 2;
    }

    let bundle_id = "com.example." + string(name).lower().replace(" ", "");
    let manifest = {
        "name": name,
        "bundleID": bundle_id,
        "version": "0.1.0",
        "entry": "main.mt",
        "architecture": tpl,
    };
    if not fs.write_checked(dir + "/studio.json", json_write(manifest)) {
        return 1;
    }

    let vars = {
        "APP_NAME": name,
        "BUNDLE_ID": bundle_id,
        "APP_DIR": dir,
    };
    let t_main = fs.render_template("templates/starter/main.mt.tmpl", vars);
    let t_readme = fs.render_template("templates/starter/README.md.tmpl", vars);
    if t_main == "" or t_readme == "" {
        return 1;
    }
    if not fs.write_checked(dir + "/main.mt", t_main) {
        return 1;
    }
    if not fs.write_checked(dir + "/README.md", t_readme) {
        return 1;
    }

    if tpl == "minimal" {
        dir_create(dir + "/pages");
        if not render_mvc_file(
            "templates/starter/minimal/app.mt.tmpl",
            dir + "/app.mt",
            vars
        ) {
            return 1;
        }
        println("created " + dir + "/ (minimal template)");
        println("  app.mt          author file (pages + handlers + studio_app)");
        println("  main.mt         native entry (GUI shims + run)");
        println("  vendor/studio/      the AppStudio runtime framework");
        println("  targets/host.html   webview host page");
        println("  studio.json         manifest (name, bundleID, version)");
        return 0;
    }

    for sub in [
    "config",
    "models",
    "repositories",
    "services",
    "controllers",
    "views",
    "components",
    "tests",
    ] {
        dir_create(dir + "/" + sub);
    }

    let pairs = [
    ["templates/starter/mvc/app.mt.tmpl", "app.mt"],
    ["templates/starter/mvc/config/AppConfig.mt.tmpl", "config/AppConfig.mt"],
    ["templates/starter/mvc/models/Item.mt.tmpl", "models/Item.mt"],
    ["templates/starter/mvc/repositories/ItemRepository.mt.tmpl", "repositories/ItemRepository.mt"],
    ["templates/starter/mvc/services/ItemService.mt.tmpl", "services/ItemService.mt"],
    ["templates/starter/mvc/controllers/ItemController.mt.tmpl", "controllers/ItemController.mt"],
    ["templates/starter/mvc/views/HomeView.mt.tmpl", "views/HomeView.mt"],
    ["templates/starter/mvc/components/ItemRow.mt.tmpl", "components/ItemRow.mt"],
    ["templates/starter/mvc/tests/unit_test.mt.tmpl", "tests/unit_test.mt"],
    ];
    for p in pairs {
        if not render_mvc_file(string(p[0]), dir + "/" + string(p[1]), vars) {
            return 1;
        }
    }

    println("created " + dir + "/ (MVC architecture)");
    println("  app.mt          composition root (DI container + routes + handlers)");
    println("  config/             typed configuration & schema constants");
    println("  models/             domain models & Validate rules");
    println("  repositories/       Store interface repositories");
    println("  services/           business logic, Cache, EventBus & Log");
    println("  controllers/        thin UI event handlers");
    println("  views/, components/ pure declarative UI views & memoized components");
    println("  tests/unit_test.mt  automated unit & render test suite");
    println("  vendor/studio/      the AppStudio runtime framework");
    println("  studio.json         manifest (architecture: mvc)");
    println("");
    println("Next:");
    println("  spid3r run studio.mt check " + dir + " --arch");
    println("  spid3r run studio.mt run " + dir);
    return 0;
}
