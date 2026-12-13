// framework/Resource.mt
// Spid3rWeb REST Resource Layer
//
// Consistent JSON envelopes for API responses. Transform models or row maps
// into API shapes with a transformer function (so API structure never leaks
// database columns like password hashes or internal flags):
//
//   import "framework/Http/Resource";
//
//   let user_transformer = fn(u) {
//       return map("id", u["id"], "name", u["name"], "email", u["email"]);
//   };
//
//   return json(resource_item(user, user_transformer));            // single
//   return json(resource_collection(users, user_transformer));     // list
//   return json(resource_paginated(page, user_transformer));       // paginate() result
//
// Envelopes:
//   resource_item        â†’  {"data": {...}}
//   resource_collection  â†’  {"data": [...], "meta": {"count": n}}
//   resource_paginated   â†’  {"data": [...], "meta": {"count", "total",
//                            "page", "per_page", "last_page", "has_more",
//                            "from", "to"}}
//
// Transformers always receive a PLAIN MAP: Model instances are unwrapped
// via to_map() first, so `u["field"]` works uniformly. Null input produces
// {"data": null} (never an error) â€” the natural shape for miss-or-404 flows.

import "framework/Database/Model";

// Normalize one record to a plain map (instances â†’ to_map()).
fn _resource_plain(item) {
    if item == null {
        return null;
    }
    if type_of(item) == "map" {
        return item;
    }
    return item.to_map();
}

// Single record: {"data": transformed}
/// Wrap a single model or map in a `{"data": ...}` API resource envelope.
public fn resource_item(item: any, transformer: any = null) -> map {
    let plain = _resource_plain(item);
    if transformer != null and plain != null {
        return {
            "data": transformer(plain)
        };
    }
    return {
        "data": plain
    };
}

// List of records: {"data": [...], "meta": {"count": n}}
/// Transform a list of records into `{"data": [...], "meta": {"count": n}}`.
public fn resource_collection(items: list, transformer: any = null) -> map {
    let out = [];
    let i = 0;
    while i < len(items) {
        let plain = _resource_plain(items[i]);
        if transformer != null {
            out.push(transformer(plain));
        } else {
            out.push(plain);
        }
        i += 1;
    }
    return {
        "data": out, "meta": {
            "count": len(out)
        }
    };
}

// QueryBuilder.paginate() result â†’ full pagination envelope. The page map's
// "data" rows are transformed; every other key becomes "meta".
/// Transform a `QueryBuilder.paginate()` result into a standardized API envelope with pagination meta.
public fn resource_paginated(page_result: map, transformer: any = null) -> map {
    let rows = page_result["data"];
    let out = [];
    let i = 0;
    while i < len(rows) {
        let plain = _resource_plain(rows[i]);
        if transformer != null {
            out.push(transformer(plain));
        } else {
            out.push(plain);
        }
        i += 1;
    }
    let meta = {
        "count": len(out),
        "total": page_result["total"],
        "page": page_result["page"],
        "per_page": page_result["per_page"],
        "last_page": page_result["last_page"],
        "from": page_result["from"],
        "to": page_result["to"],
        "has_more": page_result["has_more"]
    };
    return {
        "data": out, "meta": meta
    };
}
