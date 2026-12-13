"""nf#31: the Python twin of the FDD binder (nf/model.py bind_roles) gates catalog equip_markers / equip_forbid on the
owning equip, with Haystack 4 subtyping (a vav is an airTerminalUnit), like static/fdd.js roleScore."""
import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODEL_PY = next(ROOT.glob("*/nf/model.py"))   # the plugin's own copy (conftest may graft the core package first)
if str(ROOT) not in sys.path:
    sys.path.append(str(ROOT))
_spec = importlib.util.spec_from_file_location("plugin_nf_model_equip_gate", MODEL_PY)
model = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = model   # dataclasses resolve their module by name
_spec.loader.exec_module(model)

DAT, TU_DAT = "discharge_air_temperature", "terminal_unit_discharge_air_temperature"


def equip(eid, markers):
    return {"uuid": f"u-{eid}", "name": eid, "attrs": {"id": eid, "siteRef": "s", "markers": markers}}


def dat_point(equip_ref, cls="discharge-air-temp-sensor"):
    attrs = {"siteRef": "s", "equipRef": equip_ref, "markers": "point,discharge,air,temp,sensor,his", "unit": "°C"}
    if cls:
        attrs["class"] = cls
    return model.to_point({"uuid": f"p-{equip_ref}", "name": "DA-T", "attrs": attrs})


def bound(e, p):
    out = model.bind_roles([DAT, TU_DAT], [p], model.load_catalog(), e)
    return {r: [x.uuid for x in pts] for r, pts in out.items()}


def test_vav_discharge_temp_binds_only_the_terminal_role():
    for markers in ("equip,vav", "equip,vav,hot,water,reheat", "equip,airTerminalUnit"):
        e = equip("VAV-1", markers)
        assert bound(e, dat_point("VAV-1")) == {DAT: [], TU_DAT: ["p-VAV-1"]}, markers
        assert bound(e, dat_point("VAV-1", cls="")) == {DAT: [], TU_DAT: ["p-VAV-1"]}, markers


def test_ahu_discharge_temp_binds_only_the_ahu_role():
    for markers in ("equip,ahu", "equip,rtu"):
        e = equip("AHU-1", markers)
        assert bound(e, dat_point("AHU-1")) == {DAT: ["p-AHU-1"], TU_DAT: []}, markers


def test_no_equip_keeps_the_old_ungated_binding():
    out = model.bind_roles([DAT, TU_DAT], [dat_point("X")], model.load_catalog())
    assert len(out[DAT]) == 1 and len(out[TU_DAT]) == 1


def test_bind_equipment_gates_on_each_equip():
    vav, ahu = equip("VAV-9", "equip,vav"), equip("AHU-9", "equip,ahu")
    m = model.Model(sites=[], equips=[vav, ahu], devices=[], points=[dat_point("VAV-9"), dat_point("AHU-9")])
    by = {b.equip: b for b in model.bind_equipment(m, roles=[DAT, TU_DAT])}
    assert set(by["VAV-9"].roles) == {TU_DAT}
    assert set(by["AHU-9"].roles) == {DAT}
