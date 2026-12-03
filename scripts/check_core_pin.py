#!/usr/bin/env python3
"""Verify the pinned snapshot of core-generated files (core-pin.json).

The plugin does not build the SQL rule catalog, the SQL pack, the role vocabulary or the SQL analytics. It ships the
copies produced by bbartling/open-fdd at the pinned release. core-pin.json records the core version, its commit and
the sha256 of every copied file; this script fails when a copy was edited or is missing.

    python scripts/check_core_pin.py            # verify (CI)
    python scripts/check_core_pin.py --write    # re-record hashes after taking a new core bundle (set core.* by hand)
    python scripts/check_core_pin.py --against .core   # also: each copy equals the same path in the core checkout

Hashes are taken over the text with LF line endings, so a CRLF checkout on Windows still matches.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PIN = ROOT / "core-pin.json"

# Globs (relative to the repo root) of the files that are copies of core-generated output or core-owned data.
CORE_GENERATED = (
    "nf-app/static/fdd-catalog.json",
    "nf-app/rules/pack-*.json",
    "nf-app/static/roles/*",
    "nf-app/rules/analytics/*",
    "nf-app/static/motor-roles.js",
    "nf-app/static/plot-spec-data.js",
    "nf-app/timescale/core.sql",
    # core-owned test data the plugin tests read at the same relative paths (the Python-side twins live in core)
    "tests/fixtures/*_cases.json",
    "tests/fixtures/run_proof_*.json",
    "tests/fixtures/plot_spec/**/*",
    "open_fdd/data/*.json",
    "examples/sparql_data/*.rq",
)


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def listed() -> list[str]:
    found: set[str] = set()
    for pattern in CORE_GENERATED:
        found.update(p.relative_to(ROOT).as_posix() for p in ROOT.glob(pattern) if p.is_file())
    return sorted(found)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--write", action="store_true", help="re-record the file hashes in core-pin.json")
    ap.add_argument("--against", type=Path, help="core checkout at the pinned commit; every pinned file must equal it")
    args = ap.parse_args(argv)
    pin = json.loads(PIN.read_text(encoding="utf-8"))
    if args.write:
        pin["files"] = {rel: digest(ROOT / rel) for rel in listed()}
        PIN.write_text(json.dumps(pin, indent=2) + "\n", encoding="utf-8")
        print(f"recorded {len(pin['files'])} files for core {pin['core']['version']}")
        return 0
    problems = []
    for rel, want in pin["files"].items():
        path = ROOT / rel
        if not path.is_file():
            problems.append(f"missing {rel}")
        elif digest(path) != want:
            problems.append(f"changed {rel}: edit it in bbartling/open-fdd and take a new pinned bundle")
    if args.against is not None:
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=args.against, capture_output=True, text=True,
                              check=True).stdout.strip()
        if head != pin["core"]["commit"]:
            problems.append(f"{args.against} is at {head[:8]}, not the pinned {pin['core']['commit'][:8]}")
        for rel in pin["files"]:
            theirs = args.against / rel
            if not theirs.is_file():
                problems.append(f"{rel} is not in core at the pin")
            elif (ROOT / rel).is_file() and digest(theirs) != digest(ROOT / rel):
                problems.append(f"{rel} differs from core at the pin")
    extra = sorted(set(listed()) - set(pin["files"]))
    problems += [f"unpinned core-generated file {rel} (run --write)" for rel in extra]
    if problems:
        print("core pin check failed:\n  " + "\n  ".join(problems), file=sys.stderr)
        return 1
    print(f"core pin OK: core {pin['core']['version']} ({pin['core']['commit'][:8]}), {len(pin['files'])} files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
