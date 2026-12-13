// framework/Events/Event.mt
// Spid3rWeb Event Dispatcher
//
// A synchronous, in-process publish/subscribe bus. Decouples side effects
// from core actions — a controller dispatches "user.registered" and never
// needs to know that a welcome-mailer or an analytics sink is listening.
//
// API (via the global `Event` facade, or `new EventDispatcher()` in tests):
//   Event.listen(name, handler)         handler(payload, event_name) -> any
//   Event.once(name, handler)           fires a single time, then unregisters
//   Event.dispatch(name, payload)       fire all matching listeners; returns
//                                       a list of their return values
//   Event.has_listeners(name)           exact or wildcard match
//   Event.count_listeners(name)         how many listeners would fire
//   Event.forget(name)                  remove all listeners for that exact
//                                       name or wildcard pattern
//   Event.subscribe(subscriber)         class-based grouping: the subscriber
//                                       must expose subscribe(dispatcher)
//   Event.flush()                       remove everything
//
// Wildcards: a pattern ending in "*" matches any event with that prefix —
//   Event.listen("user.*", handler) fires for "user.created", "user.deleted".
// Only trailing "*" is supported; mid-pattern globs are intentionally not.
//
// Semantics:
//   - Handlers receive exactly two arguments: (payload, event_name).
//   - Exact listeners fire first (registration order), then wildcard
//     listeners (pattern registration order, then their registration order).
//   - Listeners run synchronously on the dispatching task. Errors propagate
//     to the caller — wrap dispatch in try/catch when fire-and-forget is
//     wanted. A throwing listener stops later listeners: this is deliberate,
//     silent failure is a bug factory.
//   - Dispatch is safe from any task; there is no shared mutable state
//     beyond the listener registry itself.

/// Thread-safe synchronous event pub/sub bus supporting exact names, trailing `*` wildcards, `once`, and subscribers.
public class EventDispatcher {
    private let listeners;  // name-or-pattern -> list of map("id", int, "handler", fn, "once", bool)
    private let next_id;  // monotonically increasing registration id
    private let lock;

    fn new () {
        self.listeners = {
        };
        self.next_id = 1;
        self.lock = mutex(true);
    }

    public fn listen(self, name: string, handler: any) -> EventDispatcher {
        self.register(name, handler, false);
        return self;
    }

    public fn once(self, name: string, handler: any) -> EventDispatcher {
        self.register(name, handler, true);
        return self;
    }

    fn register(self, name: string, handler: any, once_flag: bool) {
        let _g = self.lock.lock();
        try {
            if not self.listeners.has(name) {
                self.listeners[name] = [];
            }
            self.listeners[name].push({
                "id": self.next_id, "handler": handler, "once": once_flag
            });
            self.next_id += 1;
        } finally {
            self.lock.unlock();
        }
    }

    // Does a registered pattern cover this event name? Exact keys match
    // trivially; patterns must end in "*".
    fn pattern_matches(self, pattern: string, name: string) -> bool {
        let _ = self;
        if pattern == name {
            return true;
        }
        let n = len(pattern);
        if n > 0 and pattern.slice(n - 1, n) == "*" {
            return name.starts_with(pattern.slice(0, n - 1));
        }
        return false;
    }

    // Collect an immutable snapshot of listeners that would fire, in firing order.
    fn matching(self, name: string) {
        let matched = [];
        let _g = self.lock.lock();
        try {
            if self.listeners.has(name) {
                for h in self.listeners[name] {
                    matched.push(h);
                }
            }
            for (pattern, pat_list) in self.listeners {
                if pattern != name and self.pattern_matches(pattern, name) {
                    for h in pat_list {
                        matched.push(h);
                    }
                }
            }
        } finally {
            self.lock.unlock();
        }
        return matched;
    }

    // Fire all matching listeners outside the registry lock.
    public fn dispatch(self, name: string, payload: any = null) -> list {
        let matched = self.matching(name);
        let results = [];
        let spent = [];  // ids of once-listeners that fired
        for h in matched {
            let f = h["handler"];
            results.push(f(payload, name));
            if h["once"] {
                spent.push(h["id"]);
            }
        }
        for id in spent {
            self.remove_id(id);
        }
        return results;
    }

    fn remove_id(self, id: int) {
        let _g = self.lock.lock();
        try {
            let ks = self.listeners.keys();
            for key in ks {
                if not self.listeners.has(key) {
                    continue;
                }
                let entries = self.listeners[key];
                let kept = [];
                for h in entries {
                    if h["id"] != id {
                        kept.push(h);
                    }
                }
                if kept.len() == 0 {
                    self.listeners.remove(key);
                } else {
                    self.listeners[key] = kept;
                }
            }
        } finally {
            self.lock.unlock();
        }
    }

    public fn has_listeners(self, name: string) -> bool {
        let _g = self.lock.lock();
        try {
            if self.listeners.has(name) {
                return true;
            }
            for (pattern, _entries) in self.listeners {
                if pattern != name and self.pattern_matches(pattern, name) {
                    return true;
                }
            }
            return false;
        } finally {
            self.lock.unlock();
        }
    }

    public fn count_listeners(self, name: string) -> int {
        return self.matching(name).len();
    }

    // Remove every listener registered under exactly this name or pattern.
    public fn forget(self, name: string) -> EventDispatcher {
        let _g = self.lock.lock();
        try {
            if self.listeners.has(name) {
                self.listeners.remove(name);
            }
        } finally {
            self.lock.unlock();
        }
        return self;
    }

    // Class-based listener grouping. The subscriber object must expose a
    // `subscribe(dispatcher)` method that registers its own listeners.
    public fn subscribe(self, subscriber: any) -> EventDispatcher {
        subscriber.subscribe(self);
        return self;
    }

    public fn flush(self) -> EventDispatcher {
        let _g = self.lock.lock();
        try {
            self.listeners = {
            };
            self.next_id = 1;
        } finally {
            self.lock.unlock();
        }
        return self;
    }
}

// Global event facade singleton.
public let Event = new EventDispatcher();
