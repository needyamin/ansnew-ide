// workspace/demo/services/TaskService.mt
// Business logic orchestrating TaskRepo, L1 MemoryCache, EventBus, Log, and Http.

import "studio/Errors" as errors;
import "studio/EventBus" as bus;
import "studio/Http" as http;
import "studio/Log" as logger;
import "config/AppConfig" as cfg;
import "models/Task" as task_model;

public class TaskService {
    private let repo;
    private let cache;

    fn new (repo, cache_store) {
        self.repo = repo;
        self.cache = cache_store;
    }

    public fn seed_defaults(self) -> list {
        let cur = self.repo.list_all();
        if cur.len() == 0 {
            let defaults = [
            task_model.make_task("t1", "Welcome to AppStudio", "low", "General", "", true),
            task_model.make_task(
                "t2",
                "Tap a task to inspect details",
                "medium",
                "Work",
                "Try priority & chips.",
                false
            ),
            task_model.make_task(
                "t3",
                "Toggle dark mode or filters",
                "high",
                "Urgent",
                "",
                false
            ),
            ];
            self.repo.save_all(defaults);
            self.cache.invalidate_tag("tasks");
            return defaults;
        }
        return cur;
    }

    public fn all_tasks(self) -> list {
        return self.cache.remember(
            "tasks:all",
            cfg.CACHE_TTL_MS,
            ["tasks"],
            () => self.repo.list_all()
        );
    }

    public fn find_by_id(self, id: string) -> any {
        for item in self.all_tasks() {
            if string(item["id"]) == id {
                return item;
            }
        }
        return null;
    }

    public fn create_task(
        self,
        title: string,
        priority: string = "medium",
        tag: string = "General",
        notes: string = ""
    ) -> map {
        let vr = task_model.validate_task_input(title, priority, notes);
        if not errors.is_ok_result(vr) {
            return vr;
        }
        let clean = vr["value"];
        let all = self.repo.list_all();
        let entry = task_model.make_task(
            self.repo.next_id(),
            string(clean["title"]),
            string(clean["priority"]),
            tag,
            string(clean["notes"]),
            false
        );
        all.push(entry);
        self.repo.save_all(all);
        self.cache.invalidate_tag("tasks");
        bus.emit("tasks:changed", {
            "action": "create", "id": entry["id"]
        });
        logger.info("tasks", "task created", {
            "id": entry["id"]
        });
        return errors.ok_result(entry);
    }

    public fn toggle_task(self, id: string) -> bool {
        let all = self.repo.list_all();
        let found = false;
        let i = 0;
        while i < all.len() {
            if string(all[i]["id"]) == id {
                all[i]["done"] = not (all[i]["done"] == true);
                found = true;
                break;
            }
            i += 1;
        }
        if not found {
            return false;
        }
        self.repo.save_all(all);
        self.cache.invalidate_tag("tasks");
        bus.emit("tasks:changed", {
            "action": "toggle", "id": id
        });
        return true;
    }

    public fn update_task(self, id: string, patch: map) -> bool {
        let all = self.repo.list_all();
        let found = false;
        let i = 0;
        while i < all.len() {
            if string(all[i]["id"]) == id {
                for (k, v) in patch {
                    all[i][k] = v;
                }
                found = true;
                break;
            }
            i += 1;
        }
        if not found {
            return false;
        }
        self.repo.save_all(all);
        self.cache.invalidate_tag("tasks");
        bus.emit("tasks:changed", {
            "action": "update", "id": id
        });
        return true;
    }

    public fn delete_task(self, id: string) -> bool {
        let all = self.repo.list_all();
        let kept = [];
        let deleted = false;
        for item in all {
            if string(item["id"]) == id {
                deleted = true;
            } else {
                kept.push(item);
            }
        }
        if not deleted {
            return false;
        }
        self.repo.save_all(kept);
        self.cache.invalidate_tag("tasks");
        bus.emit("tasks:changed", {
            "action": "delete", "id": id
        });
        logger.info("tasks", "task deleted", {
            "id": id
        });
        return true;
    }

    public fn clear_completed(self) -> int {
        let all = self.repo.list_all();
        let kept = [];
        let removed = 0;
        for item in all {
            if item.has("done") and item["done"] == true {
                removed += 1;
            } else {
                kept.push(item);
            }
        }
        if removed > 0 {
            self.repo.save_all(kept);
            self.cache.invalidate_tag("tasks");
            bus.emit("tasks:changed", {
                "action": "clear_done", "count": removed
            });
        }
        return removed;
    }

    public fn reset_demo_data(self) -> list {
        self.repo.reset_store();
        self.cache.invalidate_tag("tasks");
        let fresh = self.seed_defaults();
        bus.emit("tasks:changed", {
            "action": "reset"
        });
        return fresh;
    }

    public fn stats(self) -> map {
        let all = self.all_tasks();
        let done = 0;
        let high = 0;
        for item in all {
            if item.has("done") and item["done"] == true {
                done += 1;
            }
            if item.has("priority") and string(item["priority"]) == "high" {
                high += 1;
            }
        }
        let cstats = self.cache.stats();
        return {
            "total": all.len(),
            "done": done,
            "pending": all.len() - done,
            "high": high,
            "cache_hits": int(cstats["hits"]),
            "cache_misses": int(cstats["misses"]),
        };
    }

    public fn sync_remote_async(self, cb_name: string) -> bool {
        logger.info("tasks", "sync requested", {
            "cached": self.cache.stats()["size"]
        });
        return http.get_async("https://httpbin.org/get", cb_name);
    }
}
