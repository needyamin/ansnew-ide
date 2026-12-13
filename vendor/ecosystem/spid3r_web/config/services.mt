// config/services.mt
// Spid3rWeb Third-Party Services Configuration
//
// Convention: every credential is read from the environment at use time via
// a "*_env" key â€” real secrets never live in config files. Resolve with:
//
//   import "framework/Foundation/Env";
//   let key_env = Config.get("services.stripe.secret_env");
//   if env(key_env).is_some() { ... use env(key_env).unwrap() ... }
//
// Nothing here is wired into request handling by default; each integration
// is opt-in for the application layer.

public let config_services = {
    "sms": {
        "default": "log",
        "gateways": {
            "log": {
                "driver": "log"  // logs SMS text instead of sending
            }
            ,
            "http": {
                "driver": "http",
                "endpoint_env": "SPID3R_SMS_ENDPOINT",
                "api_key_env": "SPID3R_SMS_API_KEY"
            }
        }
    }
    ,
    "payments": {
        "sslcommerz": {
            "store_id_env": "SPID3R_SSLCZ_STORE_ID",
            "store_password_env": "SPID3R_SSLCZ_STORE_PASSWORD",
            "sandbox": true
        }
        ,
        "stripe": {
            "key_env": "SPID3R_STRIPE_KEY",
            "secret_env": "SPID3R_STRIPE_SECRET"
        }
    }
    ,
    "oauth": {
        "google": {
            "client_id_env": "SPID3R_GOOGLE_CLIENT_ID",
            "client_secret_env": "SPID3R_GOOGLE_CLIENT_SECRET",
            "redirect": "/auth/google/callback"
        }
    }
};
