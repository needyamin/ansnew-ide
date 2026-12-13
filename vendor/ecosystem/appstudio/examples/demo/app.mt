// workspace/demo/app.mt
// Thin MVC Composition Root for Studio Demo — binds Store, Cache, Repository,
// Service, Controller, schema migrations, routes, and named handlers.
//
// Check arch:    spid3r run studio.mt check workspace/demo --arch
// Run tests:     spid3r run studio.mt test demo
// Run natively:  spid3r run studio.mt run workspace/demo
// Build web:     spid3r run studio.mt build workspace/demo --target web

import "studio/App" as appkit;
import "studio/Cache" as cache_mod;
import "studio/Storage" as storage;
import "studio/Store" as store_mod;
import "config/AppConfig" as cfg;
import "controllers/TaskController" as task_ctrl;
import "repositories/TaskRepository" as task_repo;
import "services/TaskService" as task_svc;
import "views/HomeView" as home_view;
import "views/DetailView" as detail_view;
import "views/StatsView" as stats_view;

fn build_container() {
    let c = store_mod.Container();
    c.bind("store", (_x) => storage.default_store(), "singleton");
    c.bind("cache", (_x) => cache_mod.MemoryCache(64, cfg.CACHE_TTL_MS), "singleton");
    c.bind("repo", (di) => task_repo.StoreTaskRepo(di.resolve("store")), "singleton");
    c.bind(
        "svc",
        (di) => task_svc.TaskService(di.resolve("repo"), di.resolve("cache")),
        "singleton"
    );
    return c;
}

public fn studio_app() {
    let di = build_container();
    task_ctrl.bind(di.resolve("svc"));
    return appkit.App(cfg.APP_NAME, cfg.BUNDLE_ID, cfg.APP_VERSION)
    .data_dir(cfg.DATA_DIR)
    .page("Home", home_view.HomeView)
    .page("Detail", detail_view.DetailView)
    .page("Stats", stats_view.StatsView)
    .handler("set_draft", task_ctrl.on_set_draft)
    .handler("set_filter", task_ctrl.on_set_filter)
    .handler("add_task", task_ctrl.on_add_task)
    .handler("toggle_task", task_ctrl.on_toggle_task)
    .handler("delete_task", task_ctrl.on_delete_task)
    .handler("open_detail", task_ctrl.on_open_detail)
    .handler("pop_nav", task_ctrl.on_pop)
    .handler("detail_done", task_ctrl.on_detail_toggle_done)
    .handler("set_priority", task_ctrl.on_detail_priority)
    .handler("set_tag", task_ctrl.on_detail_tag)
    .handler("set_notes", task_ctrl.on_detail_notes)
    .handler("set_goal", task_ctrl.on_set_goal)
    .handler("flip_theme", task_ctrl.on_flip_theme)
    .handler("reset_data", task_ctrl.on_reset_data)
    .handler("ask_clear", task_ctrl.on_ask_clear)
    .handler("confirm_clear", task_ctrl.on_confirm_clear)
    .handler("cancel_clear", task_ctrl.on_cancel_clear)
    .handler("dismiss_toast", task_ctrl.on_dismiss_toast)
    .handler("copy_summary", task_ctrl.on_copy_summary)
    .handler("sync_api", task_ctrl.on_sync_api)
    .handler("on_sync", task_ctrl.on_sync_done)
    .boot(() => {
        storage.migrate(cfg.SCHEMA_VERSION, (_from, data) => data);
        task_ctrl.on_boot();
    })
    .tab_pages([{
        "label": "Home", "icon": "&#9989;"
    }, {
        "label": "Stats", "icon": "&#128202;"
    },]);
}
