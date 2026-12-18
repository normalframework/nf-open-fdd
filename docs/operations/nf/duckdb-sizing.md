---
title: DuckDB backend sizing on small hosts
parent: Operations (NF)
---

# DuckDB backend sizing on small hosts

Open-FDD does not cap DuckDB memory or threads by default. A capable PC or VM should leave both options blank so the engine can use available RAM and cores. A **1 GB Raspberry Pi 3** (or similar) is the documented small-host profile: set app options **`duckdbMemoryLimit`** to `96MB` and **`duckdbThreads`** to `1` in the NF console.

## How to measure

The repo ships a reproducible benchmark that exercises cold start, Parquet ingest, and a full rule sweep on synthetic data:

```bash
cd nf-app && npm ci
node ../scripts/nf/benchmark_duckdb_sizing.mjs --profile small 1 7 12
node ../scripts/nf/benchmark_duckdb_sizing.mjs --profile default 2 14 16
```

Each run prints JSON with `rss_mb.peak_process`, `timing_ms.cold_start_engine`, `timing_ms.load_and_parquet` (history write + window views), and `timing_ms.all_rules`. Run one engine per process; RSS is per-process only.

Use the same script when validating a change to Parquet layout or DuckDB pin: compare `peak_process` and `load_and_parquet` before and after on `--profile small`.

## Guidance by scale

These ranges come from the benchmark profile above and from production-like runs on Node 22. They assume **5-minute** NF history windows (the pack grid), default **90-day** Parquet retention (`parquetRetentionDays`), and the **DuckDB** build with `@duckdb/node-api` **2.0.1-r.1**.

| Monitored points (order of magnitude) | Typical retention on disk | `duckdbMemoryLimit` (Pi-class) | Notes |
| --- | --- | --- | --- |
| ~50–150 (one small AHU plant) | 30–90 days | `96MB` | Hourly FDD run usually finishes in a few minutes with `duckdbThreads` `1`. |
| ~150–400 (larger plant or several equips) | 90 days | `96MB` may OOM; try `128MB`–`192MB` on a 2 GB box | Prefer fewer equips per run (`equips` option) during bring-up. |
| 400+ | 90 days | Not recommended on 1 GB | Use Timescale backend or a host with ≥ 2 GB RAM; leave DuckDB uncapped there. |

**Cold start** (first `createEngine` after process boot) is dominated by loading the native DuckDB library; expect hundreds of milliseconds on ARM. **Parquet write cost** scales with new samples per run (not full retention): each FDD run appends buckets for the trailing `windowHours` window (default 24 h) per bound point. The benchmark's `load_and_parquet` line is an upper-bound style check with a full synthetic window.

**Hourly NF hook timeout:** NF aborts hook runs after about five minutes. If a run approaches that limit on a small host, reduce `windowHours`, narrow `equips`, or move to Timescale.

## Related options

| Option | Role |
| --- | --- |
| `duckdbMemoryLimit` | DuckDB `memory_limit` (e.g. `96MB`) |
| `duckdbThreads` | Worker threads (e.g. `1` on Pi) |
| `parquetDir` | Parquet store root (default under the app sandbox) |
| `parquetRetentionDays` | Days of on-disk history (default `90`; `0` keeps all dates) |

Environment fallbacks: `OPENFDD_DUCKDB_MEMORY_LIMIT`, `OPENFDD_DUCKDB_THREADS` (app options win when set).

See also [DuckDB vs Timescale](../../editions.html) and `nf-app/README.md` (options table).