# Changelog

The plugin's app line (`VERSION`, `nf-app/package.json`, tags `vX.Y.Z`). The rule and analytics math has its own line in
[bbartling/open-fdd](https://github.com/bbartling/open-fdd); `core-pin.json` records which core release this plugin ships.
Entries before 5.1.0 are in the core repository's changelog (the plugin lived there through 5.0.23).

## Unreleased

- **Chart fan-on test uses the rules' `FAN_ON_MIN` (bbartling/open-fdd#1979).** The VAV box fan proof in "AHU — duct static, fan on (box)" counted a fan as on only above 0.5, while the rules (and the AHU-on filter) use `FAN_ON_MIN`, so a fan between that value and 0.5 showed off in the chart but on in the rules. The charts now read `FAN_ON_MIN` from the pinned pack's `runtime_defaults` through `static/runtime-defaults.js`, generated from `rules/pack-postgres.json` by `scripts/nf/build_runtime_defaults.mjs` (CI runs it with `--check`); no extra request, no number of its own. The AHU-on mask and the Overview captions use the same value. A re-pin of the pack needs `node scripts/nf/build_runtime_defaults.mjs`.

- **Parquet retention uses the run's `now`, not the wall clock (bbartling/open-fdd#1977).** `enforceRetention()` took its cutoff from `new Date()`, so a test with a pinned `now` pruned its own fixture data once the real clock passed the retention window. The `fdd` hook now passes the `now` it already uses (`nowMs` in the engine config); with none given the cutoff is still the wall clock. Retention length and production behavior are unchanged.

- **Interim core pin: release/5.1.0 at `ce7cb65f` (`5.1.0-wip`).** Not the final pin; the v5.1.0 tag replaces it. Re-pinned files: the SQL pack (`rules/pack-postgres.json`), the rule catalog (two copies), `plot-spec-data.js` and `zone_satisfied_fraction.sql`; roles, Timescale `core.sql` and the other analytics are unchanged. Plugin test data taken from core at the same commit: `role-limit-overrides.json` (sweep SQL hashes) and `synthetic_dataset.js` (FC15 data). The rule behavior changes this brings (core 5.1.0 "Behavior changes"; fault hours move on real sites):
  - FC15: a temperature rise across an inactive hot-water coil, in the GL36 states; an unbound heating valve is not assessed.
  - OAT-METEO: each unit is compared with its own web OAT, else the site weather.
  - VAV-7: with no fan point, running means airflow above the 23.6 L/s proof; a box below its minimum faults with no airflow floor.
  - CHW-2 and CHW-4: a pump between 0.5 and 0.87 is not "at maximum" (`pump_hi`, tunable, default 0.87 as a fraction 0-1).
  - FC4 counts heating as a state; PID-HUNT-1 scores each output alone; VAV-1 with no occupancy point is not assessed; FC13 counts a valve at the threshold. FC4, PID-HUNT-1 and VAV-4 read `operating_mode_status` in their gate (a missing mode sample is unknown).
  - FC7, ECON-1, ECON-5, ECON-6, CHW-3, CW-OPT-1, ECON-3 and FC6: 600 s startup holdoff.
  - WX-1 scales its spike limit by the sample gap; VAV-7 de-duplicates rows. Only data with gaps or duplicates moves.
  - The weather as-of join and the zone satisfied fraction are windows, not nested loops (no result change, faster). Sweep SQL computes the unit mask once per (role, unit).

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
