// node --test nf-app/tests/fdd-phase-timing.test.mjs
// Phase timing of the fdd hook: start/end lines, the summary line, a failing phase, the Parquet store check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const hook = require("../hooks/fdd.js");
const { createPhaseTimer } = require("../hooks/lib/phase-timer.js");
const { createEngine, releaseDuckDb, storeLeftovers } = require("../hooks/lib/engines.js");

// ---- the timer alone, on a fake clock
test("timer: start before end, summary in run order with the slowest phase, a throw is logged and rethrown", async () => {
  let t = 0;
  const lines = [];
  const timer = createPhaseTimer((l) => lines.push(l), { now: () => t });
  timer.run("a", () => { t += 5; });
  await timer.run("b", async () => { t += 300; });
  assert.throws(() => timer.run("c", () => { t += 7; throw new Error("boom"); }), /boom/);
  await assert.rejects(timer.run("d", async () => { t += 9; throw new Error("late boom"); }), /late boom/);
  timer.finish();
  assert.deepEqual(lines, [
    "phase start: a", "phase end: a 5 ms",
    "phase start: b", "phase end: b 300 ms",
    "phase start: c", "phase failed: c after 7 ms: boom",
    "phase start: d", "phase failed: d after 9 ms: late boom",
    "phase timings: a=5ms, b=300ms, c=7ms, d=9ms; slowest: b=300ms",
  ]);
});

test("timer: a repeated phase logs its first runs, then only a slow line, and sums in the summary", () => {
  let t = 0;
  const lines = [];
  const timer = createPhaseTimer((l) => lines.push(l), { now: () => t, detailLimit: 1, slowMs: 100 });
  for (const ms of [10, 10, 150]) timer.run("rule.sql", () => { t += ms; }, { detail: `r${ms}` });
  timer.finish();
  assert.deepEqual(lines, ["phase start: rule.sql [r10]", "phase end: rule.sql [r10] 10 ms",
    "phase slow: rule.sql [r150] 150 ms", "phase timings: rule.sql=170ms(x3); slowest: rule.sql=170ms"]);
});

test("timer: a phase still open at finish() is reported as failed, never silently dropped", () => {
  const lines = [];
  const timer = createPhaseTimer((l) => lines.push(l), { now: () => 0 });
  timer.begin("parquet.lock_wait");
  timer.finish();
  assert.deepEqual(lines.slice(0, 2), ["phase start: parquet.lock_wait", "phase failed: parquet.lock_wait after 0 ms: run ended inside this phase"]);
});

