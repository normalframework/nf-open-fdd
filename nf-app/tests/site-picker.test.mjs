// Site drop-down (#13): hidden with one site, shown with two, switching changes the scope, remembered per browser.
// Same on both backends: the picker reads the NF model, not the engine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const sharedDir = fileURLToPath(new URL("../../shared/static", import.meta.url));

function load(storageInit = {}) {
  const storage = new Map(Object.entries(storageInit));
  const els = new Map();
  const noop = () => {};
  const mkEl = () => ({ innerHTML: "", textContent: "", hidden: false, disabled: false, value: "", style: {}, classList: { toggle: noop, add: noop, remove: noop }, setAttribute: noop, append: noop, prepend: noop, querySelectorAll: () => [], querySelector: () => null, addEventListener: noop });
  const ctx = {
    console, Date, Math, Number, String, Array, Object, Map, Set, JSON, Intl, URLSearchParams, RegExp, Promise,
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    ofddUnits: require("../static/units.js"),
    api: async () => ({}),
    fetch: async () => ({ ok: false }),
    location: { host: "test-box", pathname: "/api/v1/apps/static/open-fdd/", hash: "" },
    weatherDisabled: () => false,
  };
  vm.createContext(ctx);
  ctx.document = {
    getElementById: (id) => { if (!els.has(id)) els.set(id, mkEl()); return els.get(id); },
    querySelectorAll: () => [], createElement: mkEl, hidden: false, addEventListener: noop,
  };
  ctx.window = { history: { replaceState: noop }, addEventListener: noop };
  Object.assign(ctx, {
    ofddTabs: {}, ofddEquipScoped: new Set(), ofddWire: [], ofddOnTheme: [], setTimeout: noop, setInterval: noop,
    renderRangeControl: noop, resolveChartSelection: async () => ({ resolvedBounds: { fromMs: 0, toMs: 1 } }),
    getChartRangeState: () => ({ preset: "24h" }), resolveSiteTimeZone: () => ({ zone: "UTC" }), onThemeChange: noop, streamUpdates: () => noop,
  });
  ctx.esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  for (const f of ["model.js", "charts.js", "app-core.js"]) {
    vm.runInContext(fs.readFileSync(path.join(sharedDir, f), "utf8"), ctx, { filename: f });
  }
  return { ctx, storage, els };
}

const site = (id, name) => ({ name, attrs: { id, dis: name, markers: "site" } });
const equip = (id, siteRef) => ({ name: id, attrs: { id, siteRef, dis: id, markers: "equip" } });
const modelOf = (...ids) => ({ sites: ids.map((i) => site(i, `Site ${i}`)), equips: ids.map((i) => equip(`ahu-${i}`, i)), points: [] });

test("the picker is hidden with one site and shown with two", () => {
  const { ctx, els } = load();
  vm.runInContext("model = null", ctx);
  ctx.__one = modelOf("site-a");
  ctx.__two = modelOf("site-a", "site-b");
  assert.equal(vm.runInContext("siteSwitcherVisible(__one)", ctx), false);
  assert.equal(vm.runInContext("siteSwitcherVisible(__two)", ctx), true);
  vm.runInContext("model = __one; scope.site = 'site-a'; fillPickers()", ctx);
  assert.equal(els.get("siteScope").hidden, true);
  vm.runInContext("model = __two; fillPickers()", ctx);
  assert.equal(els.get("siteScope").hidden, false);
  assert.match(els.get("sitePick").innerHTML, /site-a/);
  assert.match(els.get("sitePick").innerHTML, /site-b/);
});

test("first load: the saved site when the model has it, else the first site", () => {
  const two = modelOf("site-a", "site-b");
  const { ctx } = load({ "openfdd.site": "site-b" });
  ctx.__m = two;
  assert.equal(vm.runInContext("pickInitialSite(__m)", ctx), "site-b");
  const gone = load({ "openfdd.site": "site-z" });
  gone.ctx.__m = two;
  assert.equal(vm.runInContext("pickInitialSite(__m)", gone.ctx), "site-a");
  const fresh = load();
  fresh.ctx.__m = two;
  assert.equal(vm.runInContext("pickInitialSite(__m)", fresh.ctx), "site-a");
});

test("switching the picker changes the site scope and is remembered", async () => {
  const { ctx, storage, els } = load();
  ctx.__two = modelOf("site-a", "site-b");
  vm.runInContext("model = __two; scope.site = 'site-a'; fillPickers(); wireControls();", ctx);
  els.get("sitePick").value = "site-b";
  els.get("sitePick").onchange();
  assert.equal(vm.runInContext("scope.site", ctx), "site-b");
  assert.equal(vm.runInContext("siteEquipIds().join()", ctx), "ahu-site-b", "the equipment list follows the site");
  assert.equal(storage.get("openfdd.site"), "site-b");
  await new Promise((r) => setImmediate(r));
});
