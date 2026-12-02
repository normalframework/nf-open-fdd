# Move plan: Open-FDD NF plugin to nf-open-fdd

Draft, 2026-12-02. Nothing has moved.

## End state

| Repo | Holds | Knows about NF? |
|---|---|---|
| `bbartling/open-fdd` (core) | SQL FDD rules (`sql/fdd`), analytics SQL, pandas twins (`open_fdd/`), 223P roles (`roles/`), parity and stress tests, rule docs, PyPI package, rules bundle | No |
| `normalframework/nf-open-fdd` (plugin) | NF app (`nf-app/`, `lite/`, `shared/`), hooks, UI, Timescale glue, deploy/sync scripts, Caddy front door, NF runbooks, install zips | Yes; consumes a pinned core release |

The test for "done": core CI passes with no `nf-app/` directory and no `npm ci` in a plugin tree.

## The contract between the repos

Core publishes, per release tag, one versioned bundle (extend the existing `scripts/build_rules_bundle.py`, which today
ships per-rule SQL, helpers, schema, roles and a manifest). It must add the pieces the plugin reads today:

- `fdd-catalog.json` (built without NF class names, see step 2), `pack-postgres.json`
- `roles/` vendor files: `openfdd-roles.json`, `role-binding.json`, `roles-223p.ttl`, `roles.sha256`
- `sql/analytics/*.sql`, `schema/core.sql`, `unit_factors.json`, plot-spec data
- a parity oracle: `pip install open-fdd==X` gives the pandas reference and the canonical synthetic dataset

The plugin pins one bundle (version + sha256), vendors it with a check script, and proves its hooks match it.

## Where each parity leg lives after the split

| Leg | Today | After |
|---|---|---|
| pandas == SQL | Python pandas vs Node DuckDB from `nf-app/hooks/lib/engines.js` | Core: pandas vs a core-owned DuckDB runner (Python `duckdb`, already a test dependency) and Timescale |
| SPARQL client | `tests/parity/sparql_hook_runner.mjs` loads `nf-app/hooks/sparql_data.js`, `rdf.js` | Core keeps model queries vs rdflib/pyoxigraph; plugin proves its hook == the core oracle |
| Plugin hooks == core | implicit (same tree) | Plugin CI: Node DuckDB hook vs the pinned core pack and pandas oracle on the canonical datasets |

Three-way parity survives, split into a vendor-free core proof and a plugin conformance proof against a pinned core.

## Hardest couplings (from the inventory)

1. Core CI runs plugin source: `tests/parity/sql_run.mjs` requires `nf-app/hooks/lib/engines.js` and
   `nf-app/tests/fixtures/synthetic_dataset.js`; four workflows run `cd nf-app && npm ci`. Two required master checks depend on it.
2. Generated core artifacts live in the plugin tree (`nf-app/static/fdd-catalog.json`, `nf-app/rules/pack-postgres.json`)
   and core tools read them back (`sync_pypi_data.py`, doc generators, bundle, `contract/mock`, parity tests, check scripts).
3. The catalog build is circular: `build_rule_catalog.py` reads `nf-app/rules/nf_classes.json` and `role_overrides.json`.
4. Hand-ported twins: `open_fdd/parity/dataset.py` is a bit-exact port of `synthetic_dataset.js`; `open_fdd/nf/*` ports
   plugin JS; occupancy/schedule twins.
5. Shared version gates: `VERSION == nf-app/package.json`, one `vX.Y.Z` tag drives both app zips and the rules bundle,
   `npm audit (nf-app)` is a required master check.

## Steps (each a small PR; core steps first)

All in `bbartling/open-fdd` until step 7. Each step keeps every current check green.

1. **Move generated outputs to a core `build/` home.** Generators write `fdd-catalog.json` and `pack-postgres.json`
   under core (e.g. `sql/fdd/dist/`); `sync_shared.py`-style copy puts them into `nf-app/`. Core readers switch to the core path.
2. **Break the catalog cycle.** Split NF binding out of the catalog: core catalog carries 223P roles only; a plugin
   step adds NF class names from `nf_classes.json` / `role_overrides.json`. Move those two files under `nf-app/` ownership.
3. **Core-owned SQL runner for parity.** Python DuckDB runner over the core pack; run it alongside the Node leg until
   results are identical on all canonical datasets, then make it the required check.
4. **Canonical dataset owned by core.** Make `open_fdd/parity/dataset.py` the source; generate a fixture file the
   plugin consumes, instead of porting `synthetic_dataset.js`.
5. **SPARQL leg split.** Core keeps rdflib/pyoxigraph over the model queries; the hook-runner leg becomes a plugin test.
6. **Extend the rules bundle** to the contract above; publish it on each core tag; separate core and app version lines.
7. **Copy the plugin** (`nf-app/`, `lite/`, `shared/`, `deploy/nf-caddy/`, `scripts/nf/build_app_dist.py`,
   `scripts/nf/hooks/`, `scripts/nf/tools/`, `scripts/nf/sync_shared.py`, `tools/bacnet-scan/`, NF docs and skills,
   NF workflows) into nf-open-fdd with history (`git filter-repo` on a clone). Plugin CI pins the core bundle.
8. **Cut over**: core removes the plugin trees, NF docs become "Page moved" stubs to the NF repo, required checks
   updated (`npm audit (nf-app)` leaves core). Existing installs keep app ids `open-fdd` and `open-fdd-duckdb`.

## Open questions for Ben

- `open_fdd/nf/` (the `open-fdd-nf` PyPI client): keep in core as a generic NF consumer, or move with the plugin?
- `openapi/` + `contract/` (UI API contract and mock): core or plugin? It describes the plugin's UI API.
- `tools/bacnet-scan/`: NF ops tool or vendor-free core tool?
- Release cadence: does the plugin keep `5.0.x` while core starts its own line?