// ---- the hook run (same fixture shape as fdd-loud-failure.test.mjs)
const STEP = 300;
const NOW = Date.parse("2026-11-09T15:02:00Z");
const MODEL = [
  { uuid: "s", name: "site-a", pointType: "SITE", attrs: { id: "site-a", markers: "site" } },
  { uuid: "e", name: "AHU-1", pointType: "EQUIPMENT", attrs: { id: "AHU-1", siteRef: "site-a", markers: "equip,ahu" } },
];
const pt = (uuid, name, markers, extra = {}) => ({
  uuid, name, layer: "default", pointType: "POINT",
  attrs: { siteRef: "site-a", markers: ["point", "his", ...markers].join(","), dis: name, equipRef: "AHU-1", ...extra },
});
const POINTS = [
  pt("u-FANC", "FAN-C", ["discharge", "fan", "run", "cmd"], { class: "discharge-run-cmd", unit: "%" }),
  pt("u-FANS", "FAN-S", ["discharge", "fan", "run", "sensor"], { class: "discharge-run-status" }),
  pt("u-OAT", "OAT", ["outside", "air", "temp", "sensor"], { class: "outside-air-temp-sensor", unit: "°F" }),
];
const PACK = {
  poll_seconds: STEP,
  contract: { history: [{ name: "equipment_id", type: "text" }, { name: "timestamp_utc", type: "timestamp" },
    { name: "supply_fan_command", type: "double" }, { name: "supply_fan_operating_status", type: "double" }, { name: "outdoor_air_intake_temperature", type: "double" }] },
  rules: {
    "CMD-1": { sql: "-", output_columns: ["equipment_id", "fault_hours", "covered_hours", "fault_pct"] },
    "FAN-RUNTIME-HOURS": { sql: "-", output_columns: ["equipment_id", "fan_runtime_hours", "total_hours"] },
  },
};
const fakeHttp = () => ({
  async post(p, body) {
    if (p === "/api/v1/point/query") return { data: { points: body.layer === "model" ? MODEL : POINTS } };
    if (p === "/api/v1/point/points" || p === "/api/v1/points/data") return { data: { success: true } };
    throw new Error("unexpected POST " + p);
  },
  async get(p) {
    const uuids = [...p.matchAll(/uuids=([^&]+)/g)].map((m) => decodeURIComponent(m[1]));
    return { data: { data: uuids.map((uuid) => ({ uuid, values: [{ ts: new Date(NOW - 600e3).toISOString(), double: 1 }] })) } };
  },
});
const engine = ({ failLoad = false } = {}) => async () => ({
  kind: "duckdb",
  async load() { if (failLoad) throw new Error("load stalled out"); return 288; },
  async query(id) {
    return id === "CMD-1" ? [{ equipment_id: "AHU-1", fault_hours: 0, covered_hours: 24, fault_pct: 0 }]
      : [{ equipment_id: "AHU-1", fan_runtime_hours: 24, total_hours: 24 }];
  },
  async close() {},
});
const runHook = (createEngineFn) => {
  const logs = [];
  const sdk = { http: fakeHttp(), logEvent: (m) => logs.push(m) };
  return { logs, run: () => hook.runFdd({ sdk, config: {}, pack: PACK, createEngine: createEngineFn, now: NOW, hasDuckdb: () => ({ ok: true, reason: "" }) }) };
};
const at = (logs, re, from = 0) => {
  const i = logs.findIndex((l, n) => n >= from && re.test(l));
  assert.ok(i >= 0, `${re} not found from line ${from} in:\n${logs.join("\n")}`);
  return i;
};

test("hook run: every phase logs start then end, in run order, and one summary line closes the run", async () => {
  const r = runHook(engine());
  const s = await r.run();
  assert.equal(s.errors, 0);
  let i = -1;
  for (const name of ["config.parse", "engine.pick", "pack.load", "model.read", "engine.create", "tuning.load"]) {
    const a = at(r.logs, new RegExp(`^phase start: ${name}$`), i + 1);
    i = at(r.logs, new RegExp(`^phase end: ${name} \\d+ ms$`), a);
  }
  const eq = at(r.logs, /^phase start: equip \[AHU-1\]$/, i);
  const ld = at(r.logs, /^phase start: engine\.load$/, eq);
  assert.ok(at(r.logs, /^phase end: engine\.load \d+ ms$/, ld) > ld);
  at(r.logs, /^phase start: rule\.sql \[AHU-1 CMD-1\]$/, ld);
  const eqEnd = at(r.logs, /^phase end: equip \[AHU-1\] \d+ ms$/, ld);
  const wr = at(r.logs, /^phase start: results\.write/, eqEnd);
  const cl = at(r.logs, /^phase start: engine\.close$/, wr);
  const sum = r.logs.findIndex((l) => l.startsWith("phase timings:"));
  assert.match(r.logs[sum], /^phase timings: config\.parse=\d+ms, engine\.pick=\d+ms, .*engine\.load=\d+ms.*results\.write=\d+ms.*engine\.close=\d+ms; slowest: [\w.]+=\d+ms$/);
  assert.ok(sum > cl, "the summary follows the last phase");
  assert.match(r.logs[r.logs.length - 1], /^open-fdd duckdb: 1 equips/, "the run's own final line stays the last line of the log");
  assert.equal(r.logs.filter((l) => l.startsWith("phase timings:")).length, 1);
});

