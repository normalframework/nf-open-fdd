---
title: Timescale SQL ownership (core vs plugin)
parent: Operations (NF)
---

# Timescale SQL ownership (core vs plugin)

Open-FDD on the Timescale backend applies three SQL files in a fixed order. Only one file is owned and edited in **this** repository; the rest come from the pinned **open-fdd core** release.

| File | Location in nf-open-fdd | Owner | Changes how |
| --- | --- | --- | --- |
| `core.sql` | `nf-app/timescale/core.sql` (copy) | **Core** (`bbartling/open-fdd`, `sql/fdd/schema/core.sql`) | Core release → update `core-pin.json` → `scripts/fetch_core.py` |
| `adapter_nf.sql` | `nf-app/timescale/adapter_nf.sql` | **Plugin (this repo)** | Edit here when NF's Timescale DDL differs from the documented default |
| `install.sql` | `nf-app/timescale/install.sql` | **Plugin (this repo)** | Open-FDD retention, hypertables, jobs |

`hooks/lib/timescale.js` `install()` runs **`core.sql` → `adapter_nf.sql` → `install.sql`**. The adapter is the **only** place that references NF's `public.data`, `public.points`, and related layout. Rule SQL, `fdd.point`, and `fdd.rule_result` live in core-owned `core.sql`.

## Normal Framework bundled Timescale

NF ships a Timescale/PostgreSQL northbound connector (see [NF Timescale docs](https://docs.normal.dev/timescale)). Open-FDD's test image pin is **`timescale/timescaledb:2.32.1-pg17`** (`nf-app/timescale/README.md`), chosen to track current TimescaleDB 2.x on PostgreSQL 17. Before upgrading NF or the database image on a live box:

1. Confirm NF's release notes for the bundled Timescale/Postgres major version.
2. Run `node --test nf-app/timescale/test/bounds.test.mjs` (no database) and, with Docker, the disposable suite in `nf-app/timescale/test/`.
3. If NF's `data` / `points` DDL changed, adjust **`adapter_nf.sql` only** (not core SQL), then re-apply the three-file chain.

The `pg` client pin in this app (**8.23.1**) speaks protocol to PostgreSQL 17; it does not need to match the server minor version.

## When to edit `adapter_nf.sql`

Edit when `psql \d data`, `\d points`, or layer views differ from the comments at the top of `adapter_nf.sql` (schema name, value type, uuid column). The view **`openfdd.nf_samples`** must expose `point_uuid` equal to NF point uuids the FDD hook binds. **`fdd.input_sample`** joins those samples to `fdd.point` for SI values.

Do not fork rule logic into the adapter; keep it a thin mapping layer.

See also [Timescale setup](../../nf-app/timescale/README.md) and [Install](../../install.md#timescale-option-and-schema-preflight).