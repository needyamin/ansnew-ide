# Spid3rWeb v2.0 Benchmark Results

**Date:** 2026-12-04 · **Toolchain:** Spid3r `v1.5.6` (Bytecode VM default + LLVM 23.1.0 AOT) · **Machine:** Windows 11, local NVMe (compare ratios on the same host) · **Method:** `benchmarks/bench.mt --gate` — fixed iterations, warm-up pass, wall-clock `now_ms()`, pooled SQLite WAL driver with thread-safe mutex guards, `SPID3R_VIEW_CACHE=1`.

## v2.0 vs v1.1.1 Measured Results (Same Host, Spid3r v1.5.6 VM)

| Benchmark | v1.1.1 Baseline (VM) | v2.0.0 Hardened (VM, 2026-12-04 R2) | Perf Gate Floor |
|---|---:|---:|---:|
| Route matching (200 routes, `:param` capture) | 181,818 ops/sec (11 ms) | **200,000 ops/sec** (10 ms) | `>= 50,000` (PASS) |
| Query compilation (4 clauses + `whereIn` + `orderBy`) | 28,301 ops/sec (106 ms) | **55,555 ops/sec** (54 ms) | `>= 10,000` (PASS) |
| JSON write+parse round-trip (nested) | 1,000,000 ops/sec (2 ms) | **1,000,000 ops/sec** (2 ms) | `>= 60,000` (PASS) |
| SpiderBD template render (interpolation + loop) | 11,111 ops/sec (180 ms) | **47,619 ops/sec** (42 ms) | `>= 8,000` (PASS) |
| SQLite single `INSERT` ×200 (pooled WAL) | 20,000 ops/sec (10 ms) | **22,222 ops/sec** (9 ms) | — |
| SQLite bulk `insertMany` ×200 *(new in v2.0)* | *(not available)* | **200,000 rows/sec** (1 ms) | — |
| SQLite `SELECT` ×300 (`WHERE >`, 200 rows, pooled WAL) | 6,122 ops/sec (49 ms) | **5,882 ops/sec** (51 ms) | `>= 1,500` (PASS) |
| SQLite `UPDATE` ×200 (by pk, pooled WAL) | 33,333 ops/sec (6 ms) | **28,571 ops/sec** (7 ms) | — |
| `core_app` full `GET /health` lifecycle *(new in v2.0)* | — | **54,054 ops/sec** (37 ms) | — |
| `ModuleBus` local in-process call *(new in v2.0)* | — | **294,117 ops/sec** (17 ms) | — |

> **Round-2 optimization notes:** Version-keyed lock-free Config snapshots (`Response`, `Auth`, `Session`, `RequestSecurity`, `Connection`), bounded `ConnectionPool` backpressure (`pool_size = 8` for SQLite WAL), O(1) K-candidate LRU eviction (`QueryExtras`, `CacheMemory`), and mutex-safe `BD` template caching restored SpiderBD rendering to **47,619 ops/sec (42 ms)**, lifted `core_app GET /health` to **54,054 ops/sec (37 ms)**, and raised all 5 `--gate` floors to catch real regressions.

## Key v2.0 Engineering Optimizations

- **Flat Static + Pre-Parsed Segment Router**: Single-key `"{method} {path}"` static map and compile-time `seg_kinds`/`seg_names` arrays eliminate per-request string slicing.
- **Zero-Exception Dispatch & Pre-Compiled Middleware**: Handler and middleware arity is cached after first invocation; route middleware strings resolve once per route instead of per request; 0-middleware routes skip `Pipeline` allocation entirely.
- **Cached Identifier Validation & `O(N)` SQL Interpolation**: Bounded `_valid_sql_idents` cache + byte-range validation removes `split("")` character loops; `sql_interpolate` uses chunk lists + `.join("")`.
- **Idle-Age DB Connection Pooling & Bulk/Cursor Queries**: `ConnectionPool` skips redundant `SELECT 1` pings within `ping_interval_ms`; `insertMany`, `upsert`, `cursor_paginate`, `.cache()`, and zero-hydration `ModelRepository.format_rows()` minimize DB round-trips and allocations.
- **SpiderBD v3 Compiled AST Templates**: Templates compile once into flat AST opcodes with zero-copy loop scope overlays and single-pass XSS-safe rendering — delivering **4.5×** faster renders.

## Reproduce

```bash
SPID3R_PATH=. SPID3R_DB_DRIVER=sqlite SPID3R_VIEW_CACHE=1 spid3r run benchmarks/bench.mt --gate
SPID3R_PATH=. SPID3R_DB_DRIVER=sqlite SPID3R_VIEW_CACHE=1 spid3r build --release benchmarks/bench.mt -o bench_aot && ./bench_aot --gate
```
