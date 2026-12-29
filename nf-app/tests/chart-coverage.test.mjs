// Chart coverage audit: 92 rules and 22 analytics SQL templates (scripts/chart_coverage_audit.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const DOC = path.join(ROOT, "docs/chart-coverage.md");
const CATALOG = path.join(ROOT, "nf-app/static/fdd-catalog.json");
const STATIC = path.join(ROOT, "nf-app/static");

test("chart coverage: audit script regenerates docs/chart-coverage.md", () => {
  const r = spawnSync("python3", ["scripts/chart_coverage_audit.py"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.ok(fs.existsSync(DOC), "docs/chart-coverage.md");
  const text = fs.readFileSync(DOC, "utf8");
  const rules = JSON.parse(fs.readFileSync(CATALOG, "utf8")).rules;
  assert.equal(rules.length, 92);
  for (const rule of rules) assert.match(text, new RegExp(`\\| \`${rule.id}\` \\|`));
  const sqlCount = (text.match(/\| `[a-z_]+\.sql` \|/g) || []).length;
  assert.equal(sqlCount, 22);
  assert.ok(text.includes("## SQL runnable on history but not shown in the dashboard"));
});

test("chart coverage: fdd-site-metrics is registered but hidden after dashboard IA", () => {
  const ctx = vm.createContext({
    console, FAULT_LANE: { lineStyle: {}, areaStyle: {} }, fetchSeries: async () => new Map(),
    pickWindow: () => 300, ofddChart: () => ({}), ofddRender: () => {}, document: {}, window: {},
  });
  ctx.globalThis = ctx;
  for (const f of ["model.js", "fdd.js", "rcx.js", "fdd-plots.js", "motor-roles.js", "rcx-overview.js", "rcx-presets.js", "energy.js", "dashboard-ia.js"]) {
    vm.runInContext(fs.readFileSync(path.join(STATIC, f), "utf8"), ctx, { filename: f });
  }
  const view = vm.runInContext("RCX_VIEWS.find(v=>v.id==='fdd-site-metrics')", ctx);
  assert.ok(view);
  assert.equal(view.tabHidden, true);
});