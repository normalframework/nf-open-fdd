// node --test nf-app/tests/equip-role-gate.test.mjs — nf#31: the FDD binder (static/fdd.js roleScore / bindRoles, which
// the FDD hook loads unchanged) applies each catalog role's equip_markers / equip_forbid against the owning equip's
// markers, with Haystack 4 subtyping (a vav is an airTerminalUnit, an rtu an ahu), the same gate as rcx-overview.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const dir = new URL("../static/", import.meta.url);
const catalog = JSON.parse(readFileSync(new URL("fdd-catalog.json", dir), "utf8"));
const load = (...files) => {
  const ctx = vm.createContext({ console, URLSearchParams, TextDecoder, atob, btoa });
  for (const f of files) vm.runInContext(readFileSync(new URL(f, dir), "utf8"), ctx, { filename: f });
  return ctx;
};
const ctx = load("paging.js", "nf.js", "model.js", "fdd.js");

const equip = (id, markers) => ({ uuid: `u-${id}`, name: id, pointType: "EQUIPMENT", attrs: { id, siteRef: "s", markers } });
const point = (id, equipRef, markers, cls = "") => ({ uuid: `u-${id}`, name: id, pointType: "POINT",
  attrs: { siteRef: "s", equipRef, markers, kind: "Number", unit: "°C", ...(cls ? { class: cls } : {}) } });

const DAT = "discharge_air_temperature";
const TU_DAT = "terminal_unit_discharge_air_temperature";
const HTG = "heating_valve_position_command";
const TU_HTG = "terminal_unit_heating_valve_position_command";

/** Roles of `roles` the equip's own points bind to (uuid lists), through the FDD binder with the owning equip. */
function bound(e, pts, roles) {
  const model = { sites: [], equips: [e], devices: [], points: pts.map(ctx.toPoint) };
  const out = ctx.bindRoles(roles, ctx.equipPool(e, model), catalog, e);
  return Object.fromEntries(roles.map((r) => [r, Array.from(out[r], (p) => p.uuid)]));
}

test("catalog: the two discharge-air roles share the class and differ only by the equip gate", () => {
  assert.ok(catalog.roles[DAT].classes.includes("discharge-air-temp-sensor"));
  assert.ok(catalog.roles[TU_DAT].classes.includes("discharge-air-temp-sensor"));
  assert.deepEqual(Array.from(catalog.roles[DAT].equip_forbid), ["airTerminalUnit"]);
  assert.deepEqual(Array.from(catalog.roles[TU_DAT].equip_markers), ["airTerminalUnit"]);
});

test("a vav-tagged VAV discharge temp binds only terminal_unit_discharge_air_temperature", () => {
  for (const markers of ["equip,vav", "equip,vav,hot,water,reheat", "equip,airTerminalUnit", "equip,cav"]) {
    const e = equip("VAV-1", markers);
    const got = bound(e, [point("DA-T", "VAV-1", "point,discharge,air,temp,sensor,his", "discharge-air-temp-sensor")], [DAT, TU_DAT]);
    assert.deepEqual(got, { [DAT]: [], [TU_DAT]: ["u-DA-T"] }, markers);
  }
});

test("an AHU (or an rtu) discharge temp binds only discharge_air_temperature", () => {
  for (const markers of ["equip,ahu", "equip,rtu"]) {
    const e = equip("AHU-1", markers);
    const got = bound(e, [point("DA-T", "AHU-1", "point,discharge,air,temp,sensor,his", "discharge-air-temp-sensor")], [DAT, TU_DAT]);
    assert.deepEqual(got, { [DAT]: ["u-DA-T"], [TU_DAT]: [] }, markers);
  }
});

test("marker-only binding (no NF class) follows the same equip gate", () => {
  const vav = equip("VAV-2", "equip,vav");
  assert.deepEqual(bound(vav, [point("DA-T", "VAV-2", "point,discharge,air,temp,sensor,his")], [DAT, TU_DAT]),
    { [DAT]: [], [TU_DAT]: ["u-DA-T"] });
  const ahu = equip("AHU-2", "equip,ahu");
  assert.deepEqual(bound(ahu, [point("DA-T", "AHU-2", "point,discharge,air,temp,sensor,his")], [DAT, TU_DAT]),
    { [DAT]: ["u-DA-T"], [TU_DAT]: [] });
});

test("the terminal reheat command binds only on a terminal unit", () => {
  const vav = equip("VAV-3", "equip,vav,hot,water,reheat");
  assert.deepEqual(bound(vav, [point("RH", "VAV-3", "point,reheat,cmd,his", "reheat-cmd")], [HTG, TU_HTG]),
    { [HTG]: [], [TU_HTG]: ["u-RH"] });
  const ahu = equip("AHU-3", "equip,ahu");
  assert.deepEqual(bound(ahu, [point("RH", "AHU-3", "point,reheat,cmd,his", "reheat-cmd")], [HTG, TU_HTG]),
    { [HTG]: [], [TU_HTG]: [] }, "an AHU never fills a terminal_unit_* role");
});

test("equipRules: VAV rules see terminal_unit_* roles and never the AHU-side discharge temp", () => {
  const e = equip("VAV-4", "equip,vav");
  const model = { sites: [], equips: [e], devices: [],
    points: [point("DA-T", "VAV-4", "point,discharge,air,temp,sensor,his", "discharge-air-temp-sensor")].map(ctx.toPoint) };
  const rows = Array.from(ctx.equipRules(e, model, catalog));
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.ok(!(r.bound[DAT] || []).length, `${r.rule.id} bound the AHU-side ${DAT} on a VAV`);
  }
  assert.ok(rows.some((r) => (r.bound[TU_DAT] || []).length), "some VAV rule reads the terminal discharge temp");
});

test("no owning equip given: no equip gate (back-compatible callers)", () => {
  const p = ctx.toPoint(point("DA-T", "X", "point,discharge,air,temp,sensor,his", "discharge-air-temp-sensor"));
  const out = ctx.bindRoles([DAT, TU_DAT], [p], catalog);
  assert.equal(out[DAT].length, 1);
  assert.equal(out[TU_DAT].length, 1);
});

test("roleFitsEquip / equipHasMarker: Haystack 4 subtypes and conjuncts", () => {
  const fits = (role, markers) => vm.runInContext("roleFitsEquip", ctx)(catalog.roles[role], new Set(markers.split(",")));
  assert.equal(fits(TU_DAT, "equip,vav"), true);
  assert.equal(fits(TU_DAT, "equip,chilledBeam"), true);
  assert.equal(fits(TU_DAT, "equip,ahu"), false);
  assert.equal(fits(DAT, "equip,vav"), false);
  assert.equal(fits(DAT, "equip,fcu"), true);
  assert.equal(fits("air_handling_unit_discharge_air_temperature", "equip,doas"), true);
  assert.equal(fits("supply_fan_operating_status", "equip,cooling,tower,coolingTower"), false);
});
