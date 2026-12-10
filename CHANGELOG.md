# Changelog

The plugin's app line (`VERSION`, `nf-app/package.json`, tags `vX.Y.Z`). The rule and analytics math has its own line in
[bbartling/open-fdd](https://github.com/bbartling/open-fdd); `core-pin.json` records which core release this plugin ships.
Entries before 5.1.0 are in the core repository's changelog (the plugin lived there through 5.0.23).

## Unreleased

- **Parquet window: `arg_max` instead of `row_number()`, which dropped rows on a multi-threaded scan (bbartling/open-fdd#1973).** The newest-batch-wins dedup of `openfdd_window` was `row_number() OVER (PARTITION BY kind, site_id, point_id, role, ts_ms ORDER BY batch_id DESC) = 1` over `read_parquet`; on DuckDB 2.0.1 that window sometimes returned fewer rows than were on disk under CPU contention, so rules saw gaps in history. It is now `arg_max(struct_pack(...), COALESCE(batch_id, ''))` grouped by the same keys, with the date and time filters inside the aggregate and the equipment filter after it; the rule is unchanged (newest batch wins, an explicit NULL value in the newest row still wins, a row with no `batch_id` keeps its columns). Behavior change: a DuckDB site that lost history rows under load may show slightly more fault hours.
- **Parquet weather is keyed on site (#2).** Two sites on one NF box with different weather feeds shared one `weather` table. With a site id, the window now keeps that site's weather rows; rows written without a site stay visible only when the site has none. A load with no site id keeps every weather row. `sensor_history` now also gets the site id (its filter had been left on equipment only). Timescale already keys weather on site: it derives `weather` from that (site, equipment) history grid.
- **Site drop-down on both backends (#13).** The header site picker now shows only when the NF model has two or more sites, and the chosen site is remembered per browser (`openfdd.site`). The same UI runs on DuckDB and Timescale; the docs recommend Timescale for multi-site deployments.
- **Parquet window is keyed on (site, equipment) (#12).** Two sites on one NF box that both have an equipment id such as `AHU-1` were read as one equipment: the window filtered by equipment id only, so the second site scored both sites' samples. The window, the `history` and `sensor_history` tables, and the dedup now key on (site id, equipment id). A load with no site id keeps the equipment-only key. The Timescale path already keyed on site.
- **DuckDB spill is uncapped by default.** With the Parquet store, spill goes to `<parquetDir>/tmp` with DuckDB's own limit (90 % of free disk) instead of a 1 GB cap that could fail a large run. Memory and thread caps stay opt-in app options for a small host (`duckdbMemoryLimit`, `duckdbThreads`); a spill cap is the engine option `maxTempDirectory`. Defaults assume a capable machine.
- **Parquet dedup keeps every role of a shared point (#9).** One NF point bound to two roles (for example fan status as `supply_fan_operating_status` and `operating_status`) wrote two rows per timestamp with the same point id; the window dedup partitioned by (kind, point_id, ts_ms) and, on a multi-threaded engine, kept one role at random, so the other role's samples vanished and fault lanes changed from run to run. The partition now includes the role.

- **DuckDB fdd hook no longer times out (#6).** The Parquet window is read once per equipment load into TEMP tables (only that equipment's points plus site weather); rules and timelines read the tables instead of re-reading every Parquet file per query. On a local NF 3.10 box with 38 equipment and 4,222 Parquet files, a run went from aborted at 300 s (about 60 s per equipment) to complete in 103 s (median 2.2 s per equipment), 700 rule runs, 0 errors.

- The `fdd` hook logs each phase as `phase start: <name>` / `phase end: <name> <ms> ms` plus one `phase timings: ...; slowest: ...` line, and the Parquet store check (leftover lock/wal/tmp files), so the last `phase start:` line names a stalled phase (nf-open-fdd#2). Diagnostics only; no behaviour change.

## 5.1.0

- First release from normalframework/nf-open-fdd; app id unchanged (`open-fdd`, so a 5.0.x site upgrades in place); pins core 5.0.23 bundle.
- The plugin tree (`nf-app/`, `shared/`, `open_fdd/nf/`, `openapi/`, `contract/`, deploy and sync scripts, NF runbooks and docs, workflows) moved here with its git history from bbartling/open-fdd v5.0.23.
- `core-pin.json` pins the core release (version, commit, sha256 of each copied core-generated file); `scripts/check_core_pin.py` verifies it and `scripts/fetch_core.py` checks out the pinned core for the tests that compare the hooks with core sources.
