// node --test nf-app/tests/read-only-viewer.test.mjs
// A viewer with no login behind deploy/nf-caddy (a wall TV): the page must draw everything it can and send nothing the front
// door refuses, because a refusal with a login challenge opens a dialog nobody is there to close. Plus: site text is never HTML.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const text = (f) => readFileSync(new URL(`../static/${f}`, import.meta.url), "utf8");
const schema = require("../hooks/schema.js");
const occupancy = require("../static/occupancy.js");
const loadDuckdb = () => ({ ok: true, reason: "" });

function page(files, extra = {}) {
  const els = new Map(), sent = [];
  const el = (id) => { if (!els.has(id)) els.set(id, { id, innerHTML: "", textContent: "", value: "", dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, querySelectorAll: () => [] }); return els.get(id); };
  const flags = new Set();
  const ctx = vm.createContext({ console, URLSearchParams, TextDecoder, atob, btoa, Intl, Date, Math, setTimeout, clearTimeout,
    location: { pathname: "/api/v1/apps/static/open-fdd/", search: "", hash: "" },
    document: { getElementById: el, querySelectorAll: () => [], addEventListener() {}, readyState: "loading",
      documentElement: { classList: { toggle: (c, on) => (on ? flags.add(c) : flags.delete(c)) } } },
    fetch: async (url, init = {}) => { sent.push(`${init.method || "GET"} ${url}`); return { ok: true, status: 200, json: async () => extra.info || {} }; },
    ...extra.globals });
  for (const f of files) vm.runInContext(text(f), ctx, { filename: f });
  return { ctx, el, sent, flags, get: (name) => vm.runInContext(name, ctx) };
}
const SHELL = ["paging.js", "nf.js", "model.js", "units.js", "charts.js"];

test("nf.js: the front door's answer makes the page read-only; NF's own answer does not", async () => {
  const tv = page(["paging.js", "nf.js"], { info: { openfddReadOnly: true } });
  await tv.get("whenAuthReady")();
  assert.equal(tv.get("viewerReadOnly"), true);
  assert.ok(tv.flags.has("read-only-view"));
  const direct = page(["paging.js", "nf.js"], { info: { provider: "IAM_NONE", version: "3.10" } });
  await direct.get("whenAuthReady")();
  assert.equal(direct.get("viewerReadOnly"), false);
  assert.ok(!direct.flags.has("read-only-view"));
});

test("time zone and switches come from the schema hook for a read-only viewer, without asking for the app list", async () => {
  const tv = page(SHELL, { info: { openfddReadOnly: true, sites: [] } });
  await tv.get("whenAuthReady")();
  tv.ctx.ofddPublicSettings = Promise.resolve({ timezone: "America/Denver", weather: "false", assumeSingleFeeder: "no" });
  await tv.get("loadSiteTimeZoneSources")();
  assert.equal(tv.get("resolveSiteTimeZone")(null).zone, "America/Denver");
  assert.equal(tv.get("weatherDisabled")(), true);
  assert.equal(tv.get("siteAssumeSingleFeeder")(), false);
  assert.ok(!tv.sent.some((r) => / \/api\/v1\/apps$/.test(r)), tv.sent.join(", "));
  const owner = page(SHELL, { info: { applications: [{ id: "open-fdd", options: [{ name: "timezone", value: { string: "Asia/Tokyo" } }] }], sites: [] } });
  await owner.get("whenAuthReady")();
  await owner.get("loadSiteTimeZoneSources")();
  assert.equal(owner.get("resolveSiteTimeZone")(null).zone, "Asia/Tokyo", "a signed-in page reads the app list as before");
});

test("version.js hands the schema hook's settings to the page, and null when there are none", async () => {
  for (const [events, want] of [[[{ message: JSON.stringify({ ok: true, engine: "duckdb", settings: { timescale: false, timezone: "UTC" } }) }], { timescale: false, timezone: "UTC" }], [[], null]]) {
    const ctx = vm.createContext({ console, setTimeout, Date, JSON, location: { pathname: "/api/v1/apps/static/open-fdd/" },
      fetch: async () => ({ ok: false }),
      document: { readyState: "complete", querySelector: () => null, getElementById: (id) => (id === "engineBuild" ? { dataset: {} } : null), addEventListener() {} },
      api: async (path) => (/\/runs/.test(path) ? { runs: [{ pid: "1", state: "STATE_SUCCESS", results: { "": { events } } }] } : { pid: "1" }) });
    vm.runInContext(text("version.js"), ctx);
    assert.deepEqual(JSON.parse(JSON.stringify(await ctx.ofddPublicSettings)), want);
  }
});

