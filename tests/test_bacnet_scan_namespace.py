"""BACnet scan vs NF model RDF namespaces are documented and aligned (#43)."""
from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCAN_PY = ROOT / "tools/bacnet-scan/bacnet_site_scan.py"
SCAN_JSON = ROOT / "tools/bacnet-scan/scan_namespace.json"
DOC = ROOT / "docs/operations/nf/bacnet-scan-namespace.md"
MODEL_JS = ROOT / "shared/static/model.js"


def _scan_constant_from_py() -> str:
    text = SCAN_PY.read_text(encoding="utf-8")
    m = re.search(r'SCAN\s*=\s*Namespace\("([^"]+)"\)', text)
    assert m, "bacnet_site_scan.py must define SCAN = Namespace(...)"
    return m.group(1)


def test_scan_namespace_json_matches_python():
    ns = json.loads(SCAN_JSON.read_text(encoding="utf-8"))
    assert ns["scan"] == _scan_constant_from_py()


def test_docs_name_both_namespaces():
    doc = DOC.read_text(encoding="utf-8")
    model = MODEL_JS.read_text(encoding="utf-8")
    assert "urn:nf:" in doc and "urn:bacnet-site-scan:" in doc
    assert 'return "urn:nf:"' in model
    assert "scan_namespace.json" in doc