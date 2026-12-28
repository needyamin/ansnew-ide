// workspace/fmsp/repositories/ConnectionRepository.mt
// Repository contract and Store-backed implementation for saved connections.

public interface ConnRepo {
    fn list_all(self) -> list;
    fn save_all(self, items: list);
    fn next_id(self) -> string;
    fn reset_store(self);
    fn list_favorites(self) -> list;
    fn save_favorites(self, items: list);
    fn list_recents(self) -> list;
    fn save_recents(self, items: list);
    fn load_vfs(self) -> map;
    fn save_vfs(self, vfs: map);
}

public class StoreConnRepo implements ConnRepo {
    private let store;

    fn new (backing_store) {
        self.store = backing_store;
    }

    public fn list_all(self) -> list {
        let raw = self.store.get("connections", []);
        if type_of(raw) == "list" {
            return raw;
        }
        return [];
    }

    public fn save_all(self, items: list) {
        self.store.set("connections", items);
    }

    public fn next_id(self) -> string {
        let cur = int(self.store.get("conn_seq", 0)) + 1;
        self.store.set("conn_seq", cur);
        return "cn" + string(cur);
    }

    public fn reset_store(self) {
        self.store.remove("connections");
        self.store.remove("conn_seq");
    }

    public fn list_favorites(self) -> list {
        let raw = self.store.get("favorites", []);
        if type_of(raw) == "list" {
            return raw;
        }
        return [];
    }

    public fn save_favorites(self, items: list) {
        self.store.set("favorites", items);
    }

    public fn list_recents(self) -> list {
        let raw = self.store.get("recents", []);
        if type_of(raw) == "list" {
            return raw;
        }
        return [];
    }

    public fn save_recents(self, items: list) {
        self.store.set("recents", items);
    }

    public fn load_vfs(self) -> map {
        let raw = self.store.get("vfs_tree", {});
        if type_of(raw) == "map" {
            return raw;
        }
        return {};
    }

    public fn save_vfs(self, vfs: map) {
        self.store.set("vfs_tree", vfs);
    }
}
