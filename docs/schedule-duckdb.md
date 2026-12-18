# DuckDB builds and the occupancy `schedule` app option

On the DuckDB engine bundle (no Timescale option), the site's weekly occupancy calendar is read from the app option `schedule`: the same JSON document that Timescale stores per site as `OCC-CALENDAR` in `fdd.rule_config`.

## Why the Overview editor is read-only on DuckDB

The NF app page runs with **viewer** credentials. It may call read APIs such as `GET /api/v1/apps` and invoke app hooks, but it **cannot** safely issue the owner-only `PUT` that changes app options on the console. A forged or leaked viewer session must not rewrite the `schedule` option (which would change occupied hours for every site on that app install).

Timescale installs persist the calendar through the **`tuning` hook** (`OCC-CALENDAR`, revision-checked per site), which uses the hook runner's credentials on the box—not the browser's viewer token.

## What to do on DuckDB

1. Edit the grid in the Overview to preview occupied hours (charts follow the draft).
2. Copy the JSON from the read-only textarea.
3. In the NF console, set the app option `schedule` to that JSON (owner credentials).

Invalid JSON or overlapping midnight wraps are rejected by the same `normalizeCalendar` rules as Timescale saves; fix the grid before copying.

See also [ui-guide.md](ui-guide.md) (occupancy precedence) and ADR-014 for the plugin model.