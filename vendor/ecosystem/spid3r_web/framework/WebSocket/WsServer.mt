// framework/WebSocket/WsServer.mt
// Spid3rWeb WebSocket Server
//
// Live, bidirectional WebSocket connections: per-connection protocols AND
// cross-connection fan-out (broadcast, chat relays, notifications) — the
// runtime's independent write half makes concurrent send-while-reading
// safe (requires a runtime from 2026-11-06 or later; see ARCHITECTURE
// NOTES).
//
//   import "framework/WebSocket/WsServer";
//
//   let ws = new WsServer();
//   ws.on_connection(fn(h) {
//       // h is a WebSocket handle: ws_send / ws_recv / ws_close
//       while true {
//           let r = ws_recv(h);
//           if r.is_err() { break; }        // timeout / protocol error
//           let msg = r.unwrap();
//           if msg == null { break; }       // peer closed cleanly
//           ws_send(h, "echo: " + msg);
//       }
//   });
//   ws.listen("127.0.0.1:9001");
//
// Run it alongside the HTTP app (a second process or a spawned task):
//   spawn fn() { ws.listen("127.0.0.1:9001"); return 0; };
//
// ---------------------------------------------------------------------
// ARCHITECTURE NOTES (read before extending)
// ---------------------------------------------------------------------
// - Handshake: the runtime native ws_accept() consumes the client's HTTP
//   Upgrade request and performs the RFC 6455 handshake itself (the runtime
//   has no SHA-1 native, so the framework cannot compute the accept key).
//   Consequence: the request path/headers are NOT visible to framework
//   code. One WsServer per port; route by port, not by path.
// - Cross-connection messaging (broadcast, chat relays, fan-out) works:
//   the runtime gives every plain TCP connection an independent write
//   half, so ws_send/ws_close never block behind another task's ws_recv,
//   and all frame writers serialize on the write-half mutex (frames never
//   interleave). Requires a runtime built AFTER the reader/writer split
//   (spid3r net.rs, 2026-11-06); on older runtimes broadcast will hang.
// - Authentication: use the first-message pattern — require the client to
//   send a credential (session token / signed ticket from the HTTP app)
//   as its first frame and close on anything else. `opts.timeout_ms`
//   bounds how long a silent connection may linger (enforced by the
//   underlying socket timeout, so a client that never authenticates is
//   reaped, not leaked).
// - Frames: text frames arrive as strings via ws_recv (binary as bytes,
//   pings auto-answered, fragments reassembled — all native-side). The
//   runtime caps a single frame at 8 MiB.
// - Concurrency: every connection runs in its own spawned task, exactly
//   like the HTTP server. The client registry is mutex-guarded and only
//   tracks liveness — broadcast() is safe from any task.

import "framework/Foundation/Config";

/// Concurrent RFC 6455 WebSocket server with first-message auth gate, client caps, Origin allowlists, frame bounds, and broadcast.
public class WsServer {
    // opts.timeout_ms       — per-connection idle socket timeout in ms
    // opts.auth_timeout_ms  — short timeout for unauthenticated first-message handshake (default 10s)
    // opts.watch_signals    — process-global Ctrl+C/SIGTERM stops the accept loop
    public let opts;
    private let handler;
    private let authenticator;
    private let listener;
    private let clients;  // mutex(map: handle-id -> handle)

    fn new () {
        self.opts = {
            "timeout_ms": 300_000,
            "auth_timeout_ms": 10_000,
            "watch_signals": true,
            "max_clients": 1_000,
            "max_message_bytes": 65_536,
            "allowed_origins": []
        };
        self.handler = null;
        self.authenticator = null;
        self.listener = -1;
        self.clients = mutex({
        });
    }

    public fn is_origin_allowed(self, origin: string) -> bool {
        let allowed = null;
        if self.opts.has("allowed_origins") {
            allowed = self.opts["allowed_origins"];
        }
        if allowed == null or type_of(allowed) != "list" or allowed.len() == 0 {
            return true;
        }
        let target = string(origin).trim().lower();
        if target == "" {
            return false;
        }
        for entry in allowed {
            let pat = string(entry).trim().lower();
            if pat == "*" or pat == target {
                return true;
            }
        }
        return false;
    }

