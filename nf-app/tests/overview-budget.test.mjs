// Analytics tab fetches only dashboard-ia visible panels. Hidden views stay registered but off the plan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { dashboardModel } from "./fixtures/dashboard_model.mjs";

const dir = new URL("../static/", import.meta.url);
const catalog = JSON.parse(readFileSync(new URL("fdd-catalog.json", dir), "utf8"));

const SCRIPTS = ["units.js", "paging.js", "nf.js", "model.js", "fdd.js", "schedule.js", "charts.js", "rcx.js", "plot-spec-data.js", "rcx-overview.js", "rcx-presets.js", "energy.js", "dashboard-ia.js"];

function load() {
  const ctx = vm.createContext({ console, URLSearchParams, TextDecoder, atob, btoa, Date, Math, Map, Set, Promise, DOMException, localStorage: { getItem: () => null, setItem() {} }, AbortController });
  ctx.FAULT_LANE = { lineStyle: { color: "red" }, areaStyle: { color: "red" } };
  ctx.pickWindow = () => 3600;
  ctx.ofddChart = () => ({}); ctx.ofddRender = () => {};
  for (const f of SCRIPTS) vm.runInContext(readFileSync(new URL(f, dir), "utf8"), ctx, { filename: f });
  ctx.get = (n) => vm.runInContext(n, ctx);
  return ctx;
}

function modelOf(ctx) {
  const { records, points } = dashboardModel({ plant: "full" });
  return {
    sites: records.filter((r) => r.pointType === "SITE"),
    equips: records.filter((r) => r.pointType === "EQUIPMENT"),
    devices: [],
    points: points.map(ctx.toPoint),
  };
}

test("Analytics plan is the IA whitelist only; economizer and VAV scatter views stay hidden", () => {
  const ctx = load();
  const model = modelOf(ctx);
  const ids = new Set(ctx.rcxPlan(model.equips, model, catalog, { tab: "analytics", single: false }).ready.map((x) => x.view.id));
  for (const id of ["economizer-delta", "ahu_dats", "vav_damper_box", "vav_health", "fdd-site-metrics"]) assert.ok(!ids.has(id), id);
  assert.ok(ids.has("zone_temps") && ids.has("zone_comfort_rank") && ids.has("ahu-runtime-daily"));
});

test("hidden views still register for parity and agents", () => {
  const ctx = load();
  const all = ctx.get("RCX_VIEWS").filter((v) => !v.tabHidden).map((v) => v.id);
  const hidden = ctx.get("RCX_VIEWS").filter((v) => v.tabHidden).map((v) => v.id);
  assert.ok(hidden.includes("economizer-delta"));
  assert.ok(all.includes("mech-cooling-hours"));
});