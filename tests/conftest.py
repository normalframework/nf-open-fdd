"""Pytest wiring for the plugin's Python tests.

The plugin owns ``open_fdd.nf`` (the NF client); the rest of the ``open_fdd`` package (pandas rules, roles, SQL
renderers) is the core. Tests that import the core need the pinned checkout from ``python scripts/fetch_core.py``
(``.core/``, or the directory in ``OPENFDD_CORE``) and a Python with the core's dependencies. When the checkout is
absent those tests are skipped with a message; they never fall back to some other installed ``open-fdd``.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CORE = Path(os.environ.get("OPENFDD_CORE", ROOT / ".core")).resolve()
HAVE_CORE = (CORE / "open_fdd" / "__init__.py").is_file()

# Test modules that import the core package or read core sources/fixtures.
NEEDS_CORE = {"test_nf_export_folder.py", "test_nf_sparql_data.py", "test_open_fdd_nf.py"}

if HAVE_CORE:
    sys.path.insert(0, str(CORE))
    sys.path.insert(0, str(ROOT))
    import open_fdd  # the core package

    # graft the plugin's open_fdd/nf onto the core package
    open_fdd.__path__.append(str(ROOT / "open_fdd"))


def pytest_collection_modifyitems(config, items):
    if HAVE_CORE:
        return
    skip = pytest.mark.skip(reason="needs the pinned core checkout (python scripts/fetch_core.py)")
    for item in items:
        if Path(str(item.fspath)).name in NEEDS_CORE:
            item.add_marker(skip)


def pytest_report_header(config):
    return f"open-fdd core: {CORE if HAVE_CORE else 'not found (run scripts/fetch_core.py); core-dependent tests skipped'}"
