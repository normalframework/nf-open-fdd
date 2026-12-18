"""Standalone UI bundle build script (#43)."""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("build_ui_bundle", ROOT / "scripts/nf/build_ui_bundle.py")
mod = importlib.util.module_from_spec(_spec)
sys.modules["build_ui_bundle"] = mod
assert _spec.loader
_spec.loader.exec_module(mod)


def test_ui_bundle_check():
    assert mod.main(["--check"]) == 0