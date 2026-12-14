// tests/test_v2_db_perf.mt
// Phase 2 Verification: Cached Identifier Guardrail, O(N) Interpolation,
// ConnectionPool Idle-Ping Skip, Bulk insertMany/upsert, Cursor Pagination,
// Query Caching, Fluent Eager Loading, and Zero-Hydration format_rows.

import "framework/Database/DB";
import "framework/Database/Schema";
import "framework/Database/QueryBuilder";
import "framework/Database/ModelRepository";
import "framework/Database/ConnectionPool";

fn assert_eq(actual: any, expected: any, label: string) {
    if string(actual) != string(expected) {
        throw "FAIL [{label}]: expected '{expected}', got '{actual}'";
    }
}

class FakeConn {
    public let pings;
    public let closed;
    fn new () {
        self.pings = 0;
        self.closed = false;
    }
    public fn ping(self) -> bool {
        self.pings = self.pings + 1;
        return true;
    }
    public fn close(self) {
        self.closed = true;
    }
}

fn test_pool_skips_redundant_ping() {
    let created = {
        "n": 0
    };
    let pool = new ConnectionPool(fn() {
        created["n"] = created["n"] + 1;
        return new FakeConn();
    }, 4, 30_000);

    let c1 = pool.acquire();
    pool.release(c1);

    let c2 = pool.acquire();
    pool.release(c2);

    let c3 = pool.acquire();
    pool.release(c3);

    let st = pool.stats();
    assert_eq(st["created"], 1, "reused single connection");
    assert_eq(st["pings_executed"], 0, "no ping executed within idle interval");
    assert_eq(st["pings_skipped"], 2, "two pings skipped on hot reuse");
    pool.close_all();
    println("  [PASS] test_pool_skips_redundant_ping");
}

fn test_insert_many_upsert_and_cursor_paginate() {
    Schema.dropIfExists("v2_items");
    Schema.create("v2_items", fn(t) {
        t.id();
        t.string("sku").unique();
        t.string("title");
        t.integer("price");
        t.integer("active").default(1);
    });

    let Item = define_model("v2_items", {
        "fillable": ["sku", "title", "price", "active"],
        "hidden": ["secret_col"],
        "casts": {
            "active": "bool", "price": "int"
        }
        ,
        "timestamps": false
    });

    // Bulk insert 25 rows in a single statement
    let batch = [];
    let i = 1;
    while i <= 25 {
        batch.push({
            "sku": "SKU-{i}",
            "title": "Item {i}",
            "price": i * 10,
            "active": 1
        });
        i += 1;
    }
    let inserted = Item.insertMany(batch);
    assert_eq(inserted, 25, "insertMany inserted 25 rows");
    assert_eq(Item.count(), 25, "table count is 25");

    // Bulk UPSERT: update SKU-1 price and insert SKU-26
    Item.upsert([{
        "sku": "SKU-1", "title": "Item 1 Updated", "price": 999, "active": 1
    }, {
        "sku": "SKU-26", "title": "Item 26 New", "price": 260, "active": 0
    }
    ], ["sku"], ["title", "price", "active"]);

    assert_eq(Item.count(), 26, "upsert added 1 new row");
    let updated_row = Item.where("sku", "SKU-1").first();
    assert_eq(updated_row["price"], 999, "upsert updated existing row");

    // Keyset cursor pagination (DESC)
    let p1 = Item.cursor_paginate(null, 10, "DESC");
    assert_eq(p1["data"].len(), 10, "page 1 has 10 rows");
    assert_eq(p1["has_more"], true, "page 1 has_more=true");
    assert(p1["next_cursor"] != null, "page 1 returns next_cursor");
    // Verify casts applied via zero-hydration format_rows
    assert_eq(type_of(p1["data"][0]["active"]), "bool", "zero-hydration cast applied");

    let p2 = Item.cursor_paginate(p1["next_cursor"], 10, "DESC");
    assert_eq(p2["data"].len(), 10, "page 2 has 10 rows");
    assert_eq(p2["has_more"], true, "page 2 has_more=true");

    let p3 = Item.cursor_paginate(p2["next_cursor"], 10, "DESC");
    assert_eq(p3["data"].len(), 6, "page 3 has remaining 6 rows");
    assert_eq(p3["has_more"], false, "page 3 has_more=false");

    // Query caching
    flush_query_cache();
    let cached1 = DB.table("v2_items").where("price", ">=", 200).cache(60, "v2_expensive").get();
    assert(cached1.len() > 0, "cached query returns rows");
    // Mutate table underneath — cached key should still serve cached snapshot
    DB.table("v2_items").where("sku", "SKU-26").delete();
    let cached2 = DB.table("v2_items").where("price", ">=", 200).cache(60, "v2_expensive").get();
    assert_eq(cached2.len(), cached1.len(), "second query served from Cache");

    Schema.dropIfExists("v2_items");
    println("  [PASS] test_insert_many_upsert_and_cursor_paginate");
}

fn test_fluent_with_eager_loading_and_group_by() {
    Schema.dropIfExists("v2_comments");
    Schema.dropIfExists("v2_posts");
    Schema.create("v2_posts", fn(t) {
        t.id();
        t.string("category");
        t.string("title");
    });
    Schema.create("v2_comments", fn(t) {
        t.id();
        t.integer("post_id");
        t.string("body");
    });

    let p1 = DB.table("v2_posts").insert({
        "category": "tech", "title": "Spid3r"
    });
    let p2 = DB.table("v2_posts").insert({
        "category": "tech", "title": "LLVM"
    });
    let _p3 = DB.table("v2_posts").insert({
        "category": "news", "title": "Release"
    });

    DB.table("v2_comments").insertMany([{
        "post_id": p1, "body": "Fast!"
    }, {
        "post_id": p1, "body": "Clean!"
    }, {
        "post_id": p2, "body": "Awesome!"
    }
    ]);

    let posts = DB.table("v2_posts").with("comments", "v2_comments", "post_id", "hasMany").orderBy("id", "ASC").get();
    assert_eq(posts.len(), 3, "3 posts returned");
    assert_eq(posts[0]["comments"].len(), 2, "post 1 has 2 eager-loaded comments");
    assert_eq(posts[1]["comments"].len(), 1, "post 2 has 1 eager-loaded comment");
    assert_eq(posts[2]["comments"].len(), 0, "post 3 has 0 comments");

    let comments_with_post = DB.table("v2_comments").with("post", "v2_posts", "post_id", "belongsTo").get();
    assert_eq(
        comments_with_post[0]["post"]["title"],
        "Spid3r",
        "belongsTo hydrated parent"
    );

    let groups = DB.table("v2_posts").select(["category"]).groupBy("category").get();
    assert_eq(groups.len(), 2, "groupBy returned 2 distinct categories");

    Schema.dropIfExists("v2_comments");
    Schema.dropIfExists("v2_posts");
    println("  [PASS] test_fluent_with_eager_loading_and_group_by");
}

fn main() -> int {
    println("\n=== Running v2.0 Phase 2 Database Performance Suite ===");
    test_pool_skips_redundant_ping();
    test_insert_many_upsert_and_cursor_paginate();
    test_fluent_with_eager_loading_and_group_by();
    DB.close();
    println("=== All Phase 2 Database Tests Passed! ===\n");
    return 0;
}
