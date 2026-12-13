// workspace/demo/models/Task.mt
// Pure domain model, priority enum, exhaustive match, and Validate rules.

import "studio/Validate" as val;

public enum TaskPriority {
    Low,
    Medium,
    High,
}

public fn priority_from_str(raw: string) -> TaskPriority {
    let low = string(raw).trim().lower();
    if low == "low" {
        return TaskPriority.Low;
    }
    if low == "high" {
        return TaskPriority.High;
    }
    return TaskPriority.Medium;
}

public fn priority_label(p: TaskPriority) -> string {
    return match (p) {
        TaskPriority.Low => "low",
        TaskPriority.Medium => "medium",
        TaskPriority.High => "high",
    };
}

public fn priority_variant(raw: string) -> string {
    return match (priority_from_str(raw)) {
        TaskPriority.Low => "secondary",
        TaskPriority.Medium => "primary",
        TaskPriority.High => "danger",
    };
}

public fn make_task(
    id: string,
    title: string,
    priority: string = "medium",
    tag: string = "General",
    notes: string = "",
    done: bool = false
) -> map {
    let p_norm = priority_label(priority_from_str(priority));
    return {
        "id": id,
        "title": title,
        "done": done,
        "priority": p_norm,
        "tag": tag,
        "notes": notes,
    };
}

public fn validate_task_input(title: string, priority: string = "medium", notes: string = "") -> map {
    let clean_title = string(title).trim();
    let p_norm = string(priority).trim().lower();
    let v = val.validator()
    .field(
        "title",
        clean_title,
        [
        (x) => val.required(x, "Task title cannot be empty"),
        (x) => val.min_len(x, 2, "Task title must be at least 2 characters"),
        (x) => val.max_len(x, 120, "Task title cannot exceed 120 characters"),
        ]
    )
    .field(
        "priority",
        p_norm,
        [
        (x) => val.one_of(
            x,
            ["low",
            "medium",
            "high"],
            "Priority must be low, medium, or high"
        ),
        ]
    )
    .field(
        "notes",
        notes,
        [
        (x) => val.max_len(x, 1000, "Notes cannot exceed 1000 characters"),
        ]
    );
    return v.to_result({
        "title": clean_title,
        "priority": p_norm,
        "notes": string(notes),
    });
}
