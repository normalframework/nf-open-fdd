// #1649: the NF hook runs the SQL analytics in-process on Node DuckDB and gets the same answers as the Python
// runner on DuckDB (open_fdd.analytics.sql_*).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { availableParallelism } from "node:os";
import { coreSkip, CORE } from "./core.mjs";

const require = createRequire(import.meta.url);
const SA = require("../hooks/lib/sql-analytics.js");
const root = CORE;
const py = process.env.OPENFDD_PYTHON || "python3";
const H = 3600000;
const T0 = Date.UTC(2026, 2, 2);   // a Monday

// one AHU: fan status on 06-18 h for 9 days, hourly OAT; percent damper; RAT / MAT for the economizer; a web OAT
function core() {
  const points = [
    { point_key: "AHU-1/fan", equipment_id: "AHU-1", role: "supply_fan_operating_status" },
    { point_key: "AHU-1/oat", equipment_id: "AHU-1", role: "outside_air_temp" },
    { point_key: "AHU-1/return_air_temperature", equipment_id: "AHU-1", role: "return_air_temperature" },
    { point_key: "AHU-1/mixed_air_temperature", equipment_id: "AHU-1", role: "mixed_air_temperature" },
    { point_key: "AHU-1/dmp", equipment_id: "AHU-1", role: "oa_damper" },
    { point_key: "CH-1/st", equipment_id: "CH-1", role: "chiller_operating_status" },
    { point_key: "web", equipment_id: null, role: "weather_service_air_temperature" },
  ];
  const samples = [];
  for (let i = 0; i < 12 * 24 * 9; i++) {
    const t = T0 + i * 300000 + (i % 7) * 1000;            // jittered polls
    const h = ((t - T0) / H) % 24;
    const oat = 12 + 10 * Math.sin(((h - 9) / 24) * 2 * Math.PI);
    const on = h >= 6 && h < 18 ? 1 : 0;
    const dmp = oat < 18 ? 80 : 20;
    samples.push(["AHU-1/fan", t, on], ["AHU-1/return_air_temperature", t, 22], ["AHU-1/mixed_air_temperature", t, 22 + (dmp / 100) * (oat - 22) + 0.3],
      ["AHU-1/dmp", t, dmp], ["CH-1/st", t, oat > 18 ? 1 : 0]);
    if (i % 12 === 0) samples.push(["AHU-1/oat", t, oat], ["web", t + 120000, oat + 0.8]);
  }
  return { points, samples };
}

const cases = {
  runtime: { oats: [["AHU-1", "AHU-1/oat"]], weeks: [["AHU-1", T0 + 6 * H], ["AHU-1", T0 + 7 * 24 * H + 5 * H]],
    occupied: [["AHU-1", T0 + 7 * H, T0 + 18 * H], ["AHU-1", T0 + 31 * H, T0 + 42 * H]] },
  mech: { candidates: [["CH-1", 1, 0, "CH-1/st", "on", null]], gates: [], oats: [["CH-1", "AHU-1/oat"]] },
  econ: [["AHU-1", "fan", "AHU-1/fan"], ["AHU-1", "oat", "AHU-1/oat"], ["AHU-1", "return_air_temperature", "AHU-1/return_air_temperature"],
    ["AHU-1", "mixed_air_temperature", "AHU-1/mixed_air_temperature"], ["AHU-1", "damper_position", "AHU-1/dmp"]],
  basweb: [["AHU-1", "AHU-1/oat", "web", 5400000]],
};

function pythonAnswers({ points, samples }) {
  const code = `
import json, sys
sys.path.insert(0, ${JSON.stringify(root)})
import duckdb
from open_fdd.analytics.sql_anomaly import create_core, load_core
from open_fdd.analytics.sql_runtime import run_runtime_sql
from open_fdd.analytics.sql_mech_cooling import Plan, run_mech_bins_sql
from open_fdd.analytics.sql_economizer import run_economizer_sql
from open_fdd.analytics.sql_bas_web import run_bas_web_sql
d = json.load(sys.stdin)
conn = duckdb.connect()
create_core(conn, "duckdb")
load_core(conn, "duckdb", [dict(p, site_id="local") for p in d["points"]], [("local", k, t, v) for k, t, v in d["samples"]])
c = d["cases"]
out = {
  "runtime": run_runtime_sql(conn, "duckdb", oats=c["runtime"]["oats"], weeks=c["runtime"]["weeks"], occupied=c["runtime"]["occupied"]),
  "mech": run_mech_bins_sql(conn, "duckdb", Plan(c["mech"]["candidates"], c["mech"]["gates"], c["mech"]["oats"],
          {("CH-1", 1, 0): ("chiller_operating_status", "chiller_operating_status", "direct")})),
  "econ": run_economizer_sql(conn, "duckdb", c["econ"]),
  "basweb": run_bas_web_sql(conn, "duckdb", c["basweb"]),
}
print(json.dumps(out))
`;
  return JSON.parse(execFileSync(py, ["-c", code], { input: JSON.stringify({ points, samples, cases }), encoding: "utf8", maxBuffer: 64 << 20 }));
}

const close = (a, b) => (a == null && b == null) || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b), 1)) ||   // relative 1e-9: with no thread pin AVG may differ in the last bits
   a === b;

function sameRows(got, want, label) {
  assert.equal(got.length, want.length, `${label}: row count`);
  want.forEach((w, i) => {
    for (const [k, v] of Object.entries(w)) {
      if (!(k in got[i])) continue;   // Python adds labels (bin_label, proof labels) the raw query does not return
      const g = typeof v === "boolean" ? Boolean(got[i][k]) : got[i][k];
      assert.ok(close(g, v), `${label} row ${i} ${k}: ${g} != ${v}`);
    }
  });
}