test("a tab opened before the model is loaded draws nothing and does not fail", () => {
  const p = page([...SHELL, "app-core.js"]);
  assert.equal(p.get("model"), null);
  for (const tab of ["fdd", "analytics", "charts", "config", "model"]) assert.doesNotThrow(() => p.get("renderTab")(tab));
});

test("Run, Tune and Config stay behind login; read-only viewers may call the read-only history hook", () => {
  const html = text("index.html"), app = text("app.js");
  for (const id of ["fddRunNow", "fddTuneOpen"]) assert.match(html, new RegExp(`class="btn needs-login" id="${id}"`));
  assert.match(html, /data-tab="config"[^>]*needs-login/);
  assert.match(text("base.css"), /\.read-only-view \.needs-login \{ display: none; \}/);
  assert.match(app, /async function runFddNow\(\) \{\n {2}if \(viewerReadOnly\) return;/);
  assert.match(app, /if \(!viewerReadOnly\) ofddTuning\.renderInline\(/);
  assert.ok(!app.includes("stored history needs a login"), "Timescale history is available on the read-only dashboard");
});

const CALENDAR = { ...occupancy.defaultCalendar("America/Chicago") };
test("schema hook settings: checked display options only; a connection or a misplaced secret never leaves", async () => {
  const logs = [], secret = "s3cret-pw";
  const answer = await schema.handle({ sdk: { logEvent: (m) => logs.push(m) }, loadDuckdb, config: { engine: "duckdb", timezone: "America/Chicago", weather: "false",
    assumeSingleFeeder: secret, schedule: JSON.stringify(CALENDAR), latitude: "41.0", bacnet: secret } });
  assert.deepEqual(Object.keys(answer.settings).sort(), ["calendars", "engine", "schedule", "timescale", "timezone", "weather"]);
  assert.equal(answer.settings.timescale, false);
  assert.equal(answer.settings.timezone, "America/Chicago");
  assert.equal(JSON.parse(answer.settings.schedule).timezone, "America/Chicago");
  for (const bad of [{ timezone: secret }, { schedule: secret }, { schedule: JSON.stringify({ note: secret }) }, { weather: secret }, { timescale: `postgres://u:${secret}@db.internal/x`, engine: "duckdb" }]) {
    const out = await schema.handle({ sdk: { logEvent: (m) => logs.push(m) }, loadDuckdb, config: { engine: "duckdb", ...bad },
      client: { async query() { return { rows: [] }; } } });
    assert.ok(!JSON.stringify(out).includes(secret), Object.keys(bad)[0]);
  }
  assert.ok(!logs.join("\n").includes(secret));
});

test("point text is shown, never run: deviceRef, objectId and names in the Points table", () => {
  const p = page([...SHELL, "app-core.js"]);
  const evil = '<iframe srcdoc="<script src=https://x.invalid></script>">';
  p.ctx.evil = evil;
  p.ctx.rows = [{ uuid: 'u"><b>', name: evil, pointType: "POINT", attrs: { siteRef: "s", kind: "Number", dis: evil, unit: evil, class: evil,
    markers: `point,sensor,${evil}`, equipRef: "E", object_id: evil, deviceRef: evil, bacnet_object: evil } }];
  p.get(`model = { sites: [{ name: "S", attrs: { id: "s" } }], equips: [{ name: "E", attrs: { id: "E", siteRef: "s", markers: "equip,vav" } }], devices: [], points: rows.map(toPoint) }; scope.site = "s"; overviewSelection.site = "s"; overviewSelection.equipId = "E"; renderPoints()`);
  const html = p.el("pointRows").innerHTML;
  assert.ok(html.includes("&lt;iframe"), "the text is there");
  assert.ok(!/<iframe|<script|<b>/.test(html), html);
});

test("chart tooltips that build HTML escape names and units", () => {
  for (const f of ["energy.js", "charts.js", "app.js", "rcx-presets.js", "fdd-plots.js"]) {
    for (const [line] of text(f).matchAll(/formatter: \(\w*\) =>[^\n]*/g)) {
      if (/label: \{ formatter|endLabel|markLine|axisLabel/.test(line)) continue;
      assert.ok(!/\$\{(p\.(name|seriesName)|row\.name|sites\[[^\]]+\]\]?\.name|dispUnit\(p\)|tU)\}/.test(line), `${f}: ${line.slice(0, 160)}`);
    }
  }
});
