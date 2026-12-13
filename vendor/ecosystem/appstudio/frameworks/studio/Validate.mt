// studio/Validate.mt
// Composable field and map validator returning structured Errors.AppError results.

import "Errors" as errors;

public fn required(val, msg: string = "This field is required") -> string {
    if val == null {
        return msg;
    }
    if type_of(val) == "string" and string(val).trim() == "" {
        return msg;
    }
    if type_of(val) == "list" and val.len() == 0 {
        return msg;
    }
    return "";
}

public fn min_len(val, n: int, msg: string = "") -> string {
    let s = if val == null {
        "" } else {
        string(val).trim()
    };
    if s.len() < n {
        if msg != "" {
            return msg;
        }
        return "Must be at least " + string(n) + " characters";
    }
    return "";
}

public fn max_len(val, n: int, msg: string = "") -> string {
    let s = if val == null {
        "" } else {
        string(val).trim()
    };
    if s.len() > n {
        if msg != "" {
            return msg;
        }
        return "Must be at most " + string(n) + " characters";
    }
    return "";
}

public fn email(val, msg: string = "Invalid email address") -> string {
    let s = if val == null {
        "" } else {
        string(val).trim()
    };
    if s == "" or s.contains(" ") or s.contains("\r") or s.contains("\n") {
        return msg;
    }
    let at = s.index_of("@");
    if at <= 0 or at + 3 >= s.len() {
        return msg;
    }
    let dom = s.slice(at + 1, s.len());
    if dom.contains("@") or not dom.contains(".") or dom.starts_with(".") or dom.ends_with(".") {
        return msg;
    }
    return "";
}

public fn url(val, msg: string = "Invalid http(s) URL") -> string {
    let s = if val == null {
        "" } else {
        string(val).trim()
    };
    let low = s.lower();
    if not (low.starts_with("https://") or low.starts_with("http://")) {
        return msg;
    }
    if s.contains(" ") or s.contains("\r") or s.contains("\n") {
        return msg;
    }
    let start = if low.starts_with("https://") {
        8 } else {
        7
    };
    let tail = s.slice(start, s.len());
    if tail == "" or tail.starts_with("/") {
        return msg;
    }
    return "";
}

public fn range_int(val, min_v: int, max_v: int, msg: string = "") -> string {
    if val == null {
        return if msg != "" {
            msg } else {
            "Value must be an integer"
        };
    }
    let n = 0;
    try {
        n = int(val);
    } catch (_e) {
        return if msg != "" {
            msg } else {
            "Value must be an integer"
        };
    }
    if n < min_v or n > max_v {
        if msg != "" {
            return msg;
        }
        return "Must be between " + string(min_v) + " and " + string(max_v);
    }
    return "";
}

public fn one_of(val, allowed: list, msg: string = "") -> string {
    let s = if val == null {
        "" } else {
        string(val)
    };
    for item in allowed {
        if string(item) == s {
            return "";
        }
    }
    if msg != "" {
        return msg;
    }
    return "Must match an allowed option";
}

public fn matches_prefix(val, prefix: string, msg: string = "") -> string {
    let s = if val == null {
        "" } else {
        string(val)
    };
    if not s.starts_with(prefix) {
        if msg != "" {
            return msg;
        }
        return "Must start with " + prefix;
    }
    return "";
}

/// Composable fluent validator accumulating field-level validation failures.
public class Validator {
    private let errs;
    private let order;

    fn new () {
        self.errs = {
        };
        self.order = [];
    }

    public fn field(self, name: string, val, rules: list) -> Validator {
        let key = string(name).trim();
        for rule_fn in rules {
            let err_msg = string(rule_fn(val)).trim();
            if err_msg != "" {
                if not self.errs.has(key) {
                    self.errs[key] = err_msg;
                    self.order.push(key);
                }
                break;
            }
        }
        return self;
    }

    public fn check_rule(self, name: string, ok: bool, msg: string) -> Validator {
        let key = string(name).trim();
        if not ok and not self.errs.has(key) {
            self.errs[key] = string(msg);
            self.order.push(key);
        }
        return self;
    }

    public fn is_valid(self) -> bool {
        return self.order.len() == 0;
    }

    public fn field_errors(self) -> map {
        let out = {
        };
        for k in self.order {
            out[k] = self.errs[k];
        }
        return out;
    }

    public fn first_error(self) -> string {
        if self.order.len() == 0 {
            return "";
        }
        let first_k = string(self.order[0]);
        return first_k + ": " + string(self.errs[first_k]);
    }

    public fn to_result(self, payload = null) -> map {
        if self.is_valid() {
            return errors.ok_result(payload);
        }
        return errors.err_result(
            errors.make(
                "E_VALIDATION",
                self.first_error(),
                json_write(self.field_errors())
            )
        );
    }
}

public fn validator() -> Validator {
    return Validator();
}
