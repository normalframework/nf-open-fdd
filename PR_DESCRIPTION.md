## Summary

Re-pin this plugin to open-fdd v5.1.1 (`72ace2f37516089ef73eef7dc4f13a86c637013f`, tags `v5.1.1` and `open-fdd-v4.6.1`, PyPI `open-fdd` 4.6.1). The app version stays 5.1.0. The pin was taken the same way as #27 and #29: `scripts/fetch_core.py` checks out the commit, the generated files are copied at the same paths, and `scripts/check_core_pin.py --write` records the hashes.

## Changes

- `core-pin.json` is core 5.1.1 at `72ace2f3`, 63 files. Five new `open_fdd/data` JSON files hold the SQL fragments, skip predicates, authored SQL, the sensor-sweep band, and the flatline control map. The pack is 92 rules. Added `AHU-CLG-VLV-POS`, `AHU-HTG-VLV-POS`, and `AHU-OA-DMP-POS`. The rule SQL is the expanded fragment text, so the pinned files stay short.
- Both engines create `input_point`. OAT-METEO sets `shared_point` when several AHUs bind one outdoor-air uuid, without loading the other AHU's history into this equipment's window. `summary.fault_hours_deduped` counts that shared sensor once. A point bound to more than one equipment is fetched again for each equipment, because the Parquet checkpoint is per point and the wide history row is per equipment.
- Downstream rules still run when a sensor is bad. After the rules, `fault_correlation_sql` links a fault to an overlapping `SV-RANGE`, `SV-FLATLINE`, or `SV-SPIKE` on a role that rule reads. The link is `fddCorrelation` on the result point and `diagnostics.correlation` on `fdd.rule_result`. Fault hours are not changed. The fault list keeps the secondary symptom on screen and sorts it after the sensor fault.
- The pager keeps extra `equipRef`s on a duplicate uuid (`_openfddEquipRefs`). The binder and the chart history filter use that list, so the second AHU sees the shared point. The Python `equip_pool` does the same.
- The in-memory DuckDB load collapses duplicate `(equipment_id, timestamp_utc)` rows. The Parquet window already does that, and its partition still includes `role`.
- `resolvePlaceholders` takes the rule id, fans `mix_tol` onto the coil eps keys, and sets `SWEEP_SEGMENT_GAP_SECONDS` for the sweep rules.
- DuckDB thread count, memory limit, and spill cap stay off unless `duckdbThreads`, `duckdbMemoryLimit`, or `maxTempDirectory` is set.
- `timescale/core.sql` still stamps `core_version` 5. A database that is already modern is not rescaled. A mix of legacy and modern rows is refused. The engine still re-applies the install when `schema_version` or `core_version` is behind.
- `static/plot-spec.js` uses the same `equip_markers` / `equip_forbid` gate as the binder.

## Test results

Commands are the ones in `.github/workflows`. Local Python is 3.12.3 (CI uses 3.14). Node is 22.24.0.

| Workflow | Result |
| --- | --- |
| NF app CI: `npm ci`, `npm run typecheck` | Pass |
| NF app CI: `check_core_pin.py`, `fetch_core.py`, `check_core_pin.py --against .core` | Pass (63 files, `72ace2f3`) |
| NF app CI: `node --test nf-app/tests/*.test.mjs` | Pass. 1246 passed, 0 failed, 5 skipped. Skips: `OFDD_CORRELATION_PG` unset; three RDF checks before `pyoxigraph` is installed (the workflow installs it in the next step); `OPENFDD_STRESS` unset. After `pyoxigraph` and `rdflib` were installed, `nf-app/tests/rdf.test.mjs` passed 15/15. |
| NF app CI: `python3 -m pytest -q tests` | Pass. 401 passed, 4 skipped |
| NF app CI: `node --test nf-app/timescale/test/bounds.test.mjs` | Pass. 15/15 |
| NF app CI: manifest and version snippet, `sync_shared.py --check`, `build_runtime_defaults.mjs --check`, `build_app_dist.py --check` | Pass. Manifest 92 files, 9 hooks. Version 5.1.0 |
| NF app CI: RDF export (`gen_ttl.js`, `check_ttl.py`) | Pass. 122 triples, no problems |
| NF app CI: `cd contract && npm ci && npm test` | Pass (`all profiles passed`). Skips are the suite's own auth-off and `--manifest` cases |
| NF app CI: TimescaleDB `timescale/timescaledb:2.32.1-pg17`, `OPENFDD_TS_TEST_DISPOSABLE=1`, `node --test nf-app/timescale/test/*.test.mjs` | Not run. This machine has no Docker daemon, so the disposable database could not be started |
| Security: `npm audit --audit-level=high` | Pass. 0 vulnerabilities |
| Security: gitleaks 8.28.0, full history, `--exit-code 1` | Pass. No leaks |
| Security: ZAP baseline against `node nf-app/dev/mock-nf.mjs` on port 8765 | Not run. The workflow uses `zaproxy/action-baseline`, which needs Docker |
| Caddy routes: Caddy 2.11.9, `python3 deploy/nf-caddy/test_routes.py` | Pass. 25 public, 3 no-challenge, 31 basic-auth |
| NF app release: `build_app_dist.py --check` and `--out build/dist --zip` | Pass (local `--check` and a zip build of both backends). The workflow uploads the zips only on a `v*` tag |

## Needs a live NF box or Docker

- Timescale integration (`nf-app/timescale/test/*.test.mjs`), including `oat-meteo-runfdd-shared.test.mjs` on a disposable TimescaleDB 2.32.1-pg17. The DuckDB twin of that test passed.
- ZAP baseline against the mock server.
- A real `fdd` hook run on an NF box: install `core.sql` on a modern database (no second percent rescale) and on a mixed legacy/modern database (must refuse). Confirm a shared outdoor-air point flags `shared_point` on every AHU, and that a bad sensor still publishes the downstream fault with `fddCorrelation` set. The 5-minute stall in issue #2 is not part of this change.
