// studio/State.mt
// Reactive app state: a plain key/value store. Every dispatched UI event is
// followed by a page re-render, so mutating state in a handler is enough.

import "Util" as U;

let store = {
};
let rev = 0;

/// Monotonic mutation counter incremented on every state write (used by App lifecycle hooks).
public fn revision() -> int {
    return rev;
}

/// Read a value as a deep defensive copy (null when unset).
public fn get(k: string) -> any {
    if store.has(k) {
        return U.deep_copy(store[k]);
    }
    return null;
}

/// Read with a default (deep defensive copy when set).
public fn get_or(k: string, dflt) -> any {
    if store.has(k) {
        return U.deep_copy(store[k]);
    }
    return dflt;
}

/// Write a value (stored as a deep defensive copy). Takes effect on the next render.
public fn set(k: string, v) {
    store[k] = U.deep_copy(v);
    rev += 1;
}

/// Apply a function to a value in place: state.update("count", x => x + 1).
public fn update(k: string, f) {
    store[k] = U.deep_copy(f(get_or(k, null)));
    rev += 1;
}

/// Number helpers.
public fn incr(k: string, by: int = 1) {
    store[k] = int(get_or(k, 0)) + by;
    rev += 1;
}

/// Read a list value as a deep defensive copy (default []).
public fn get_list(k: string) -> list {
    if store.has(k) {
        let v = store[k];
        if type_of(v) == "list" {
            return U.deep_copy(v);
        }
    }
    return [];
}

/// Read a map value as a deep defensive copy (default {}).
public fn get_map(k: string) -> map {
    if store.has(k) {
        let v = store[k];
        if type_of(v) == "map" {
            return U.deep_copy(v);
        }
    }
    return {
    };
}

/// Fast read-only list access for views (skips deep_copy; callers must not mutate).
public fn peek_list(k: string) -> list {
    if store.has(k) {
        let v = store[k];
        if type_of(v) == "list" {
            return v;
        }
    }
    return [];
}

/// Fast read-only map access for views (skips deep_copy; callers must not mutate).
public fn peek_map(k: string) -> map {
    if store.has(k) {
        let v = store[k];
        if type_of(v) == "map" {
            return v;
        }
    }
    return {
    };
}

/// Remove a key.
public fn drop(k: string) {
    if store.has(k) {
        store.remove(k);
        rev += 1;
    }
}

/// Reset all state keys.
public fn reset() {
    store = {
    };
    rev += 1;
}

/// Whole-store snapshot as a deep defensive copy (used by Storage sync + tests).
public fn snapshot() -> map {
    return U.deep_copy(store);
}

/// Replace the whole store as a deep defensive copy (used on boot restore).
public fn restore(s: map) {
    if s != null and type_of(s) == "map" {
        store = U.deep_copy(s);
    } else {
        store = {
        };
    }
    rev += 1;
}