    public fn require_origin(self, h: any, origin: string) -> bool {
        if self.is_origin_allowed(origin) {
            return true;
        }
        ws_close(h);
        return false;
    }

    public fn recv(self, h: any) -> any {
        let r = ws_recv(h);
        if r.is_err() {
            return r;
        }
        let msg = r.unwrap();
        let max_bytes = 65_536;
        if self.opts.has("max_message_bytes") and self.opts["max_message_bytes"] != null {
            max_bytes = int(self.opts["max_message_bytes"]);
        }
        if msg != null and max_bytes > 0 and len(msg) > max_bytes {
            ws_close(h);
            return err("websocket: message exceeds max_message_bytes ({max_bytes})");
        }
        return r;
    }

    // Register the per-connection handler: fn(handle) or fn(handle, auth_ctx).
    public fn on_connection(self, handler: any) -> WsServer {
        self.handler = handler;
        return self;
    }

    /// Register a framework-enforced first-message authenticator: `fn(first_msg, handle) -> any`.
    /// Returning `false` or `null` (or timing out within `opts.auth_timeout_ms`) closes the
    /// socket immediately before registering the client or invoking `on_connection`.
    public fn on_auth(self, auth_fn: any) -> WsServer {
        self.authenticator = auth_fn;
        return self;
    }

    // Bind without serving. Returns the real address — matters when `addr`
    // uses port 0 ("127.0.0.1:0" picks a free port; tests rely on this).
    public fn bind(self, addr: string) -> string {
        let r = tcp_listen(addr);
        if r.is_err() {
            throw r.unwrap_err();
        }
        self.listener = r.unwrap();
        return tcp_local_addr(self.listener).unwrap();
    }

    // Accept loop. `max_connections < 0` serves forever; otherwise returns
    // after accepting that many connections (tests use this).
    public fn serve(self, max_connections: int) -> int {
        if self.handler == null {
            throw "WsServer: register a handler with on_connection() first";
        }
        if self.listener < 0 {
            throw "WsServer: call bind() first";
        }
        if self.authenticator == null and is_production() {
            eprint(
                "[WsServer] Warning: serving WebSocket in production without on_auth() first-message authentication (see docs/SECURITY.md).\n"
            );
        }
        let timeout_ms = int(self.opts["timeout_ms"]);
        let watch = true;
        if self.opts.has("watch_signals") {
            watch = self.opts["watch_signals"];
        }
        let srv = self;
        let accepted = 0;
        while max_connections < 0 or accepted < max_connections {
            if watch and shutdown_requested() {
                tcp_close(self.listener);
                break;
            }
            // Bounded accept so shutdown stays deterministic on every
            // platform (same pattern as the stdlib HTTP server loop).
            let c = tcp_accept_timeout(self.listener, 50);
            if c == null {
                continue;
            }
            if c.is_err() {
                break;
            }
            let conn = c.unwrap();
            accepted += 1;
            spawn fn() {
                srv.handle_conn(conn, timeout_ms);
                return 0;
            };
        }
        if watch and shutdown_requested() {
            tcp_close(self.listener);
        }
        return accepted;
    }

