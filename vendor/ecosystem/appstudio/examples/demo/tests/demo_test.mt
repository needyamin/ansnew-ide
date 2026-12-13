// workspace/demo/tests/demo_test.mt
// Automated unit, service, cache, event, and headless UI tests for Studio Demo (MVC).

import "studio/Cache" as cache_mod;
import "studio/Errors" as errors;
import "studio/EventBus" as bus;
import "studio/Render" as render;
import "studio/State" as state;
import "studio/Storage" as storage;
import "studio/Store" as store_mod;
import "models/Task" as task_model;
import "repositories/TaskRepository" as task_repo;
import "services/TaskService" as task_svc;
import "views/HomeView" as home_view;
import "views/StatsView" as stats_view;
import "app" as appdef;

let pass_n = 0;
let fail_n = 0;

fn check(cond: bool, label: string) {
    if cond {
        pass_n += 1;
    } else {
        fail_n += 1;
        println("FAIL: " + label);
    }
}

fn main() -> int {
    // 1. Model validation & enum exhaustive match
    check(
        task_model.priority_variant("high") == "danger",
        "Task.priority_variant maps High -> danger"
    );
    let bad = task_model.validate_task_input("  ", "medium", "");
    check(not errors.is_ok_result(bad), "empty title fails Validate");
    let bad_prio = task_model.validate_task_input("Valid Task", "urgent", "");
    check(not errors.is_ok_result(bad_prio), "invalid priority fails Validate");
    let good = task_model.validate_task_input("  Ship MVC  ", "high", "All layers tested");
    check(
        errors.is_ok_result(good) and string(good["value"]["title"]) == "Ship MVC",
        "valid task input passes Validate and trims title"
    );

    // 2. Repository + Service + L1 Cache + EventBus (with isolated MemoryStore)
    bus.clear("tasks:changed");
    let bus_events = [];
    let sub_id = bus.on("tasks:changed", (ev) => {
        bus_events.push(string(ev["action"]));
    });

    let ms = store_mod.MemoryStore();
    let mc = cache_mod.MemoryCache(32, 60000);
    let repo = task_repo.StoreTaskRepo(ms);
    let svc = task_svc.TaskService(repo, mc);

    let seeded = svc.seed_defaults();
    check(seeded.len() == 3, "seed_defaults populates 3 initial tasks");

    let list1 = svc.all_tasks();
    let list2 = svc.all_tasks();
    check(
        list1.len() == 3 and list2.len() == 3 and mc.stats()["hits"] >= 1,
        "all_tasks serves warm reads from L1 MemoryCache"
    );

    let cr = svc.create_task("Verify clean layers", "high", "Work", "Zero direct IO in views");
    check(errors.is_ok_result(cr), "create_task persists validated task");
    let created_id = string(cr["value"]["id"]);
    check(
        svc.all_tasks().len() == 4,
        "create_task invalidates cache tag and returns updated count"
    );
    check(
        svc.toggle_task(created_id) and svc.stats()["done"] == 2,
        "toggle_task flips done bit and updates stats"
    );
    check(
        svc.delete_task(created_id) and svc.all_tasks().len() == 3,
        "delete_task removes entity cleanly"
    );
    check(
        bus_events.len() == 3 and bus_events[0] == "create" and bus_events[2] == "delete",
        "EventBus emitted create/toggle/delete notifications"
    );
    bus.off(sub_id);

    // 3. Pure views render without touching disk Storage
    state.set("tasks", svc.all_tasks());
    state.set("stats", svc.stats());
    let home_html = render.document(home_view.HomeView(), [], 0);
    let stats_html = render.document(stats_view.StatsView(), [], 0);
    check(
        home_html.contains("Tasks") and home_html.contains("Welcome to AppStudio"),
        "HomeView renders tasks"
    );
    check(stats_html.contains("Completion Progress"), "StatsView renders progress card");

    // 4. End-to-end app headless WASM boot & UI dispatch smoke
    storage.reset();
    state.reset();
    let app = appdef.studio_app();
    let rc = app.wasm_run("");
    check(
        rc == 0 and state.get_list("tasks").len() == 3 and render.document(
            home_view.HomeView(),
            [],
            0
        ).contains("Welcome to AppStudio"),
        "studio_app().wasm_run boots MVC stack, seeds tasks, and renders Home"
    );

    // Clean temporary storage created by wasm_run under workspace/demo/storage
    if is_dir("workspace/demo/storage") {
        dir_remove("workspace/demo/storage");
    }

    println("demo passed: " + string(pass_n) + "  failed: " + string(fail_n));
    return if fail_n > 0 {
        1 } else {
        0
    };
}
