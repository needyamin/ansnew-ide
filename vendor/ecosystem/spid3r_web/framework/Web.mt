// framework/Web.mt
// Spid3rWeb Single-Import Barrel Module
//
// Build complete apps or microservices with a single import:
//   import "framework/Web";
//   let app = web();
//   let Post = model("posts", {"fillable": ["title", "body"]});
//   app.get("/api/posts", req => Post.paginate(req.page(), req.per_page()));
//   app.listen(8000);

import "framework/Foundation/Application";
import "framework/Http/Router";
import "framework/Http/Request";
import "framework/Http/Response";
import "framework/Http/Controller";
import "framework/Http/Middleware";
import "framework/Http/Validator";
import "framework/Http/Resource";
import "framework/Http/HttpException";
import "framework/Database/DB";
import "framework/Database/Schema";
import "framework/Database/Model";
import "framework/Database/ModelRepository";
import "framework/View/BD";
import "framework/Auth/Auth";
import "framework/Auth/Hash";
import "framework/Auth/Jwt";
import "framework/Cache/Cache";
import "framework/Foundation/Config";
import "framework/Events/Event";
import "framework/Log/Log";
import "framework/Mail/Mail";
import "framework/Queue/Queue";
import "framework/Filesystem/Storage";
import "framework/Testing/TestClient";

// ----------------------------------------------------------------------------
// Application, Router, Model & TestClient Factories
// ----------------------------------------------------------------------------

/// Create a new Spid3rWeb Application kernel rooted at `base_path`.
/// Pass `{"isolated": true}` for an isolated Router instance.
public fn web(base_path: string = ".", opts: any = null) -> Application {
    return new Application(base_path, opts);
}

/// Create an isolated sub-Router suitable for mounting on an Application.
public fn router() -> Router {
    return new Router();
}

/// Generate a URL for a named route with optional parameter substitution.
public fn route(name: string, params: any = null) -> string {
    return Route.url(name, params);
}

/// Create a zero-boilerplate ModelRepository for `table_name`.
public fn model(table_name: string, opts: map = {
}) -> ModelRepository {
    return new ModelRepository(table_name, opts);
}

/// Abort the active request with a typed HTTP status code and optional errors.
public fn abort(status: int, message: string = "", errors: any = null) {
    abort_http(status, message, errors);
}

/// Create a fluent in-memory TestClient bound to `app`.
public fn test_client(app: any) -> TestClient {
    return new TestClient(app);
}

// ----------------------------------------------------------------------------
// Response & View Helpers
// ----------------------------------------------------------------------------

/// Build a JSON Response with the given payload and HTTP status code.
public fn send_json(data: any, status: int = 200) -> Response {
    return json(data, status);
}

/// Build an HTML Response with security headers applied.
public fn send_html(content: string, status: int = 200) -> Response {
    return html(content, status);
}

/// Build a plain-text Response with UTF-8 content type.
public fn send_text(content: string, status: int = 200) -> Response {
    return text(content, status);
}

/// Check whether `val` is a `Response` instance (Spid3r v1.5.6 `type_of` safe).
public fn is_response(val: any) -> bool {
    return is_response_value(val);
}

/// Safe map lookup with fallback value.
public fn map_get(m: any, key: string, default_val: any = null) -> any {
    return safe_map_get(m, key, default_val);
}

/// Build an HTTP redirect Response to `url` with default status 302.
public fn redirect_to(url: string, status: int = 302) -> Response {
    return redirect(url, status);
}

/// Build a chunked streaming HTTP Response backed by a callback or list.
public fn send_stream(
    source: any,
    content_type: string = "application/octet-stream",
    status: int = 200
) -> Response {
    return stream(source, content_type, status);
}

/// Build a Server-Sent Events (text/event-stream) Response.
public fn send_sse(source: any, status: int = 200) -> Response {
    return sse(source, status);
}

/// Render a SpiderBD v2 template by dot-notation view name.
public fn render_view(view_name: string, data: any = null) -> Response {
    return view(view_name, data);
}

/// Return the global SpiderBD v2 view engine instance.
public fn views() -> BD {
    return global_bd;
}

// ----------------------------------------------------------------------------
// Subsystem Accessors
// ----------------------------------------------------------------------------

/// Return the DB facade, or a QueryBuilder scoped to `table` if non-empty.
public fn db(table: string = "") -> any {
    if table != "" {
        return DB.table(table);
    }
    return DB;
}

/// Return the Schema DDL builder facade.
public fn schema() -> SchemaBuilder {
    return Schema;
}

/// Return the Cache manager facade.
public fn cache() -> CacheManager {
    return Cache;
}

/// Return the global Auth manager facade.
public fn auth() -> AuthManager {
    return Auth;
}

/// Return the HS256 Jwt token engine.
public fn jwt() -> JwtEngine {
    return Jwt;
}

/// Return the Argon2id/Bcrypt password Hash manager.
public fn hash() -> HashManager {
    return Hash;
}

/// Return the thread-safe Log manager facade.
public fn log() -> LogManager {
    return Log;
}

/// Return the background Queue manager facade.
public fn queue() -> QueueManager {
    return Queue;
}

/// Return the Mail delivery facade.
public fn mail() -> Mailer {
    return Mail;
}

/// Return the Storage manager, or a configured disk when `disk_name` is non-empty.
public fn storage(disk_name: string = "") -> any {
    if disk_name != "" {
        return Storage.disk(disk_name);
    }
    return Storage;
}

/// Return the global synchronous Event dispatcher.
public fn events() -> EventDispatcher {
    return Event;
}

/// Return the Config repository, or resolve a dot-notation key when `key` is non-empty.
public fn config(key: string = "", default_val: any = null) -> any {
    if key != "" {
        return Config.get(key, default_val);
    }
    return Config;
}
