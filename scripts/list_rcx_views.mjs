#!/usr/bin/env node
/** Emit RCX_VIEWS ids and role names (stdout JSON). Used by chart_coverage_audit.py */
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC = path.join(ROOT, "nf-app/static");
const ctx = vm.createContext({
  console,
  FAULT_LANE: { lineStyle: {}, areaStyle: {} },
  fetchSeries: async () => new Map(),
  pickWindow: () => 300,
  ofddChart: () => ({}),
  ofddRender: () => {},
  document: {},
  window: {},
});
ctx.globalThis = ctx;
for (const f of ["model.js", "fdd.js", "rcx.js", "fdd-plots.js", "motor-roles.js", "rcx-overview.js", "rcx-presets.js", "energy.js", "dashboard-ia.js"]) {
  vm.runInContext(fs.readFileSync(path.join(STATIC, f), "utf8"), ctx, { filename: f });
}
const tabName = (t) => ({ rcx: "Analytics", fdd: "Fault Detection", analytics: "Analytics" }[t] || "Hidden");
const views = vm.runInContext("RCX_VIEWS", ctx).map((v) => ({
  id: v.id,
  tab: tabName(v.tab || "rcx"),
  roles: [...(v.roles.required || []), ...(v.roles.optional || []), ...(v.roles.anyOf || [])],
}));
console.log(JSON.stringify({ ids: views.map((v) => v.id), views }));