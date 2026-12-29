// node --test nf-app/tests/overview-dashboard.test.mjs - Analytics tab fleet panels after dashboard IA.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { dashboardModel } from "./fixtures/dashboard_model.mjs";

const dir = new URL("../static/", import.meta.url);
const catalog = JSON.parse(readFileSync(new URL("fdd-catalog.json", dir), "utf8"));
function load() {
  const ctx = vm.createContext({ console, URLSearchParams, TextDecoder, atob, btoa, localStorage: { getItem: () => "si" } });
  ctx.FAULT_LANE = { lineStyle: { color: "red" }, areaStyle: { color: "red" } };
  ctx.pickWindow = () => 3600; ctx.ofddChart = () => ({}); ctx.ofddRender = () => {};
  for (const f of ["units.js", "paging.js", "nf.js", "model.js", "fdd.js", "schedule.js", "charts.js", "rcx.js", "motor-roles.js", "plot-spec-data.js", "fdd-plots.js", "rcx-overview.js", "rcx-presets.js", "energy.js", "dashboard-ia.js"]) {
    vm.runInContext(readFileSync(new URL(f, dir), "utf8"), ctx, { filename: f });
  }
  ctx.get = (n) => vm.runInContext(n, ctx);
  return ctx;
}
/** Visible Analytics panels for a model (same filter as dashboard-ia.js). */
function analyticsPanels(plant) {
  const ctx = load(), { records, points } = dashboardModel({ plant });
  const model = { sites: records.filter((r) => r.pointType === "SITE"), equips: records.filter((r) => r.pointType === "EQUIPMENT"), devices: [], points: points.map(ctx.toPoint) };
  const { ready } = ctx.rcxPlan(model.equips, model, catalog, { tab: "analytics", single: false });
  return new Set(ready.map((x) => x.view.id));
}

const ANALYTICS_CORE = ["zone_comfort_rank", "zone_temps", "ahu-runtime-daily", "mech-cooling-hours"];

test("AHU model: daily runtime on Analytics; scatter and VAV views stay hidden", () => {
  const ids = analyticsPanels("ahu");
  assert.ok(ids.has("ahu-runtime-daily"));
  assert.ok(!ids.has("fdd-site-metrics"), "site metrics time-series chart removed");
  for (const id of ["ahu_dats", "economizer-delta", "vav_health", "zone_comfort_rank"]) assert.ok(!ids.has(id), `${id} needs zones or more roles`);
});

test("full plant: cooling hours and zones on Analytics", () => {
  const ids = analyticsPanels("full");
  for (const id of ANALYTICS_CORE) assert.ok(ids.has(id), id);
  assert.ok(ids.has("mech-cooling-hours"));
});

test("shell: Config tab for settings; FDD is default landing", () => {
  const app = readFileSync(new URL("../static/app.js", dir), "utf8");
  const core = readFileSync(new URL("../static/app-core.js", dir), "utf8");
  assert.match(core, /activeTab = "fdd"/);
  assert.match(app, /ofddTabs\.config = async/);
  assert.match(app, /renderFddFleetPanels/);
});

test("FDD plot shading: fault spans and equipment-off spans become mark areas on every signal grid", () => {
  const ctx = load();
  const spans = ctx.fddPlotSpans([[0, 0], [1, 1], [2, 1], [3, 0], [4, 1]], (v) => v === 1);
  assert.deepEqual(Array.from(spans, (s) => Array.from(s)), [[1, 3], [4, 5]]);
  const option = { series: [{ type: "line", xAxisIndex: 0 }, { type: "line", xAxisIndex: 0 }, { type: "line", xAxisIndex: 1 }] };
  ctx.fddPlotShade(option, 2, [[1, 3]], [[10, 20]]);
  assert.equal(option.series[0].markArea.data.length, 2, "one off span + one fault span");
  const built = ctx.fddPlotRuleOption({ title: "t", groups: [{ family: "temp", unit: "°C", series: [{ name: "discharge_air_temperature (°C)", data: [[0, 1]] }] }] });
  assert.equal(built.option.legend.show, false, "no legend");
});