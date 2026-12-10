# Agent guide: nf-open-fdd

This repository is the Normal Framework (NF) app `open-fdd`: the UI and hooks for the Open-FDD portable SQL core. The
rules, the analytics SQL, the pandas twins, parity and the 223P role contract live in
[bbartling/open-fdd](https://github.com/bbartling/open-fdd). Read [README.md](README.md) and
[docs/architecture/adr-014-open-fdd-as-nf-plugin.md](docs/architecture/adr-014-open-fdd-as-nf-plugin.md) first. Task
skills are in [`openfdd_agent_spec/skills/`](openfdd_agent_spec/skills/), loaded through `.claude/skills/` and
`.agents/skills/`.

## The core is pinned, not edited here

- `core-pin.json` names one core release (version, commit) and the sha256 of every file copied from it: the SQL pack,
  the rule catalog, the role files, the analytics SQL, `timescale/core.sql` and the core test fixtures.
- `python3 scripts/check_core_pin.py` fails on an edited, missing or unpinned copy. `--against .core` also compares
  them with core at the pinned commit (`python3 scripts/fetch_core.py` checks it out).
- A rule, threshold, role or analytic changes in bbartling/open-fdd, gets a core release, and is then taken here as a
  new pin. Never hand-edit a pinned file.

## Rules

1. **SI math only.** Hooks and the UI compute in SI. Imperial is display only, through `nf-app/static/units.js`
   (`ofddUnits`).
2. **Roles come from the core.** Points bind to the 223P roles of the pinned `nf-app/static/roles/openfdd-roles.json` through NF
   classes, then Haystack markers. No site names, equipment names, point names, uuids or IPs in code.
3. **Faults are the bottom lane.** Show faults only with `rcxWithFaultLane(option, lanes)` (`static/rcx.js`). New charts
   register with `rcxView({...})` and an entry in `nf-app/rcx-parity.json`.
4. **Strict CSP, one exception.** No inline scripts or styles. Every library is vendored, pinned (never a release
   younger than two weeks) and served by the app. The only remote script is the Normal Online (portal) login: when NF
   reports Clerk, `static/nf.js` loads `clerk-js` at the exact pinned `CLERK_JS_VERSION`, so the page CSP keeps
   `script-src 'self' https:`. Do not add any other remote script. Bump the Clerk pin in `shared/static/nf.js`, then
   run `python3 scripts/nf/sync_shared.py`.
5. **One engine path per backend.** `engine: auto` uses Timescale when the `timescale` option is set, otherwise Node
   DuckDB (`@duckdb/node-api` `2.0.1-r.1`, Parquet history). There is no fallback. If DuckDB cannot load, the run
   fails. Both backends run the same pinned SQL pack.
6. **No default engine caps.** DuckDB `memory_limit`/`threads` and Timescale pool or `work_mem` limits are opt-in app
   options for a small host (`duckdbMemoryLimit`, `duckdbThreads` on a 1 GB Raspberry Pi), never defaults.
   `nf-app/tests/duckdb-engine.test.mjs` pins this. Analytics follows the same opt-in caps: its in-process DuckDB
   connection takes the validated options of `duckDbOptions` (`engines.js`, env fallbacks included), passed explicitly from
   the hook config, and has no `SET threads` of its own (`nf-app/tests/sql-analytics-run.test.mjs`). Analytics tests
   compare floats with a relative 1e-9 tolerance, never exactly.
7. **Small PRs**, one concern each, with the docs page that describes the change.

## Tests to run before a PR

CI uses Node 22. Do not move the app to another major.

```bash
(cd nf-app && npm ci && npm run typecheck)
python3 scripts/check_core_pin.py && python3 scripts/fetch_core.py && python3 scripts/check_core_pin.py --against .core
OPENFDD_PYTHON=python3 node --test nf-app/tests/*.test.mjs
python3 -m pytest -q tests
python3 scripts/nf/sync_shared.py --check && python3 scripts/nf/build_app_dist.py --check
```

Local development needs no NF box: `node nf-app/dev/mock-nf.mjs`, then open
`http://127.0.0.1:8765/api/v1/apps/static/open-fdd/`.

## Deploy

```bash
python3 scripts/nf/hooks/nf_app_sync.py --env ~/.secrets/nf_console.env push nf-app/app.json
```

The env file lives outside git. NF caches app js/css for 1 hour and json/html for 5 minutes, so reload with `?v=N`
after a deploy. The repository owner deploys NF sites. Coding agents open the PR. They do not push to a live console
unless the owner assigned that exact deploy.

## Never

- Never write BACnet (or any protocol) to field devices. The app writes only its own result points and weather
  variables, and only a human deploy does that.
- Never map or poll every point on a live HVAC system. Read the NF model and the points the task names.
- Never pass an existing point uuid to `POST /api/v1/bacnet/local` (it overwrites that point).
- Never deploy heavy things to a Pi or other small box. Build, test and run engines on a PC.
- Never commit secrets: NF passwords, API keys, tokens, `auth.caddy`, certificates, private hostnames.
- Never add engine-specific rule code or a second historian or auth system; NF owns those.

## Release

`VERSION` and `nf-app/package.json` carry the app version. A `vX.Y.Z` tag runs `nf-app-release.yml`, which builds
`open-fdd-<version>-duckdb.zip` and `open-fdd-<version>-timescale.zip` with `scripts/nf/build_app_dist.py`. Write the
release notes (upgrade steps, the pinned core version, any fault-hour change from the core) when the tag is pushed.
