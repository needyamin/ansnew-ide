// config/microservices.mt
// Opt-in microservice discovery, authentication, and messaging defaults.

public let config_microservices = {
    "auth_mode": "hmac",
    "secret_env": "SPID3R_SERVICE_SECRET",
    "max_clock_skew_seconds": 300,
    "dns_template": "",
    "heartbeat_file": "storage/framework/service_registry.json",
    "heartbeat_ttl_seconds": 60,
    "default_retries": 2,
    "default_retry_backoff_ms": 75,
    "circuit_threshold": 5,
    "circuit_reset_ms": 15_000,
    "services": {
    }
};
