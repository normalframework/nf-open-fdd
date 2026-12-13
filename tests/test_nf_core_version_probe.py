"""nf#30: doctor / install / push read fdd.schema_meta core_version from the NF-side schema probe."""
import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("nf_app_sync_core30", ROOT / "scripts" / "nf" / "hooks" / "nf_app_sync.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


def test_probe_core_version_behind_fails_with_remedy():
    lvl, text = sync.probe_verdict({"ok": False, "installed": 6, "required": 6, "core_ok": False,
                                    "core_version": 0, "core_required": 5})
    assert lvl == "FAIL"
    assert "core_version is 0" in text and "requires 5" in text
    assert "core.sql" in text


def test_probe_core_version_behind_is_never_a_pass_even_if_ok_true():
    lvl, _ = sync.probe_verdict({"ok": True, "installed": 6, "required": 6, "core_version": 4, "core_required": 5})
    assert lvl == "FAIL"


def test_probe_current_core_passes_and_names_it():
    lvl, text = sync.probe_verdict({"ok": True, "installed": 6, "required": 6, "core_ok": True,
                                    "core_version": 5, "core_required": 5})
    assert lvl == "PASS"
    assert "core_version 5" in text


def test_older_probe_without_core_fields_keeps_old_verdicts():
    assert sync.probe_verdict({"ok": True, "installed": 6, "required": 6})[0] == "PASS"
    lvl, text = sync.probe_verdict({"ok": False, "installed": 5, "required": 6})
    assert lvl == "FAIL" and "requires 6" in text