test("hook run: a failing phase logs its elapsed time and the error, the error still propagates, the summary still logs", async () => {
  const bad = runHook(async () => { throw new Error("cannot create engine"); });
  await assert.rejects(bad.run(), /cannot create engine/);
  at(bad.logs, /^phase failed: engine\.create after \d+ ms: cannot create engine$/);
  assert.match(bad.logs[bad.logs.length - 1], /^phase timings: .*engine\.create=\d+ms/);

  // a phase inside the equipment loop: the run's own per-equipment handling is unchanged (a counted error), the phase is named
  const r = runHook(engine({ failLoad: true }));
  const s = await r.run();
  assert.equal(s.errors, 1);
  at(r.logs, /^phase failed: engine\.load after \d+ ms: load stalled out$/);
  at(r.logs, /^phase failed: equip \[AHU-1\] after \d+ ms: load stalled out$/);
});

// ---- the Parquet store
let unavailable = "";
try { await import("@duckdb/node-api"); } catch (e) { unavailable = e.message; }
const dbOpts = { skip: unavailable ? `@duckdb/node-api not loadable: ${unavailable}` : false };

test("storeLeftovers: names lock / wal / tmp leftovers relative to the store, deletes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-phase-"));
  try {
    assert.deepEqual(storeLeftovers(dir), []);
    mkdirSync(join(dir, "tmp"));
    writeFileSync(join(dir, "tmp", "duckdb_temp_storage-1.tmp"), "x");
    writeFileSync(join(dir, "checkpoint.json.partial"), "{}");
    writeFileSync(join(dir, "checkpoint.json"), "{}");
    const left = storeLeftovers(dir);
    assert.equal(left.length, 2, left.join("\n"));
    assert.ok(left.every((l) => l.startsWith("<parquetDir>/") && !l.includes(dir)), "app-relative, no host path");
    assert.ok(left.some((l) => l.includes("<parquetDir>/checkpoint.json.partial ")));
    assert.ok(left.some((l) => l.includes("<parquetDir>/tmp/duckdb_temp_storage-1.tmp ")));
    assert.equal(storeLeftovers(dir).length, 2, "read-only: a second look finds the same files");
    assert.equal(readFileSync(join(dir, "tmp", "duckdb_temp_storage-1.tmp"), "utf8"), "x");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("duckdb engine: the Parquet sync and its sub-steps are timed, and the store check is logged", dbOpts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-phase-"));
  const pack = JSON.parse(readFileSync(new URL("../rules/pack-postgres.json", import.meta.url), "utf8"));
  try {
    const lines = [];
    const timer = createPhaseTimer((l) => lines.push(l));
    mkdirSync(join(dir, "tmp"));
    writeFileSync(join(dir, "tmp", "left.wal"), "x");
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0, phase: timer } });
    const from = Date.parse("2026-06-01T00:00:00Z");
    await eng.load({ historyColumns: [{ name: "fan_status", type: "double" }], history: [{ equipment_id: "AHU-1", ts: from, fan_status: 1 }],
      weather: [], sensorHistory: [], sweepSeries: [], pointIds: { fan_status: "p1" }, siteId: "s", equipId: "AHU-1", window: { from, to: from + 3600e3 } });
    await eng.close();
    await releaseDuckDb();
    timer.finish();
    assert.ok(lines.some((l) => /^parquet store: files left by an earlier run: <parquetDir>\/tmp\/left\.wal /.test(l) && !l.includes(dir)), lines.join("\n"));
    let i = -1;
    for (const name of ["duckdb.store_check", "duckdb.warm", "duckdb.connect", "parquet.samples", "parquet.lock_wait", "parquet.sync", "parquet.layout", "parquet.prune",
      "parquet.write.batch", "parquet.write.files", "parquet.write.checkpoint", "parquet.view.window", "parquet.list_files", "parquet.view.history", "parquet.count"]) {
      i = at(lines, new RegExp(`^phase start: ${name.replace(/\./g, "\\.")}`), i + 1);
    }
    assert.equal(readFileSync(join(dir, "tmp", "left.wal"), "utf8"), "x", "the leftover is not deleted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