test("DuckDB core: every analytic answers exactly as the Python runner on the same samples", { skip: coreSkip }, async () => {
  const data = core();
  const want = pythonAnswers(data);
  const db = await SA.openCore("duckdb", data.points, data.samples);
  try {
    sameRows(await db.query(SA.renderRuntime("postgres", cases.runtime)), want.runtime, "runtime");
    sameRows(await db.query(SA.renderMechBins("postgres", cases.mech)), want.mech, "mech");
    sameRows(await db.query(SA.renderEconomizer("postgres", cases.econ)), want.econ, "economizer");
    sameRows((await db.query(SA.renderBasWeb("postgres", cases.basweb))).map((r) => ({ ...r, within_band: r.n_within / r.n })), want.basweb, "bas-web");
    assert.ok(want.runtime.length >= 2 && want.mech.length >= 1 && want.econ.length === 1 && want.basweb.length === 1);
  } finally {
    db.close();
  }
});

// nf-open-fdd #22 / AGENTS.md rule 6: no default engine caps. An analytics connection takes the engines' validated DuckDB options
// (engines.js duckDbOptions): the opt-in memory_limit and threads reach it; unset they are DuckDB's own defaults.
test("analytics connection: memory_limit and threads reach it when set, are DuckDB's defaults when unset", async () => {
  const settingsOf = async (config) => {
    const db = await SA.openCore("duckdb", [], [], { config });
    try { return (await db.query("SELECT current_setting('threads') AS n, current_setting('memory_limit') AS m"))[0]; } finally { db.close(); }
  };
  const plain = await (async () => {   // DuckDB's own defaults on a plain instance
    const api = await import("@duckdb/node-api");
    const inst = await api.DuckDBInstance.create(":memory:");
    const c = await inst.connect();
    try { return (await c.runAndReadAll("SELECT current_setting('threads') AS n, current_setting('memory_limit') AS m")).getRowObjectsJS()[0]; } finally { c.closeSync(); inst.closeSync(); }
  })();
  const saved = { t: process.env.OPENFDD_DUCKDB_THREADS, m: process.env.OPENFDD_DUCKDB_MEMORY_LIMIT };
  delete process.env.OPENFDD_DUCKDB_THREADS; delete process.env.OPENFDD_DUCKDB_MEMORY_LIMIT;
  try {
    for (const unset of [undefined, {}, { threads: "", memoryLimit: null }]) {
      const d = await settingsOf(unset);
      assert.equal(Number(d.n), Number(plain.n), "threads: DuckDB's default");
      assert.equal(String(d.m), String(plain.m), "memory_limit: DuckDB's default");
    }
    if (availableParallelism() > 1) assert.notEqual(Number((await settingsOf({})).n), 1, "no default pin to one thread");
    const one = await settingsOf({ threads: 1, memoryLimit: "96MB" });
    assert.equal(Number(one.n), 1, "threads reaches the connection");
    const capped = String(one.m);
    assert.notEqual(capped, String(plain.m), "memory_limit reaches the connection");
    assert.match(capped, /^9[0-9.]* ?MiB$|^96/i, `memory_limit near 96MB, got ${capped}`);
    process.env.OPENFDD_DUCKDB_THREADS = "1";
    assert.equal(Number((await settingsOf({})).n), 1, "env fallback, as for the engines");
    assert.equal(Number((await settingsOf({ threads: 2 })).n), 2, "the option wins over the env");
    delete process.env.OPENFDD_DUCKDB_THREADS;
    await assert.rejects(() => SA.openCore("duckdb", [], [], { config: { threads: 0 } }), /threads/);
    await assert.rejects(() => SA.openCore("duckdb", [], [], { config: { memoryLimit: "lots" } }), /memoryLimit/);
    // every grid entry point passes it on, and so does the hook (sql_grid with the app options)
    const eg = { t: [0, 60000], cols: { fan: [1, 1], outdoor_air_intake_temperature: [5, 5], return_air_temperature: [21, 21], mixed_air_temperature: [12, 12] } };
    await assert.rejects(() => SA.econFromGrid("duckdb", eg, { threads: 0 }), /threads/);
    await SA.econFromGrid("duckdb", eg, { threads: 1, memoryLimit: "256MB" });   // a valid cap still runs
    const bg = { t: [0, 60000], cols: { bas: [5, 6], web: [5, 5] } };   // BAS vs web OAT takes the options too
    await assert.rejects(() => SA.basFromGrid("duckdb", bg, { dbConfig: { threads: 0 } }), /threads/);
    await SA.basFromGrid("duckdb", bg, { dbConfig: { threads: 1, memoryLimit: "256MB" } });
    const analytics = require("../hooks/analytics.js");
    const wireGrid = { t: eg.t, cols: Object.fromEntries(Object.entries(eg.cols).map(([k, v]) => [k, [[v[0], 2]]])) };
    const args = { tool: "sql_grid", kind: "econ", grid: JSON.stringify(wireGrid) };
    const bad = await analytics.handle({ sdk: { logEvent() {} }, args, config: { duckdbThreads: 0 } });
    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /threads/, "the hook's duckdbThreads reaches the analytics connection");
    const good = await analytics.handle({ sdk: { logEvent() {} }, args, config: { duckdbThreads: 1, duckdbMemoryLimit: "256MB" } });
    assert.equal(good.ok, true, JSON.stringify(good));
  } finally {
    for (const [k, v] of [["OPENFDD_DUCKDB_THREADS", saved.t], ["OPENFDD_DUCKDB_MEMORY_LIMIT", saved.m]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
