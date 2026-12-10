// node --test nf-app/tests/duckdb-parquet.test.mjs
// Server-side Node DuckDB writes Parquet and reads it back on a new connection. No Python process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createEngine, releaseDuckDb } = require("../hooks/lib/engines.js");
const pack = JSON.parse(readFileSync(new URL("../rules/pack-postgres.json", import.meta.url), "utf8"));

let unavailable = "";
try { await import("@duckdb/node-api"); } catch (e) { unavailable = e.message; }
const opts = { skip: unavailable ? `@duckdb/node-api not loadable: ${unavailable}` : false };

const FROM = Date.parse("2026-06-01T00:00:00Z");
const TO = FROM + 3600e3;

function input(rows) {
  return {
    historyColumns: [{ name: "fan_status", type: "double" }],
    history: rows,
    weather: [],
    sensorHistory: [],
    sweepSeries: [],
    pointIds: { fan_status: "11111111-1111-1111-1111-111111111111" },
    siteId: "site-1",
    equipId: "AHU-1",
    window: { from: FROM, to: TO },
  };
}

test("parquet history survives a new connection and does not duplicate a row", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  try {
    const first = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    const row = { equipment_id: "AHU-1", ts: FROM, fan_status: 1 };
    const n1 = await first.load(input([row]));
    assert.equal(n1, 1);
    const wide = await first.windowHistory("AHU-1");
    assert.equal(wide.length, 1);
    assert.equal(wide[0].ts, FROM);
    assert.equal(wide[0].fan_status, 1);
    // the window is read from Parquet once per load; rule queries read the TEMP table, never the files (nf-open-fdd#6)
    const plan = await first.explain("SELECT count(*) FROM history");
    assert.doesNotMatch(plan, /PARQUET|read_parquet/i);
    const cov = first.coverage(["11111111-1111-1111-1111-111111111111"]);
    assert.equal(cov["11111111-1111-1111-1111-111111111111"].min_ms, FROM);
    await first.close();
    await releaseDuckDb();

    const second = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    const n2 = await second.load(input([]));
    assert.equal(n2, 1, "the window is read from Parquet, not from this run's empty input");
    const n3 = await second.load(input([row]));
    assert.equal(n3, 1, "the same timestamp is one row after a second write");
    const settings = await second.settings();
    assert.equal(settings.autoinstall, false);
    assert.equal(settings.autoload, false);
    assert.equal(settings.time_zone, "UTC");
    assert.match(String(settings.temp_directory), /tmp/);
    await second.close();
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a numeric text role is stored as text so the rule can read it", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  try {
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    const n = await eng.load({
      historyColumns: [{ name: "occ_mode", type: "text" }, { name: "zone_t", type: "double" }],
      history: [{ equipment_id: "VAV-9", ts: FROM, occ_mode: 0, zone_t: 25 }],
      weather: [],
      sensorHistory: [],
      sweepSeries: [],
      pointIds: { zone_t: "22222222-2222-2222-2222-222222222222" },
      siteId: "site-1",
      equipId: "VAV-9",
      window: { from: FROM, to: TO },
    });
    assert.equal(n, 1);
    const wide = await eng.windowHistory("VAV-9");
    assert.equal(wide.length, 1);
    assert.equal(String(wide[0].occ_mode), "0");
    assert.equal(wide[0].zone_t, 25);
    await eng.close();
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retention deletes a date partition older than the window", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  const old = join(dir, "samples", "point_id=old-point", "date=2000-01-01");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "part-old.parquet"), "");
  try {
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 1 } });
    await eng.load(input([]));
    await eng.close();
    assert.equal(existsSync(old), false);
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one NF point bound to two roles keeps both roles at every timestamp (no arbitrary pick between the role rows)", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  try {
    const uuid = "22222222-2222-2222-2222-222222222222";
    const rows = [];
    for (let i = 0; i < 300; i++) rows.push({ equipment_id: "AHU-1", ts: FROM + i * 10e3, fan_status: 1, operating_status: 1 });
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    await eng.load({
      historyColumns: [{ name: "fan_status", type: "double" }, { name: "operating_status", type: "double" }],
      history: rows, weather: [], sensorHistory: [], sweepSeries: [],
      pointIds: { fan_status: uuid, operating_status: uuid },
      siteId: "site-1", equipId: "AHU-1", window: { from: FROM, to: TO },
    });
    const wide = await eng.windowHistory("AHU-1");
    assert.equal(wide.length, 300);
    assert.equal(wide.filter((r) => r.fan_status === 1).length, 300, "fan_status present at every timestamp");
    assert.equal(wide.filter((r) => r.operating_status === 1).length, 300, "operating_status present at every timestamp");
    await eng.close();
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sample whose only row has a NULL batch_id keeps its columns (arg_max order key is NULL-safe)", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  try {
    const uuid = "33333333-3333-3333-3333-333333333333";
    const date = new Date(FROM).toISOString().slice(0, 10);
    const pdir = join(dir, "samples", `point_id=${uuid}`, `date=${date}`);
    mkdirSync(pdir, { recursive: true });
    const { DuckDBInstance } = await import("@duckdb/node-api");
    const inst = await DuckDBInstance.create(":memory:");
    const c = await inst.connect();
    await c.run(`COPY (SELECT CAST(${FROM} AS BIGINT) AS ts_ms, CAST(1 AS DOUBLE) AS value, CAST(NULL AS VARCHAR) AS value_text,
      'site-1' AS site_id, 'AHU-1' AS equipment_id, 'fan_status' AS role, 'history' AS kind, '' AS unit, CAST(NULL AS VARCHAR) AS batch_id)
      TO '${join(pdir, "part-legacy.parquet").split(String.fromCharCode(92)).join("/")}' (FORMAT parquet)`);
    c.closeSync?.();
    inst.closeSync?.();
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    await eng.load(input([]));
    const wide = await eng.windowHistory("AHU-1");
    assert.equal(wide.length, 1);
    assert.equal(wide[0].fan_status, 1, "the row keeps its value, not NULL");
    await eng.close();
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two sites sharing one equipment id keep separate windows (#12)", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  try {
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    const load = (siteId, uuid, ts, fan) => eng.load({
      historyColumns: [{ name: "fan_status", type: "double" }],
      history: ts.map((t) => ({ equipment_id: "AHU-1", ts: t, fan_status: fan })),
      weather: [],
      sensorHistory: [],
      sweepSeries: [],
      pointIds: { fan_status: uuid },
      siteId,
      equipId: "AHU-1",
      window: { from: FROM, to: TO },
    });
    const minutes = (n) => Array.from({ length: n }, (_, i) => FROM + i * 60e3);
    await load("site-a", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", minutes(3), 1);
    const nB = await load("site-b", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", minutes(5), 0);
    assert.equal(nB, 5, "site B's window holds only site B's rows");
    const wideB = await eng.windowHistory("AHU-1");
    assert.equal(wideB.length, 5);
    assert.ok(wideB.every((r) => r.fan_status === 0));
    const nA = await load("site-a", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", [], 1);
    assert.equal(nA, 3, "site A's window holds only site A's rows");
    const wideA = await eng.windowHistory("AHU-1");
    assert.equal(wideA.length, 3);
    assert.ok(wideA.every((r) => r.fan_status === 1));
    await eng.close();
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two sites on one box keep their own weather; site-less weather is only a fallback (#2)", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  try {
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    const load = (siteId, uuid, temp) => eng.load({
      historyColumns: [{ name: "fan_status", type: "double" }],
      history: [{ equipment_id: "AHU-1", ts: FROM, fan_status: 1 }],
      weather: temp == null ? [] : [{ ts: FROM, weather_service_air_temperature: temp }],
      sensorHistory: [],
      sweepSeries: [],
      pointIds: { fan_status: uuid },
      siteId,
      equipId: "AHU-1",
      window: { from: FROM, to: TO },
    });
    const temps = async () => (await eng.windowWeather()).map((r) => Number(r.weather_service_air_temperature));
    await load("site-a", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", 10);
    await load("site-b", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", 30);
    await load("site-a", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", null);
    assert.deepEqual(await temps(), [10], "site A sees only its own weather");
    await load("site-b", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", null);
    assert.deepEqual(await temps(), [30], "site B sees only its own weather");
    await load("site-c", "cccccccc-cccc-cccc-cccc-cccccccccccc", null);
    assert.deepEqual(await temps(), [], "a site with no weather sees none of another site's");
    await load("", "dddddddd-dddd-dddd-dddd-dddddddddddd", 50);
    await load("site-c", "cccccccc-cccc-cccc-cccc-cccccccccccc", null);
    assert.deepEqual(await temps(), [50], "site-less weather is the fallback for a site with none");
    await load("site-a", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", null);
    assert.deepEqual(await temps(), [10], "a site's own weather wins over the fallback");
    await eng.close();
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two sites sharing equipment id AHU-1 with different values: each site's rule result uses only its own rows (bbartling/open-fdd#1978)", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  try {
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    const minutes = (n) => Array.from({ length: n }, (_, i) => FROM + i * 60e3);
    const load = (siteId, uuid, n, fan) => eng.load({
      historyColumns: [{ name: "supply_fan_command", type: "double" }],
      history: minutes(n).map((t) => ({ equipment_id: "AHU-1", ts: t, supply_fan_command: fan })),
      weather: [], sensorHistory: [], sweepSeries: [],
      pointIds: { supply_fan_command: uuid },
      siteId, equipId: "AHU-1", window: { from: FROM, to: TO },
    });
    const hours = async () => {
      const rows = await eng.query("FAN-RUNTIME-HOURS");
      assert.equal(rows.length, 1, "one row per (site, equipment): the other site's AHU-1 is not merged in");
      return rows[0].fan_runtime_hours;
    };
    // site A: fan command 1, 10 samples. site B: fan command 0, 20 samples (a max() across sites would give 1 on every row).
    await load("site-a", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", 10, 1);
    await load("site-b", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", 20, 0);
    const hB = await hours();
    await load("site-a", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", 0, 1);
    const hA = await hours();
    assert.equal(hB, 0, "site B (fan off) is not raised by site A's rows");
    assert.ok(hA > 0, "site A (fan on) keeps its own runtime");
    assert.equal((await eng.windowHistory("AHU-1")).length, 10, "site A's history is only its 10 rows");
    await eng.close();
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retention cutoff follows the given now, not the wall clock (#1977)", () => {
  const { retentionCutoffDay } = require("../hooks/lib/duckdb-parquet.js");
  assert.equal(retentionCutoffDay(90, Date.parse("2026-11-15T12:00:00Z")), "2026-08-17");
  assert.equal(retentionCutoffDay(1, Date.parse("2026-11-15T00:00:00Z")), "2026-11-14");
  assert.equal(retentionCutoffDay(1), retentionCutoffDay(1, Date.now()));
});

test("retention with a pinned now keeps fixture data dated long before the real clock (#1977)", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  const fixture = join(dir, "samples", "point_id=p", "date=2026-11-10");
  const ancient = join(dir, "samples", "point_id=p", "date=2026-01-01");
  for (const d of [fixture, ancient]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "part.parquet"), ""); }
  try {
    const { enforceRetention } = require("../hooks/lib/duckdb-parquet.js");
    const removed = enforceRetention(dir, 90, Date.parse("2026-11-15T00:00:00Z"));
    assert.equal(removed, 1);
    assert.equal(existsSync(fixture), true);
    assert.equal(existsSync(ancient), false);
    // the wall clock (>= 2026-12 when written) would also prune the fixture once 90 days pass: the pinned now is what protects it
    assert.equal(enforceRetention(dir, 90, Date.parse("2027-06-01T00:00:00Z")), 1);
    assert.equal(existsSync(fixture), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an engine given nowMs prunes against it, not the wall clock (#1977)", opts, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-parquet-"));
  const day = join(dir, "samples", "point_id=p", "date=2026-05-20");
  mkdirSync(day, { recursive: true });
  try {
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 30, nowMs: FROM } });
    await eng.load(input([]));
    await eng.close();
    assert.equal(existsSync(day), true);
  } finally {
    await releaseDuckDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
