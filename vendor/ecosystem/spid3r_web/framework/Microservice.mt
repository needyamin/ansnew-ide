// framework/Microservice.mt
// Spid3rWeb v2.0 Opt-In Lightweight Microservice Barrel
//
// Monoliths never import this module and pay zero overhead.
// Microservices import `"framework/Microservice"` and launch with minimal boilerplate.

import "framework/Http/Response";
import "framework/Http/HttpException";
import "framework/Microservice/ServiceAuth";
import "framework/Microservice/ServiceRegistry";
import "framework/Microservice/ServiceClient";
import "framework/Microservice/ModuleBus";
import "framework/Microservice/MessageBus";
import "framework/Microservice/HealthCheck";
import "framework/Microservice/ServiceApp";

/// Create a minimal-boilerplate microservice with health/readiness/metrics, discovery,
/// signed inter-service calls, unified ModuleBus RPC, and pub/sub messaging.
public fn service(name: string, opts: any = null) -> ServiceApp {
    return new ServiceApp(name, opts);
}

public fn service_registry(opts: any = null) -> ServiceRegistry {
    return new ServiceRegistry(opts);
}

public fn module_bus(caller_name: string = "app", registry: any = null, opts: any = null) -> ModuleBus {
    return new ModuleBus(caller_name, registry, opts);
}

public fn message_bus(opts: any = null) -> MessageBus {
    return new MessageBus(opts);
}

public fn api_ok(data: any, meta: any = null) -> Response {
    return make_api_ok(data, meta);
}

public fn api_created(data: any) -> Response {
    return make_api_created(data);
}

public fn api_no_content() -> Response {
    return make_api_no_content();
}

public fn api_error(message: string, status: int = 400, errors: any = null, code: string = "") -> Response {
    return make_api_error(message, status, errors, code);
}

public fn abort(status: int, message: string = "", errors: any = null) {
    abort_http(status, message, errors);
}
