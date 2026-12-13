// framework/Http/ValidatorRules.mt
// Field validation predicates and individual rule evaluators.

import "framework/Database/DB";

public fn is_valid_email(val_str: string) -> bool {
    if val_str.len() < 3 or val_str.len() > 254 {
        return false;
    }
    if val_str.contains(" ") or val_str.contains("\t") or val_str.contains("\r") or val_str.contains("\n") {
        return false;
    }
    let at_parts = val_str.split("@");
    if at_parts.len() != 2 {
        return false;
    }
    let user = at_parts[0];
    let domain = at_parts[1];
    if user.len() == 0 or user.len() > 64 {
        return false;
    }
    if user.starts_with(".") or user.ends_with(".") or user.contains("..") {
        return false;
    }
    if domain.len() == 0 or domain.len() > 255 {
        return false;
    }
    if domain.starts_with(".") or domain.ends_with(".") or domain.contains("..") or not domain.contains(".") {
        return false;
    }

    let allowed_user_chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.!#$%&'*+-/=?^_`{|}~";
    for ch in user.split("") {
        if not allowed_user_chars.contains(ch) {
            return false;
        }
    }

    let dot_parts = domain.split(".");
    if dot_parts.len() < 2 {
        return false;
    }
    let allowed_domain_chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-";
    for label in dot_parts {
        if label.len() == 0 or label.len() > 63 {
            return false;
        }
        if label.starts_with("-") or label.ends_with("-") {
            return false;
        }
        for ch in label.split("") {
            if not allowed_domain_chars.contains(ch) {
                return false;
            }
        }
    }

    let tld = dot_parts[dot_parts.len() - 1];
    if tld.len() < 2 {
        return false;
    }
    let digits = "0123456789";
    let all_digits = true;
    for ch in tld.split("") {
        if not digits.contains(ch) {
            all_digits = false;
        }
    }
    return not all_digits;
}

public fn is_valid_url(val_str: string) -> bool {
    if val_str.contains(" ") or val_str.contains("\t") or val_str.contains("\r") or val_str.contains("\n") {
        return false;
    }
    let rest = "";
    if val_str.starts_with("https://") {
        rest = val_str.slice(8, val_str.len());
    } elif val_str.starts_with("http://") {
        rest = val_str.slice(7, val_str.len());
    } else {
        return false;
    }
    if rest.len() == 0 or rest.starts_with("/") or rest.starts_with(".") {
        return false;
    }
    return true;
}

public fn is_valid_uuid(val_str: string) -> bool {
    if val_str.len() != 36 {
        return false;
    }
    let parts = val_str.lower().split("-");
    if parts.len() != 5 {
        return false;
    }
    if parts[0].len() != 8 or parts[1].len() != 4 or parts[2].len() != 4 or parts[3].len() != 4 or parts[4].len() != 12 {
        return false;
    }
    let hex_chars = "0123456789abcdef-";
    for ch in val_str.lower().split("") {
        if not hex_chars.contains(ch) {
            return false;
        }
    }
    return true;
}

fn contains_only(s: string, allowed: string) -> bool {
    for ch in s.split("") {
        if not allowed.contains(ch) {
            return false;
        }
    }
    return true;
}

