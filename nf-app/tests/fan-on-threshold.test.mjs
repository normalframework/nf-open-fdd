// node --test nf-app/tests/fan-on-threshold.test.mjs
// bbartling/open-fdd#1979: the charts' supply-fan-on test uses the rules' FAN_ON_MIN (the pinned pack's runtime
// default, shipped to the browser as runtime-defaults.js), not a number of its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const dir = new URL("../static/", import.meta.url);
const pack = JSON.parse(readFileSync(new URL("../rules/pack-postgres.json", import.meta.url), "utf8"));

function load(defaults) {
  const ctx = vm.createContext({
    localStorage: { getItem: () => "si" }, console, URLSearchParams, TextDecoder, atob, btoa,
    echarts: { registerTheme() {} }, FAULT_LANE: { lineStyle: { color: "red" }, areaStyle: { color: "red" } },
    pickWindow: () => 3600, fetchSeries: async () => new Map(), ofddChart: (el) => ({ el }), ofddRender() {},
  });
  if (defaults) ctx.ofddRuntimeDefaults = defaults;
  for (const f of ["units.js", "paging.js", "nf.js", "model.js", "fdd.js", "zone-band.js", "rcx.js", "rcx-presets.js"]) {
    vm.runInContext(readFileSync(new URL(f, dir), "utf8"), ctx, { filename: f });
  }
  return ctx;
}

test("a fan at 0.3 is on with FAN_ON_MIN 0.05 and off with 0.5 (preset math)", () => {
  const on = load({ FAN_ON_MIN: 0.05 }).rcxPresetMath.fanOn;
  assert.equal(on(0.3), true);
  assert.equal(on(0.05), false);                      // strictly above, as the rules
  assert.equal(on(30), true);                         // 0-100 scale
  assert.equal(on(null), false);
  assert.equal(load({ FAN_ON_MIN: 0.5 }).rcxPresetMath.fanOn(0.3), false);
});

test("rcxAhuOnBuckets follows the same threshold", () => {
  const buckets = (min) => vm.runInContext("rcxAhuOnBuckets([[0, 0.3]], 300000).get(0)", load({ FAN_ON_MIN: min }));
  assert.equal(buckets(0.05), true);
  assert.equal(buckets(0.5), false);
});

test("runtime-defaults.js is the pack's runtime_defaults", () => {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync(new URL("runtime-defaults.js", dir), "utf8"), ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.ofddRuntimeDefaults)), pack.rule_tuning_templates.runtime_defaults);
});

test("no hard-coded fan-on number is left in the fan-on paths", () => {
  for (const f of ["rcx.js", "rcx-presets.js", "rcx-overview.js"]) {
    const src = readFileSync(new URL(f, dir), "utf8");
    assert.ok(!/frac\([^)]*\)\)?\s*(\?\?\s*0\))?\s*>\s*0\.(5|05|01)\b/.test(src), `${f} compares a fan fraction to a literal`);
  }
});

test("the shipped FAN_ON_MIN equals the pinned pack's, and the fallback (no runtime-defaults) is 0.05 (#1979)", () => {
  const ctx = vm.createContext({});
  vm.runInContext(readFileSync(new URL("runtime-defaults.js", dir), "utf8"), ctx);
  assert.equal(ctx.ofddRuntimeDefaults.FAN_ON_MIN, pack.rule_tuning_templates.runtime_defaults.FAN_ON_MIN);
  assert.equal(vm.runInContext("rcxFanOnMin()", load(null)), 0.05);
  assert.equal(vm.runInContext("rcxFanOnMin()", load({ FAN_ON_MIN: pack.rule_tuning_templates.runtime_defaults.FAN_ON_MIN })), 0.05);
});
