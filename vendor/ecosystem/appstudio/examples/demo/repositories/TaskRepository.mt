// workspace/demo/repositories/TaskRepository.mt
// Repository contract and Store-backed implementation (MemoryStore or FileStore).

public interface TaskRepo {
    fn list_all(self) -> list;
    fn save_all(self, items: list);
    fn next_id(self) -> string;
    fn reset_store(self);
}

public class StoreTaskRepo implements TaskRepo {
    private let store;

    fn new (backing_store) {
        self.store = backing_store;
    }

    public fn list_all(self) -> list {
        let raw = self.store.get("tasks", []);
        if type_of(raw) == "list" {
            return raw;
        }
        return [];
    }

    public fn save_all(self, items: list) {
        self.store.set("tasks", items);
    }

    public fn next_id(self) -> string {
        let cur = int(self.store.get("next_seq", 3)) + 1;
        self.store.set("next_seq", cur);
        return "tx" + string(cur);
    }

    public fn reset_store(self) {
        self.store.remove("tasks");
        self.store.remove("next_seq");
    }
}