    // Handshake + handler lifecycle for one connection.
    fn handle_conn(self, conn, timeout_ms) {
        let max_clients = 0;
        if self.opts.has("max_clients") and self.opts["max_clients"] != null {
            max_clients = int(self.opts["max_clients"]);
        }
        let pending_key = "pending:" + string(conn);
        let m_pre = self.clients.lock();
        if max_clients > 0 and m_pre.len() >= max_clients {
            self.clients.unlock();
            tcp_close(conn);
            return false;
        }
        m_pre[pending_key] = null;
        self.clients.unlock();

        // The socket timeout bounds the handshake AND any silent idle
        // period: a client that connects and never speaks is reaped here.
        tcp_set_timeout(conn, timeout_ms);
        let up = ws_accept(conn);
        if up.is_err() {
            let m_err = self.clients.lock();
            if m_err.has(pending_key) {
                m_err.remove(pending_key);
            }
            self.clients.unlock();
            // Not a WebSocket handshake (plain HTTP, garbage, probe) —
            // drop the connection without invoking the handler.
            tcp_close(conn);
            return false;
        }
        let h = up.unwrap();
        let auth_ctx = null;
        if self.authenticator != null {
            let auth_t = if self.opts.has("auth_timeout_ms") and self.opts["auth_timeout_ms"] != null {
                int(self.opts["auth_timeout_ms"])
            } else {
                10_000
            };
            tcp_set_timeout(conn, auth_t);
            let first = self.recv(h);
            let authed = false;
            if first.is_ok() and first.unwrap() != null {
                let first_msg = first.unwrap();
                let auth_fn = self.authenticator;
                try {
                    try {
                        auth_ctx = auth_fn(first_msg, h);
                    } catch (ae) {
                        let am = string(ae).lower();
                        let is_arity = am.contains("arity mismatch")
                        or (
                            (am.contains("expects ") or am.contains("expected ")) and am.contains("argument") and am.contains("got ")
                        );
                        if is_arity {
                            auth_ctx = auth_fn(first_msg);
                        } else {
                            throw ae;
                        }
                    }
                    authed = auth_ctx != null and auth_ctx != false;
                } catch (_auth_err) {
                    authed = false;
                }
            }
            if not authed {
                let m_fail = self.clients.lock();
                try {
                    if m_fail.has(pending_key) {
                        m_fail.remove(pending_key);
                    }
                } finally {
                    self.clients.unlock();
                }
                ws_close(h);
                return false;
            }
            tcp_set_timeout(conn, timeout_ms);
        }

        let m_up = self.clients.lock();
        try {
            if m_up.has(pending_key) {
                m_up.remove(pending_key);
            }
            m_up[string(h)] = h;
        } finally {
            self.clients.unlock();
        }
        try {
            let f = self.handler;
            if self.authenticator != null {
                try {
                    f(h, auth_ctx);
                } catch (he) {
                    let hm = string(he).lower();
                    let is_h_arity = hm.contains("arity mismatch")
                    or (
                        (hm.contains("expects ") or hm.contains("expected ")) and hm.contains("argument") and hm.contains("got ")
                    );
                    if is_h_arity {
                        f(h);
                    } else {
                        throw he;
                    }
                }
            } else {
                f(h);
            }
        } finally {
            self.track(h, false);
            ws_close(h);
        }
        return true;
    }

    fn track(self, h, add: bool) {
        let m = self.clients.lock();
        if add {
            m[string(h)] = h;
        } elif m.has(string(h)) {
            m.remove(string(h));
        }
        self.clients.unlock();
    }

    // How many clients are currently connected (handshake completed,
    // handler still running). Liveness bookkeeping only.
    public fn client_count(self) -> int {
        let m = self.clients.lock();
        let n = 0;
        for (k, _v) in m {
            if not string(k).starts_with("pending:") {
                n = n + 1;
            }
        }
        self.clients.unlock();
        return n;
    }

    // Send `text` to every connected client. Requires a runtime with the
    // reader/writer socket split (2026-11-06 or later) — on older builds
    // this blocks on the first client parked in ws_recv. Returns how many
    // clients received the frame; dead sockets are pruned on failure.
    public fn broadcast(self, text: string) -> int {
        let m = self.clients.lock();
        let ids = [];
        for (k, _v) in m {
            let sk = string(k);
            if not sk.starts_with("pending:") {
                ids.push(sk);
            }
        }
        self.clients.unlock();

        let sent = 0;
        let i = 0;
        while i < len(ids) {
            let h = null;
            let m2 = self.clients.lock();
            if m2.has(ids[i]) {
                h = m2[ids[i]];
            }
            self.clients.unlock();
            if h != null {
                let r = ws_send(h, text);
                if r.is_err() {
                    self.track(h, false);
                } else {
                    sent += 1;
                }
            }
            i += 1;
        }
        return sent;
    }

    // Bind + serve forever (blocking — run it in a spawned task next to a
    // running HTTP app).
    public fn listen(self, addr: string) -> int {
        let real = self.bind(addr);
        println("[Spid3rWeb WS] WebSocket server listening on ws://" + real);
        return self.serve(-1);
    }

    public fn close(self) -> bool {
        if self.listener >= 0 {
            tcp_close(self.listener);
        }
        return true;
    }
}
