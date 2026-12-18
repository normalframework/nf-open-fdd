"""OpenAPI InputName stays aligned with nf-app/static/roles/openfdd-roles.json (#43)."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location(
    "sync_openapi_input_names", ROOT / "scripts/nf/sync_openapi_input_names.py"
)
sync = importlib.util.module_from_spec(_spec)
assert _spec.loader
_spec.loader.exec_module(sync)


def test_input_name_block_matches_rule_inputs():
    roles = json.loads((ROOT / "nf-app/static/roles/openfdd-roles.json").read_text(encoding="utf-8"))
    want = sorted(r["role"] for r in roles["roles"] if r.get("rule_input"))
    block, names = sync.input_name_block()
    assert names == want
    assert f"One of the {len(want)} `rule_input` roles" in block


def test_openapi_input_names_sync_check():
    assert sync.main(["--check"]) == 0