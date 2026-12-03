#!/usr/bin/env python3
"""Check out the pinned core (core-pin.json) into .core/ for the tests that need core sources.

A handful of plugin tests compare the hooks with the core: they read core fixtures (tests/fixtures, examples,
sql/fdd) or import the core pandas package (open_fdd). They find the checkout through OPENFDD_CORE (default
<repo>/.core) and are skipped, with a message, when it is absent.

    python scripts/fetch_core.py
    PYTHONPATH=.core OPENFDD_PYTHON=python node --test nf-app/tests/core/*.test.mjs
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def run(*cmd: str, cwd: Path | None = None) -> None:
    subprocess.run(cmd, cwd=cwd, check=True)


def main() -> int:
    core = json.loads((ROOT / "core-pin.json").read_text(encoding="utf-8"))["core"]
    dest = ROOT / ".core"
    if not (dest / ".git").is_dir():
        run("git", "clone", "--quiet", f"https://github.com/{core['repo']}.git", str(dest))
    run("git", "fetch", "--quiet", "origin", core["commit"], cwd=dest)
    run("git", "checkout", "--quiet", core["commit"], cwd=dest)
    print(f"core {core['version']} at {core['commit'][:8]} in {dest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
