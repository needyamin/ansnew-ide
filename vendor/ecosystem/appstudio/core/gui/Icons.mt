// gui/Icons.mt
// Clean inline SVG vector icons for AppStudio Control Center.

import "studio/Components" as ui;

fn svg(d: string, size: int = 16) -> map {
    let sz = string(size);
    let raw = r#"<svg width=""# + sz + r#"" height=""# + sz + r#"" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">"# + d + r#"</svg>"#;
    return ui.html(raw);
}

public fn logo() -> map {
    return svg(
        r#"<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>"#,
        18
    );
}

public fn workspace() -> map {
    return svg(
        r#"<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>"#,
        16
    );
}

public fn platforms() -> map {
    return svg(
        r#"<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>"#,
        16
    );
}

public fn tests() -> map {
    return svg(
        r#"<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>"#,
        16
    );
}

public fn doctor() -> map {
    return svg(
        r#"<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>"#,
        16
    );
}

public fn desktop() -> map {
    return svg(
        r#"<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>"#,
        18
    );
}

public fn web() -> map {
    return svg(
        r#"<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>"#,
        18
    );
}

public fn phone() -> map {
    return svg(
        r#"<rect x="5" y="2" width="14" height="20" rx="2.5"/><line x1="12" y1="18" x2="12.01" y2="18"/>"#,
        18
    );
}

public fn android() -> map {
    return svg(
        r#"<rect x="4" y="9" width="16" height="11" rx="2"/><path d="M7 9a5 5 0 0 1 10 0"/><line x1="8" y1="3" x2="9.5" y2="5.5"/><line x1="16" y1="3" x2="14.5" y2="5.5"/>"#,
        18
    );
}

public fn refresh() -> map {
    return svg(
        r#"<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>"#,
        14
    );
}

public fn sun() -> map {
    return svg(
        r#"<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M6.34 17.66l-1.41 1.41"/><path d="M19.07 4.93l-1.41 1.41"/>"#,
        14
    );
}

public fn moon() -> map {
    return svg(r#"<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>"#, 14);
}

public fn terminal() -> map {
    return svg(r#"<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>"#, 15);
}

public fn alert() -> map {
    return svg(
        r#"<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>"#,
        16
    );
}

public fn code() -> map {
    return svg(
        r#"<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>"#,
        16
    );
}

public fn docs() -> map {
    return svg(
        r#"<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>"#,
        16
    );
}

public fn download() -> map {
    return svg(
        r#"<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>"#,
        16
    );
}

public fn shield() -> map {
    return svg(
        r#"<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>"#,
        16
    );
}

public fn play() -> map {
    return svg(r#"<polygon points="5 3 19 12 5 21 5 3"/>"#, 16);
}

public fn folder_open() -> map {
    return svg(
        r#"<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>"#,
        15
    );
}

public fn external() -> map {
    return svg(
        r#"<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>"#,
        15
    );
}

public fn brand_logo() -> map {
    return ui.node("div", {
        "cls": "cc-brand-logo", "role": "img", "aria_label": "SPID3R App Studio"
    }, []);
}
