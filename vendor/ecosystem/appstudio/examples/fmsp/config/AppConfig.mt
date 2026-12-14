// workspace/fmsp/config/AppConfig.mt
// Typed configuration and runtime constants for FMSP (File Manager by Spid3r).

public const APP_NAME = "FMSP";
public const BUNDLE_ID = "sh.appstudio.fmsp";
public const APP_VERSION = "1.0.0";
public const PRIMARY_COLOR = "#004E99";
public const THEME_MODE = "light";
public const SCHEMA_VERSION = 1;
public const CACHE_TTL_MS = 30000;

/// Default remote directory shown after connecting to an FTP server.
public const REMOTE_ROOT = "/";

/// Per-operation timeout handed to the netstack transfer layer (curl --max-time).
public const TRANSFER_TIMEOUT_MS = 30000;

/// Saved connection fields never exceed these bounds (also enforced by Validate).
public const MAX_LABEL_LEN = 60;
public const MAX_URL_LEN = 300;
public const MAX_USER_LEN = 120;
public const MAX_PATH_LEN = 500;

/// Persistent storage dir. Uses the per-user roaming profile (%APPDATA%\FMSP\storage)
/// so a packaged exe never writes folders next to itself; falls back to ./storage in dev.
public fn data_dir() -> string {
    let ad = env("APPDATA");
    if string(ad) == "none" {
        return "storage";
    }
    let p = string(ad.unwrap());
    if p.trim() == "" {
        return "storage";
    }
    return p.replace("\\", "/") + "/FMSP/storage";
}

/// Local staging dir used for remote downloads; created on boot.
public fn downloads_dir() -> string {
    return data_dir() + "/downloads";
}
