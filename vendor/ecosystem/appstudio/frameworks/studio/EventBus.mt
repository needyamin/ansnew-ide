// studio/EventBus.mt
// Decoupled publish/subscribe event bus for Model/Service/Controller coordination.

let next_sub_id = 1;
let subscribers = [];

public fn on(topic: string, handler) -> int {
    let t = string(topic).trim();
    if t == "" or handler == null {
        return 0;
    }
    let id = next_sub_id;
    next_sub_id += 1;
    subscribers.push({
        "id": id,
        "topic": t,
        "handler": handler,
        "once": false,
    });
    return id;
}

public fn once(topic: string, handler) -> int {
    let t = string(topic).trim();
    if t == "" or handler == null {
        return 0;
    }
    let id = next_sub_id;
    next_sub_id += 1;
    subscribers.push({
        "id": id,
        "topic": t,
        "handler": handler,
        "once": true,
    });
    return id;
}

public fn off(sub_id: int) -> bool {
    let i = 0;
    while i < subscribers.len() {
        if int(subscribers[i]["id"]) == sub_id {
            subscribers.remove_at(i);
            return true;
        }
        i += 1;
    }
    return false;
}

public fn emit(topic: string, payload = null) -> int {
    let t = string(topic).trim();
    if t == "" {
        return 0;
    }
    let snap = [];
    for s in subscribers {
        if string(s["topic"]) == t {
            snap.push(s);
        }
    }
    let fired = 0;
    for s in snap {
        if s["once"] == true {
            off(int(s["id"]));
        }
        let h = s["handler"];
        try {
            h(payload);
            fired += 1;
        } catch (_e) {
            let _ = _e;
        }
    }
    return fired;
}

public fn listener_count(topic: string) -> int {
    let t = string(topic).trim();
    let count = 0;
    for s in subscribers {
        if string(s["topic"]) == t {
            count += 1;
        }
    }
    return count;
}

public fn topics() -> list {
    let seen = {
    };
    let out = [];
    for s in subscribers {
        let t = string(s["topic"]);
        if not seen.has(t) {
            seen[t] = true;
            out.push(t);
        }
    }
    return out;
}

public fn clear(topic: string = "") {
    let t = string(topic).trim();
    if t == "" {
        subscribers = [];
        return;
    }
    let kept = [];
    for s in subscribers {
        if string(s["topic"]) != t {
            kept.push(s);
        }
    }
    subscribers = kept;
}
