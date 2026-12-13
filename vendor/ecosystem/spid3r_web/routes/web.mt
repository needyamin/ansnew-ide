// routes/web.mt
// Spid3rWeb Web Application Route Registrations

import "framework/Http/Router";
import "app/Controllers/HomeController";

public fn register_web_routes() {
    let home = new HomeController();
    Route.get("/", fn(req) {
        return home.index(req);
    }).name("welcome");
    Route.get("/health", fn(req) {
        return home.health(req);
    }).name("health");
    Route.get("/info", fn(req) {
        return home.info(req);
    }).name("info");
}