// Evaluate one validation rule. Returns true if a validation error was added.
public fn evaluate_rule(
    req,
    validator,
    field: string,
    val,
    val_str: string,
    coerce_to: string,
    rule_name: string,
    rule_arg: string
) -> bool {
    if rule_name == "required" {
        if val == null or (type_of(val) == "string" and val_str == "") or (type_of(val) == "list" and val.len() == 0) {
            validator.add_error(field, "The {field} field is required.");
            return true;
        }
        return false;
    }
    if rule_name == "min" {
        if val_str != "" and val_str.len() < int(rule_arg) {
            validator.add_error(field, "The {field} must be at least {rule_arg} characters.");
            return true;
        }
        return false;
    }
    if rule_name == "max" {
        if val_str != "" and val_str.len() > int(rule_arg) {
            validator.add_error(field, "The {field} must not exceed {rule_arg} characters.");
            return true;
        }
        return false;
    }
    if rule_name == "between" {
        if val_str != "" and rule_arg.contains(",") {
            let b_parts = rule_arg.split(",");
            let lo_s = b_parts[0].trim();
            let hi_s = b_parts[1].trim();
            let low = float(lo_s);
            let high = float(hi_s);
            if coerce_to == "int" or coerce_to == "float" {
                try {
                    let n = float(val_str);
                    if n < low or n > high {
                        validator.add_error(field, "The {field} must be between {lo_s} and {hi_s}.");
                        return true;
                    }
                } catch (_e) {
                    validator.add_error(field, "The {field} must be a number.");
                    return true;
                }
            } elif float(val_str.len()) < low or float(val_str.len()) > high {
                validator.add_error(
                    field,
                    "The {field} must be between {lo_s} and {hi_s} characters."
                );
                return true;
            }
        }
        return false;
    }
    if rule_name == "min_value" or rule_name == "max_value" {
        if val_str != "" {
            let num = 0.0;
            try {
                num = float(val_str);
            } catch (_e) {
                validator.add_error(field, "The {field} must be a number.");
                return true;
            }
            if rule_name == "min_value" and num < float(rule_arg) {
                validator.add_error(field, "The {field} must be at least {rule_arg}.");
                return true;
            }
            if rule_name == "max_value" and num > float(rule_arg) {
                validator.add_error(field, "The {field} must not be greater than {rule_arg}.");
                return true;
            }
        }
        return false;
    }
    if rule_name == "numeric" or rule_name == "float" {
        if val_str != "" {
            try {
                let _f = float(val_str);
            } catch (_e) {
                validator.add_error(field, "The {field} must be a number.");
                return true;
            }
        }
        return false;
    }
    if rule_name == "integer" or rule_name == "int" {
        if val_str != "" {
            try {
                let _i = int(val_str);
            } catch (_e) {
                validator.add_error(field, "The {field} must be an integer.");
                return true;
            }
        }
        return false;
    }
    if rule_name == "email" {
        if val_str != "" and not is_valid_email(val_str) {
            validator.add_error(field, "The {field} must be a valid email address.");
            return true;
        }
        return false;
    }
    if rule_name == "url" {
        if val_str != "" and not is_valid_url(val_str) {
            validator.add_error(field, "The {field} must be a valid URL.");
            return true;
        }
        return false;
    }
    if rule_name == "uuid" {
        if val_str != "" and not is_valid_uuid(val_str) {
            validator.add_error(field, "The {field} must be a valid UUID.");
            return true;
        }
        return false;
    }
    if rule_name == "regex" {
        if val_str != "" and rule_arg != "" and not regex_match(rule_arg, val_str) {
            validator.add_error(field, "The {field} format is invalid.");
            return true;
        }
        return false;
    }
    if rule_name == "array" or rule_name == "list" {
        if val != null and type_of(val) != "list" {
            validator.add_error(field, "The {field} must be a list.");
            return true;
        }
        return false;
    }
    if rule_name == "map" {
        if val != null and type_of(val) != "map" {
            validator.add_error(field, "The {field} must be a map.");
            return true;
        }
        return false;
    }
    if rule_name == "unique" or rule_name == "exists" {
        if val_str != "" and rule_arg != "" {
            let parts = rule_arg.split(",");
            let tbl = parts[0].trim();
            let col = field;
            if parts.len() > 1 and parts[1].trim() != "" {
                col = parts[1].trim();
            }
            let q = DB.table(tbl).where(col, "=", val_str);
            if rule_name == "unique" and parts.len() > 2 and parts[2].trim() != "" {
                q.where("id", "!=", parts[2].trim());
            }
            let hit = q.exists();
            if rule_name == "unique" and hit {
                validator.add_error(field, "The {field} has already been taken.");
                return true;
            }
            if rule_name == "exists" and not hit {
                validator.add_error(field, "The selected {field} does not exist.");
                return true;
            }
        }
        return false;
    }
    if rule_name == "confirmed" {
        let conf_val = req.input("{field}_confirmation", null);
        let conf_str = "";
        if conf_val != null {
            conf_str = string(conf_val).trim();
        }
        if val_str != conf_str {
            validator.add_error(field, "The {field} confirmation does not match.");
            return true;
        }
        return false;
    }
    if rule_name == "same" {
        let same_val = req.input(rule_arg, null);
        let same_str = "";
        if same_val != null {
            same_str = string(same_val).trim();
        }
        if val_str != same_str {
            validator.add_error(field, "The {field} and {rule_arg} must match.");
            return true;
        }
        return false;
    }
    if rule_name == "in" {
        if val_str != "" {
            let matched = false;
            for a in rule_arg.split(",") {
                if a.trim() == val_str {
                    matched = true;
                }
            }
            if not matched {
                validator.add_error(field, "The selected {field} is invalid.");
                return true;
            }
        }
        return false;
    }
    if rule_name == "boolean" or rule_name == "bool" {
        if val_str != "" {
            let bl = val_str.lower();
            if bl != "true" and bl != "false" and bl != "1" and bl != "0" and bl != "yes" and bl != "no" {
                validator.add_error(field, "The {field} field must be true or false.");
                return true;
            }
        }
        return false;
    }
    if rule_name == "alpha" {
        if val_str != "" and not contains_only(
            val_str,
            "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
        ) {
            validator.add_error(field, "The {field} must only contain letters.");
            return true;
        }
        return false;
    }
    if rule_name == "alphanumeric" or rule_name == "alpha_num" {
        if val_str != "" and not contains_only(
            val_str,
            "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
        ) {
            validator.add_error(field, "The {field} must only contain letters and numbers.");
            return true;
        }
    }
    return false;
}
