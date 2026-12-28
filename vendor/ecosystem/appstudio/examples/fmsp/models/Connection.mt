// workspace/fmsp/models/Connection.mt
// Pure domain model for saved FTP connections, validation, and
// target-URL building for the netstack transfer layer.

import "studio/Validate" as val;
import "studio/Errors" as errors;
import "config/AppConfig" as cfg;

public const DEFAULT_PORT = 21;

public fn make_connection(
    id: string,
    label: string,
    host: string,
    port: int = 21,
    user: string = "",
    pass: string = ""
) -> map {
    return {
        "id": id,
        "label": label,
        "host": host,
        "port": port,
        "user": user,
        "pass": pass,
    };
}

public fn validate_connection_input(
    label: string,
    host: string,
    port: string = "",
    user: string = "",
    pass: string = ""
) -> map {
    let clean_label = string(label).trim();
    let clean_host = string(host).trim();
    let clean_port = string(port).trim();
    let clean_user = string(user).trim();
    let v = val.validator()
    .field(
        "label",
        clean_label,
        [
        (x) => val.required(x, "Connection name cannot be empty"),
        (x) => val.max_len(x, cfg.MAX_LABEL_LEN, "Connection name is too long"),
        ]
    )
    .field(
        "host",
        clean_host,
        [
        (x) => val.required(x, "Server host cannot be empty"),
        (x) => val.max_len(x, cfg.MAX_URL_LEN, "Server host is too long"),
        ]
    )
    .field(
        "port",
        clean_port,
        [
        (x) => val_port_rule(x),
        ]
    )
    .field(
        "user",
        clean_user,
        [
        (x) => val.max_len(x, cfg.MAX_USER_LEN, "Username is too long"),
        ]
    )
    .field(
        "pass",
        string(pass),
        [
        (x) => val.max_len(x, cfg.MAX_URL_LEN, "Password is too long"),
        ]
    );
    let base_port = DEFAULT_PORT;
    if clean_port != "" and val_digits(clean_port) {
        base_port = int(clean_port);
    }
    let base = {
        "label": clean_label,
        "host": clean_host,
        "port": base_port,
        "user": clean_user,
        "pass": string(pass),
    };
    return v.to_result(base);
}

fn val_port_rule(x) -> string {
    let s = string(x).trim();
    if s == "" {
        return "";
    }
    if not val_digits(s) {
        return "Port must be a number";
    }
    let p = int(s);
    if p < 1 or p > 65535 {
        return "Port must be between 1 and 65535";
    }
    return "";
}

fn val_digits(s: string) -> bool {
    if s.len() == 0 {
        return false;
    }
    let digits = "0123456789";
    let i = 0;
    while i < s.len() {
        if digits.index_of(s.slice(i, i + 1)) < 0 {
            return false;
        }
        i += 1;
    }
    return true;
}

/// Build the full target URL handed to netstack's ft_* operations.
/// User/pass are percent-encoded so they never break curl userinfo parsing.
public fn build_target(conn: map, remote_path: string) -> map {
    let host = string(conn["host"]).trim();
    if host == "" {
        return errors.err_result(errors.make("model", "Server host cannot be empty"));
    }
    if not valid_host(host) {
        return errors.err_result(errors.make("model", "Server host contains invalid characters"));
    }
    let port = DEFAULT_PORT;
    if conn.has("port") and int(conn["port"]) > 0 {
        port = int(conn["port"]);
    }
    let user = string(conn["user"]);
    let pass = string(conn["pass"]);
    let creds = "";
    if user != "" {
        creds = url_enc(user) + ":" + url_enc(pass) + "@";
    }
    let p = string(remote_path);
    if p.trim() == "" {
        p = "/";
    }
    let target = "ftp://" + creds + host + ":" + string(port) + url_enc_path(p);
    return errors.ok_result(target);
}

fn valid_host(host: string) -> bool {
    if host.contains(" ") or host.contains("/") or host.contains("\\") {
        return false;
    }
    if host.contains("@") or host.contains("?") or host.contains("#") {
        return false;
    }
    // A colon is valid only as part of a bracketed IPv6 literal.
    if host.contains(":") {
        return host.starts_with("[") and host.ends_with("]");
    }
    return true;
}

fn url_enc(s: string) -> string {
    // Percent-encode every character except RFC 3986 unreserved characters.
    let safe = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~";
    let out = "";
    let i = 0;
    while i < s.len() {
        let ch = s.slice(i, i + 1);
        if safe.contains(ch) {
            out += ch;
        } else {
            out += "%" + byte_hex(ord(ch));
        }
        i += 1;
    }
    return out;
}

fn byte_hex(v: int) -> string {
    let digits = "0123456789ABCDEF";
    let n = v;
    if n < 0 {
        n = 0;
    }
    if n > 255 {
        n = 255;
    }
    return digits.slice((n / 16), (n / 16) + 1) + digits.slice(n % 16, (n % 16) + 1);
}

fn url_enc_path(p: string) -> string {
    let out = "";
    let i = 0;
    while i < p.len() {
        let ch = p.slice(i, i + 1);
        if ch == "/" or ch == "%" {
            out += ch;
        } else {
            let safe = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~";
            if safe.contains(ch) {
                out += ch;
            } else {
                out += "%" + byte_hex(ord(ch));
            }
        }
        i += 1;
    }
    return out;
}
