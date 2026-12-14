// workspace/fmsp/main.mt
// NATIVE ENTRY (desktop/dev). gui_* natives link in the entry file,
// so the shims below hand them to the framework. The author file
// (app.mt) stays entry-agnostic; wasm/mobile targets use a driver instead.

import "app" as appdef;

fn studio_title(t: string) {
    gui_title(t);
}

fn studio_html(h: string) {
    gui_set_html(h);
}

fn studio_eval(js: string) {
    gui_eval(js);
}

fn studio_on(n: string, cb) {
    gui_on(n, cb);
}

fn studio_emit(n: string, p: string) {
    gui_emit(n, p);
}

fn studio_win_size(w: int, h: int) {
    gui_size(w, h);
}

fn studio_win_min_size(w: int, h: int) {
    gui_min_size(w, h);
}

fn studio_win_theme(mode: string) {
    gui_theme(mode);
}

fn studio_win_bg(hex: string) {
    gui_bg_color(hex);
}

fn studio_win_icon(path: string) {
    gui_icon(path);
}

fn studio_win_devtools(enabled: bool) {
    gui_devtools(enabled);
}

fn studio_win_close() {
    gui_close();
}

fn studio_win_cancel_close() {
    gui_cancel_close();
}

fn main() -> int {
    let app = appdef.studio_app();
    app.bridge(studio_title, studio_html, studio_eval, studio_on, studio_emit);
    app.window_bridge({
        "size": studio_win_size,
        "min_size": studio_win_min_size,
        "theme": studio_win_theme,
        "bg_color": studio_win_bg,
        "icon": studio_win_icon,
        "devtools": studio_win_devtools,
        "close": studio_win_close,
        "cancel_close": studio_win_cancel_close,
    });
    app.window_size(1180, 760);
    app.window_min_size(420, 600);
    return app.run();
}
