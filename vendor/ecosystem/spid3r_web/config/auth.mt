// config/auth.mt
// Spid3rWeb Authentication Configuration
//
// Consumed by framework/Auth/Auth.mt and framework/Auth/Hash.mt.
// The active table/columns and hashing driver are resolved at runtime.

fn _auth_env_str(key: string, fallback: string) -> string {
    let v = env(key);
    if v.is_some() {
        let s = string(v.unwrap()).trim().lower();
        if s != "" {
            return s;
        }
    }
    return fallback;
}

public let config_auth = {
    // Active guard: "session" (cookie) | "token" (API Bearer)
    "default": "session",
    "hashing": {
        "driver": _auth_env_str("SPID3R_HASH_DRIVER", "argon2id"),
        "driver_env": "SPID3R_HASH_DRIVER",
        "bcrypt": {
            "rounds": 10
        }
        ,
        "argon2": {
            "variant": "id",
            "time_cost": 2,
            "memory_cost": 19_456,
            "parallelism": 1,
            "key_len": 32
        }
    }
    ,
    "guards": {
        "session": {
            "driver": "session",
            "table": "users",
            "username_column": "email",
            "password_column": "password",
            "provider": "users"
        }
        ,
        "token": {
            "driver": "token",
            "table": "users",
            "provider": "users"
        }
    }
    ,
    "providers": {
        "users": {
            "driver": "database",
            "table": "users"
        }
    }
    ,
    "passwords": {
        "reset_expire": 3_600,  // seconds a reset token stays valid
        "reset_throttle": 60  // min seconds between reset requests
    }
    ,
    "throttle": {
        "enabled": true,
        "max_attempts": 5,
        "decay_seconds": 300
    }
};
