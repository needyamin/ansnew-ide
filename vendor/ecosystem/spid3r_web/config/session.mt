// config/session.mt
// Spid3rWeb Session Configuration
//
// Consumed by framework/Auth/Auth.mt (server-side session records in the
// `sessions` table) and framework/Request.mt (cookie name). Cookie
// flags/lifetime are applied by framework/Response.mt.

public let config_session = {
    // "database" — sessions table (the only driver in this build)
    "driver": "database",
    "table": "sessions",
    // Seconds of inactivity before a session expires server-side
    "lifetime": 86_400,
    // Browser cookie settings (names overridable via env)
    "cookie_env": "SPID3R_SESSION_COOKIE",
    "cookie": "spid3r_session",
    "store_cookie_env": "SPID3R_SID_COOKIE",
    "store_cookie": "spid3r_sid",
    // Minimum seconds between DB last_activity UPDATEs for sliding expiration
    "touch_interval": 60,
    "path": "/",
    "secure": false,  // true behind HTTPS
    "httponly": true,
    "same_site": "Lax",
    // 1-in-N requests opportunistically purge expired session rows
    "gc_chance": 100
};
