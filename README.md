# nf-open-fdd

The [Normal Framework](https://normalframework.com) UI and hooks for the Open-FDD portable SQL core.

Open-FDD finds HVAC faults and supports retro-commissioning (RCx) on the building's edge box. Its rules and analytics
are portable SQL with pandas twins, tested for parity across engines. They live in
[bbartling/open-fdd](https://github.com/bbartling/open-fdd). This repository is the NF app that runs them inside
Normal Framework: the dashboard, the NF hooks, the install bundles and the deploy tools.

| | |
|---|---|
| App id | `open-fdd` (one app; 5.0.x sites upgrade in place) |
| Version | see [`VERSION`](VERSION) and [`CHANGELOG.md`](CHANGELOG.md) |
| Core | pinned in [`core-pin.json`](core-pin.json): core version, commit and the sha256 of every copied core file |
| Backends | DuckDB (single building: edge box, Raspberry Pi) or Timescale (multi-site, campus, portfolio). Both run the same SQL pack |

## What is here

| Path | What |
|---|---|
| `nf-app/` | The NF app: `app.json`, `static/` UI, `hooks/` (`fdd`, `history`, `weather`, `analytics`, `sparql`, `rdf`, `tuning`), `rules/` (the pinned SQL pack), `dev/mock-nf.mjs`, tests |
| `shared/` | Browser code shared by the UI pages (`scripts/nf/sync_shared.py` copies it into `nf-app/static`) |
| `open_fdd/nf/` | Python NF client and CLI (`open-fdd-nf`) |
| `openapi/`, `contract/` | UI API contract and its Node mock |
| `scripts/nf/` | Install bundle (`build_app_dist.py`), deploy and sync (`hooks/nf_app_sync.py`), read-only NF checks (`tools/`) |
| `deploy/nf-caddy/` | Optional Caddy front door |
| `tools/bacnet-scan/`, `tools/rdf-check/` | Read-only BACnet site scanner (run it on a PC), Turtle export checker |
| `docs/` | Install, upgrade, UI guide, NF runbooks (`docs/operations/nf/`) |

## Install

Download `open-fdd-<version>-duckdb.zip` or `open-fdd-<version>-timescale.zip` from the
[releases](https://github.com/normalframework/nf-open-fdd/releases), or deploy from a checkout:

```bash
python3 scripts/nf/hooks/nf_app_sync.py --env <protected-env-file> doctor nf-app/app.json
python3 scripts/nf/hooks/nf_app_sync.py --env <protected-env-file> install nf-app/app.json --remove-old
```

The env file (`NF_CONSOLE_URL`, `CONSOLE_USERNAME`, `CONSOLE_PASSWORD`) stays outside git. Upgrade steps, Timescale and
the Caddy front door: [`docs/install.md`](docs/install.md).

## Develop

No NF box is needed:

```bash
cd nf-app && npm ci && npm run typecheck && cd ..
python3 scripts/check_core_pin.py
python3 scripts/fetch_core.py                 # core at the pin, into .core/ (gitignored)
OPENFDD_PYTHON=python3 node --test nf-app/tests/*.test.mjs
node nf-app/dev/mock-nf.mjs                   # then http://127.0.0.1:8765/api/v1/apps/static/open-fdd/
```

CI uses Node 22. Tests that compare the hooks with core sources skip without `.core/`, and CI always fetches it.

## The core pin

The plugin does not build rules. It ships the SQL pack, the rule catalog, the role files and the analytics SQL from
one tested core release. To take a new core release:

1. Copy the core's generated files at the new tag into the same paths here.
2. Set `core.version` and `core.commit` in `core-pin.json`.
3. Run `python3 scripts/check_core_pin.py --write`, then `python3 scripts/fetch_core.py` and
   `python3 scripts/check_core_pin.py --against .core`.
4. Run the tests and note the core version in the CHANGELOG.

A rule fix is made in bbartling/open-fdd, never here.

## License

MIT. See [LICENSE](LICENSE).
