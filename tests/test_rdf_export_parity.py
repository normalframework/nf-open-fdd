"""JS modelToTurtle and Python read_turtle agree on the shared export fixture (#43)."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NODE_SCRIPT = ROOT / "nf-app" / "tests" / "fixtures" / "rdf_to_turtle.mjs"


def _js_turtle() -> str:
    return subprocess.run(
        ["node", str(NODE_SCRIPT)], cwd=ROOT, check=True, capture_output=True, text=True, timeout=60,
    ).stdout


def test_js_and_python_rdf_exports_agree():
    pytest.importorskip("rdflib")
    from open_fdd.nf.export import read_turtle  # noqa: E402

    turtle = _js_turtle()
    assert "urn:nf:" in turtle
    model = read_turtle(turtle)
    assert [s["uuid"] for s in model.sites] == ["11111111-0000-4000-8000-000000000001"]
    assert [e["uuid"] for e in model.equips] == ["11111111-0000-4000-8000-000000000002"]
    assert sorted(p.uuid for p in model.points) == [
        "11111111-0000-4000-8000-000000000004",
        "11111111-0000-4000-8000-000000000005",
    ]