// node --test nf-app/tests/history-engine-gate.test.mjs — nf#28: on the DuckDB backend the UI never starts the
// Timescale-only history hook (charts redrawn after a Fault detection run, export, the "All" range), while the
// Timescale backend still does. The resolved engine comes from the schema probe (static/version.js ofddEngineReady).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const dir = new URL("../static/", import.meta.url);
const el = () => ({ textContent: "", hidden: true, attrs: {}, dataset: {}, setAttribute() {}, classList: { toggle() {}, add() {} } });

/** app.js (with the scripts it needs) in a vm; `engine` = what ofddEngineReady resolves to (undefined = no probe). */
function appCtx(engine) {
  const calls = [];
  const answer = { ok: true, bucket: "1 day", rows: [{ point_uuid: "p1", bucket: "2026-09-02T00:00:00.000Z", avg: 20.5 }] };
  const oldest = { ok: true, complete: true, oldest: { p1: "2026-01-01T00:00:00.000Z" } };
  const ctx = vm.createContext({ console, URLSearchParams, TextDecoder, atob, btoa, setTimeout: (f) => setImmediate(f),
    document: { getElementById: el }, location: { pathname: "/apps/static/open-fdd/" }, esc: (x) => String(x ?? "") });
  if (engine !== undefined) ctx.ofddEngineReady = Promise.resolve(engine);
  for (const f of ["paging.js", "nf.js", "model.js", "fdd.js", "rcx.js", "charts.js", "app-core.js", "app.js"]) vm.runInContext(readFileSync(new URL(f, dir), "utf8"), ctx, { filename: f });
  let last = answer;
  ctx.__api = async (path, body) => {
    calls.push({ path, body });
    if (body) { last = body.oldest ? oldest : answer; return { pid: "7" }; }
    return { runs: [{ pid: "7", state: "STATE_SUCCESS", results: { "": { events: [{ message: JSON.stringify(last) }] } } }] };
  };
  vm.runInContext("api = (p, b) => __api(p, b)", ctx);
  const q = { uuids: ["p1"], fromMs: Date.parse("2026-09-01T00:00:00Z"), toMs: Date.parse("2026-11-01T00:00:00Z"), bucket: "1 day" };
  return {
    calls,
    history: () => vm.runInContext("queryTimescaleHistory", ctx)(q),
    oldest: () => vm.runInContext("queryTimescaleOldest", ctx)(["p1"]),
    historyHookCalls: () => calls.filter((c) => /\/hooks\/history/.test(c.path)).length,
  };
}

test("DuckDB backend: the history hook is never started (history and oldest are skipped with the reason)", async () => {
  const a = appCtx("duckdb");
  const h = await a.history();
  assert.equal(h.ok, true);
  assert.equal(h.skipped, true);
  assert.match(h.reason, /DuckDB backend/);
  const o = await a.oldest();
  assert.equal(o.skipped, true);
  assert.match(o.reason, /DuckDB backend/);
  assert.equal(a.historyHookCalls(), 0, "no StartHook and no run poll for hooks/history");
  assert.equal(a.calls.length, 0);
});

test("Timescale backend: the history hook still runs and its rows come back", async () => {
  const a = appCtx("timescale");
  const h = await a.history();
  assert.equal(h.ok, true);
  assert.notEqual(h.skipped, true);
  assert.equal(h.rows.length, 1);
  const o = await a.oldest();
  assert.equal(o.ok, true);
  assert.equal(o.oldest.p1, "2026-01-01T00:00:00.000Z");
  assert.match(a.calls[0].path, /\/hooks\/history$/);
  assert.ok(a.historyHookCalls() >= 2);
});

test("engine unknown (no schema probe answer): the old behavior, the hook is asked", async () => {
  for (const engine of [undefined, ""]) {
    const a = appCtx(engine);
    const h = await a.history();
    assert.equal(h.rows.length, 1, String(engine));
    assert.ok(a.historyHookCalls() >= 1, String(engine));
  }
});

/** version.js in a vm with a schema hook that answers `payload` (or fails). */
function versionCtx(payload, { fail = false } = {}) {
  const badge = el();
  const ctx = vm.createContext({ console, setTimeout: (f) => setImmediate(f), location: { pathname: "/api/v1/apps/static/open-fdd/" },
    document: { readyState: "complete", querySelector: () => null, getElementById: (id) => (id === "engineBuild" ? badge : id === "err" ? el() : null), addEventListener() {} } });
  ctx.api = async (path, body) => {
    if (fail) throw new Error("HTTP 500");
    if (/\/hooks\/schema$/.test(path)) return { pid: "3" };
    return { runs: [{ pid: "3", state: "STATE_SUCCESS", results: { "": { events: [{ message: JSON.stringify(payload) }] } } }] };
  };
  vm.runInContext(readFileSync(new URL("version.js", dir), "utf8"), ctx, { filename: "version.js" });
  return { ctx, badge };
}

test("version.js: ofddEngineReady resolves to the engine the schema probe resolved", async () => {
  const d = versionCtx({ ok: true, skipped: true, engine: "duckdb", engine_label: "DuckDB backend" });
  assert.equal(await d.ctx.ofddEngineReady, "duckdb");
  const t = versionCtx({ ok: true, engine: "timescale", engine_label: "Timescale backend" });
  assert.equal(await t.ctx.ofddEngineReady, "timescale");
  assert.equal(t.badge.textContent, "Timescale backend");
});

test("version.js: a failed probe resolves ofddEngineReady to unknown, never hangs", async () => {
  const f = versionCtx(null, { fail: true });
  assert.equal(await f.ctx.ofddEngineReady, "");
});
