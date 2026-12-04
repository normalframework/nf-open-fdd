# Changelog

The plugin's app line (`VERSION`, `nf-app/package.json`, tags `vX.Y.Z`). The rule and analytics math has its own line in
[bbartling/open-fdd](https://github.com/bbartling/open-fdd); `core-pin.json` records which core release this plugin ships.
Entries before 5.1.0 are in the core repository's changelog (the plugin lived there through 5.0.23).

## Unreleased

- The `fdd` hook logs each phase as `phase start: <name>` / `phase end: <name> <ms> ms` plus one `phase timings: ...; slowest: ...` line, and the Parquet store check (leftover lock/wal/tmp files), so the last `phase start:` line names a stalled phase (nf-open-fdd#2). Diagnostics only; no behaviour change.

## 5.1.0

- First release from normalframework/nf-open-fdd; app id unchanged (`open-fdd`, so a 5.0.x site upgrades in place); pins core 5.0.23 bundle.
- The plugin tree (`nf-app/`, `shared/`, `open_fdd/nf/`, `openapi/`, `contract/`, deploy and sync scripts, NF runbooks and docs, workflows) moved here with its git history from bbartling/open-fdd v5.0.23.
- `core-pin.json` pins the core release (version, commit, sha256 of each copied core-generated file); `scripts/check_core_pin.py` verifies it and `scripts/fetch_core.py` checks out the pinned core for the tests that compare the hooks with core sources.
