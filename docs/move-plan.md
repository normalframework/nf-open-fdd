# Move plan: Open-FDD NF plugin to nf-open-fdd

Updated 2026-12-03. Step 7 (copy the plugin here with history) is done on `port/plugin-5.1.0`; the core cut-over (step 8) is still open.
Open work is tracked in [normalframework/nf-open-fdd#2](https://github.com/normalframework/nf-open-fdd/issues/2).

## End state

| Repo | Holds | Knows about NF? |
|---|---|---|
| `bbartling/open-fdd` (core) | SQL FDD rules (`sql/fdd`), analytics SQL, pandas twins (`open_fdd/`), 223P roles (`roles/`), parity and stress tests, rule docs, PyPI package, rules bundle | No |
| `normalframework/nf-open-fdd` (plugin) | NF app (`nf-app/`, `shared/`), hooks, UI, Timescale glue, deploy/sync scripts, Caddy front door, NF runbooks, install zips | Yes; consumes a pinned core release |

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

1. **Move generated outputs to a core home.** Done (open-fdd#1845): generators write `sql/fdd/generated/` and copy the
   catalog and pack into `nf-app/`. Core readers use the core path.
2. **Break the catalog cycle.** Done (open-fdd#1848): role bindings come from the `haystack` block of
   `roles/openfdd-roles.json`, equipment kinds from `sql/fdd/equipment_kinds.json`, and `nf-app/rules/role_overrides.json`
   is gone. The build fails on a mapped role with no binding.
3. **Core-owned SQL runner for parity.** Done (open-fdd#1850): core parity defaults to Python DuckDB over the core
   pack. The nightly stress keeps the Node leg until the plugin repo owns it.
4. **Canonical dataset owned by core.** Open (core 5.1.0). Make `open_fdd/parity/dataset.py` the source; generate a fixture file the
   plugin consumes, instead of porting `synthetic_dataset.js`.
5. **SPARQL leg split.** Open (core 5.1.0). Core keeps rdflib/pyoxigraph over the model queries; the hook-runner leg becomes a plugin test.
6. **Extend the rules bundle** (open, core 5.1.0) to the contract above; publish it on each core tag; separate core and app version lines.
7. **Copy the plugin** (done on `port/plugin-5.1.0`, 277 commits of history kept via `git filter-repo`; `nf-app/`, `shared/`, `open_fdd/nf/`, `openapi/`, `contract/`, `deploy/nf-caddy/`, `scripts/nf/build_app_dist.py`,
   `scripts/nf/hooks/`, `scripts/nf/tools/`, `scripts/nf/sync_shared.py`, `tools/bacnet-scan/`, NF docs and skills,
   NF workflows, `tools/rdf-check/`) into nf-open-fdd. Until the core publishes the bundle (step 6), `core-pin.json` pins the core release (5.0.23, commit `df956625`) by the sha256 of every copied core-generated file (`scripts/check_core_pin.py`), and `scripts/fetch_core.py` checks out that commit for the few tests that read core sources.
8. **Cut over** (open): core removes the plugin trees, NF docs become "Page moved" stubs to the NF repo, required checks
   updated (`npm audit (nf-app)` leaves core). Existing installs keep the app id `open-fdd`; the retired ids `open-fdd-duckdb` and `open-fdd-lite` stay in `replaces`.

## Decisions (2026-12-02)

- **`open_fdd/nf/` moves to this repo** as its own PyPI package (`open-fdd-nf`, depends on `open-fdd`). It is an NF
  client and a set of ports of plugin JS, so it belongs next to that JS.
- **`openapi/` + `contract/` move here.** They describe the plugin's UI API.
- **`tools/bacnet-scan/` moves here** (NF site operations).
- **Versions:** the plugin keeps the app line, starting with `5.1.0` here (first release from this repo, app id unchanged); core keeps the `open-fdd` PyPI line and tags the rules bundle.
- **One generated source (5.1.0).** Until the split, `build_rule_catalog.py` and `build_sql_pack.py` write
  `sql/fdd/generated/` and keep copies in `nf-app/static/` and `nf-app/rules/` (three catalog files in all). At the
  split, core drops the copies and this repo builds them from the pinned rules bundle.
- **`lite/` is gone.** It was removed in 5.0.23: one app (`open-fdd`) with two storage backends, DuckDB and Timescale. Nothing to decide.

## Testing SPARQL in a core with no NF

No HTTP API. A test server adds a service to maintain and proves nothing the plugin's own API test does not.
(The archived `sparql-playground` API lives on in `bbartling/bask-223p` for demos.) Core tests SPARQL in process:

1. Core owns the binding queries (`.rq` files) and synthetic 223P models (Turtle fixtures), shipped in the bundle.
2. Two independent engines, rdflib and pyoxigraph (same engine family as the plugin's `oxigraph`), must return the
   same point-to-role bindings for every fixture.
3. Three-way: pandas on directly mapped columns == SQL pack == pandas/SQL on the inputs the SPARQL bindings resolve.
   That keeps pandas == SQL == SPARQL with no NF code.
4. The plugin's conformance test runs its `sparql_data` hook on the same `.rq` + Turtle from the pinned bundle and
   must return identical bindings; its HTTP layer is tested against the real NF API there.
