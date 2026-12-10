#!/usr/bin/env node
// Window-function stress harness (bbartling/open-fdd#1983).
//
// Question: do the window functions the plugin runs over its Parquet history give the same answer on DuckDB with
// threads = 1 as with the default (uncapped, threads = cores), while the CPU is contended by other processes?
// Background: in core the Parquet dedup `row_number() OVER (...) = 1` over read_parquet dropped rows on DuckDB 2.0.1
// under a multi-threaded scan with contention (core #1973, #1976). The plugin dedups with arg_max now; the rule pack and
// the analytics SQL still use ROW_NUMBER / LAG / windows over the TEMP tables built from that window.
//
// What it does:
//   1. Builds a deterministic Parquet store (tests/fixtures/synthetic_dataset.js) with three overlapping batches
//      (the full window, a newer batch that rewrites the last 60 % with different values, a newer batch that repeats a
//      middle slice).
//   2. Starts N worker processes (default: one per core) at once. Each loads the window the way the fdd hook does
//      (engines.js createEngine + load with parquetDir), once per mode (threads = 1, then the default) and round, and records
//        a. the row count and an order-free hash of every TEMP table,
//        b. the row count and a hash of the sorted result of every rule and timeline of rules/pack-postgres.json,
//        c. the same for the analytics SQL (rules/analytics/*.sql) fed from the loaded window.
//   3. Compares every label across all workers, modes and rounds, and the table row counts with a count computed in JS
//      from the batches. Any difference prints a table and exits 1.
// No product code is changed or capped: "threads = 1" is the opt-in duckdbThreads option, the other mode is the default.
//
//   node nf-app/tests/stress/window-stress.mjs [--procs N] [--equipment 4] [--days 7] [--rounds 2] [--step 300] [--keep]
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = fileURLToPath(new URL(".", import.meta.url));
const appRoot = join(here, "..", "..");
const { createEngine, releaseDuckDb } = require(join(appRoot, "hooks/lib/engines.js"));
const { samplesFromInput } = require(join(appRoot, "hooks/lib/duckdb-parquet.js"));
const SA = require(join(appRoot, "hooks/lib/sql-analytics.js"));
const { buildDataset } = require(join(appRoot, "tests/fixtures/synthetic_dataset.js"));
const pack = JSON.parse(readFileSync(join(appRoot, "rules/pack-postgres.json"), "utf8"));

const T0 = Date.UTC(2026, 0, 5, 0, 0, 0);   // the fixture's Monday 00:00 UTC
const SITE = "stress-site";
const MODES = ["threads=1", "default"];

function parseArgs(argv) {
  const o = { procs: availableParallelism(), equipment: 4, days: 7, rounds: 2, step: 300, keep: false, worker: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === "--procs") o.procs = Number(next());
    else if (a === "--equipment") o.equipment = Number(next());
    else if (a === "--days") o.days = Number(next());
    else if (a === "--rounds") o.rounds = Number(next());
    else if (a === "--step") o.step = Number(next());
    else if (a === "--keep") o.keep = true;
    else if (a === "--worker") o.worker = JSON.parse(next());
    else throw new Error(`unknown argument ${a}`);
  }
  for (const k of ["procs", "equipment", "days", "rounds", "step"]) if (!(o[k] >= 1)) throw new Error(`--${k} must be >= 1`);
  return o;
}

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
/** Numbers to 12 significant digits: a parallel AVG/SUM may differ in the last bits and that is not what is under test. */
const norm = (v) => (typeof v === "number" ? (Number.isFinite(v) ? Number(v.toPrecision(12)) : String(v)) : typeof v === "bigint" ? Number(v) : v);
/** Small results are also kept in full precision under their digest, so a mismatch can be shown as values, not only hashes. */
const DETAIL = {};
function digest(rows) {
  const lines = rows.map((r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, norm(r[k])])));
  lines.sort();
  const d = `${rows.length}:${sha(lines.join("\n"))}`;
  if (rows.length <= 10) DETAIL[d] = JSON.stringify(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]))));
  return d;
}

function loadInput(opts) {
  const ds = buildDataset(pack, { equipments: opts.equipment, days: opts.days, stepSeconds: opts.step });
  const window = { from: T0, to: T0 + opts.days * 86400e3 };
  return { ds, window };
}

// ---------------------------------------------------------------- the store (parent)

async function buildStore(dir, opts) {
  const { ds, window } = loadInput(opts);
  const span = window.to - T0;
  const base = { historyColumns: ds.historyColumns, authorizedSeries: [], equipment: [], utilityMonthly: [], utilityInterval: [], siteId: SITE, pointIds: {}, window };
  const inRange = (r, a, b) => r.ts >= T0 + span * a && r.ts < T0 + span * b;
  const bump = (row) => {
    const o = { ...row };
    for (const [k, v] of Object.entries(o)) if (typeof v === "number" && k !== "ts") o[k] = Math.round(v * 1.01 * 1e6) / 1e6;
    return o;
  };
  const slice = (a, b) => ({
    history: ds.history.filter((r) => inRange(r, a, b)), weather: ds.weather.filter((r) => inRange(r, a, b)),
    sensorHistory: ds.sensorHistory.filter((r) => inRange(r, a, b)),
  });
  const newer = slice(0.4, 1);
  const batches = [
    { history: ds.history, weather: ds.weather, sensorHistory: ds.sensorHistory },                                  // 1: everything
    { history: newer.history.map(bump), weather: newer.weather.map(bump),
      sensorHistory: newer.sensorHistory.map((r) => ({ ...r, value: r.value == null ? r.value : r.value * 1.01 })) },   // 2: newer values
    slice(0.2, 0.5),                                                                                                  // 3: a repeated slice
  ];
  const keys = { openfdd_window: new Set(), history: new Set(), weather: new Set(), sensor_history: new Set() };
  for (const b of batches) {
    const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: dir, retentionDays: 0 } });
    try {
      await eng.load({ ...base, ...b });
    } finally { await eng.close(); await releaseDuckDb(); }
    for (const s of samplesFromInput({ ...base, ...b })) {
      keys.openfdd_window.add([s.kind, s.site_id, s.point_id, s.role, s.ts_ms].join("|"));
      if (s.kind === "history") keys.history.add(`${s.equipment_id}|${s.ts_ms}`);
      if (s.kind === "weather") keys.weather.add(String(s.ts_ms));
      if (s.kind === "sensor") keys.sensor_history.add([s.point_id, s.role, s.ts_ms].join("|"));
    }
    await new Promise((r) => setTimeout(r, 25));   // batch ids sort by creation time
  }
  return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, v.size]));
}

// ---------------------------------------------------------------- one run (worker)

const q = (eng, sql) => eng.query(Object.keys(pack.rules)[0], { sql });

async function tableLabels(eng, out) {
  const names = (await q(eng, "SELECT table_name FROM duckdb_tables() WHERE temporary ORDER BY 1")).map((r) => String(r.table_name));
  for (const t of names) {
    const [r] = await q(eng, `SELECT count(*) AS n, CAST(sum(CAST(hash(x) AS HUGEINT)) AS VARCHAR) AS h FROM "${t}" x`);
    out[`table:${t}`] = `${r.n}:${sha(String(r.h))}`;
  }
}

async function packLabels(eng, out) {
  for (const rid of Object.keys(pack.rules)) {
    try { out[`rule:${rid}`] = digest(await eng.query(rid)); } catch (e) { out[`rule:${rid}`] = `ERROR ${String(e.message).slice(0, 80)}`; }
    if (!pack.rules[rid].timeline_sql) continue;
    try { out[`timeline:${rid}`] = digest(await eng.timeline(rid)); } catch (e) { out[`timeline:${rid}`] = `ERROR ${String(e.message).slice(0, 80)}`; }
  }
}

async function analyticsLabels(eng, equipmentIds, mode, out) {
  const roles = ["supply_fan_operating_status", "outdoor_air_intake_temperature", "return_air_temperature", "mixed_air_temperature", "damper_position",
    "discharge_air_temperature", "zone_air_temperature", "weather_service_air_temperature"];
  const points = [], samples = [];
  const pt = (eq, role) => `${eq}/${role}`;
  for (const eq of equipmentIds) {
    for (const role of roles) points.push({ point_key: pt(eq, role), equipment_id: eq, role });
    for (const row of await eng.windowHistory(eq)) {
      for (const role of roles) {
        const v = row[role];
        if (v != null && Number.isFinite(Number(v))) samples.push([pt(eq, role), row.ts, Number(v)]);
      }
    }
  }
  const db = await SA.openCore("duckdb", points, samples, { siteId: "local" });
  const dialect = "postgres";
  try {
    // openCore pins threads = 1 for the product; the harness sets the mode under test on its own connection
    if (mode === "default") await db.query("RESET threads");
    const [t] = await db.query("SELECT CAST(current_setting('threads') AS INTEGER) AS n");
    out["meta:analytics_threads"] = String(t.n);
    const run = async (label, sql) => { try { out[`analytics:${label}`] = digest(await db.query(sql)); } catch (e) { out[`analytics:${label}`] = `ERROR ${String(e.message).slice(0, 80)}`; } };
    const week = equipmentIds.map((eq) => [eq, T0]);
    const oats = equipmentIds.map((e) => [e, pt(e, "outdoor_air_intake_temperature")]);
    await run("input_sample", "SELECT point_key, ts, value FROM fdd.input_sample");
    await run("runtime", SA.renderRuntime(dialect, { oats, weeks: week, occupied: equipmentIds.map((e) => [e, T0 + 6 * 3600e3, T0 + 20 * 3600e3]) }));
    await run("runtime_skipped", SA.renderRuntimeSkipped(dialect));
    await run("motor_weekly", SA.renderRuntime(dialect, { weeks: week }));
    await run("mech_cooling", SA.renderMechBins(dialect, { candidates: equipmentIds.map((e) => [e, 1, 0, pt(e, "supply_fan_operating_status"), "on", null]), gates: [], oats }));
    const econ = equipmentIds.flatMap((e) => [[e, "fan", pt(e, "supply_fan_operating_status")], [e, "oat", pt(e, "outdoor_air_intake_temperature")],
      [e, "return_air_temperature", pt(e, "return_air_temperature")], [e, "mixed_air_temperature", pt(e, "mixed_air_temperature")], [e, "damper_position", pt(e, "damper_position")]]);
    await run("economizer", SA.renderEconomizer(dialect, econ));
    await run("economizer_points", SA.renderEconomizerPoints(dialect, econ));
    const pairs = equipmentIds.map((e) => [e, pt(e, "outdoor_air_intake_temperature"), pt(e, "weather_service_air_temperature"), 5400000]);
    await run("bas_vs_web_oat", SA.renderBasWeb(dialect, pairs));
    await run("bas_vs_web_points", SA.renderBasWebPoints(dialect, pairs));
    const proofMap = equipmentIds.map((e) => [e, e, 0]);
    const boxRoles = ["discharge_air_temperature", "mixed_air_temperature"];
    await run("box_plot_stats", SA.renderBoxPlot("box_plot_stats", dialect, { roles: boxRoles, proofMap, useFilter: true }));
    await run("box_plot_outliers", SA.renderBoxPlot("box_plot_outliers", dialect, { roles: boxRoles, proofMap, useFilter: true, perSeries: 20, total: 100 }));
    const zone = "SELECT point_key AS zone_key, CAST(EXTRACT(EPOCH FROM ts) * 1000 AS BIGINT) AS ts_ms, value FROM fdd.input_sample WHERE point_key LIKE '%/zone_air_temperature'";
    await db.query(`CREATE TEMP TABLE zsf_sample AS ${zone}`);
    await db.query(`CREATE TEMP TABLE zsf_grid AS SELECT CAST(${T0} + 900000 * range AS BIGINT) AS t_ms FROM range(0, 4 * 24 * 7)`);
    await run("zone_satisfied_fraction", SA.renderZoneFraction({ lo: 20, hi: 24, nZones: equipmentIds.length }));
    await db.query(`CREATE TEMP VIEW zb_sample AS ${zone}`);
    await run("zone_percentile_band", SA.renderZoneBand({ bucketSeconds: 900, minZones: Math.min(5, equipmentIds.length) }));
  } finally { db.close(); }
}

async function worker(opts, cfg) {
  delete process.env.OPENFDD_DUCKDB_THREADS;
  const { ds, window } = loadInput(opts);
  const equipmentIds = Array.from({ length: opts.equipment }, (_, e) => `AHU-${e + 1}`);
  // stub history rows only name the equipment; the window comes from the store and nothing new is written
  const input = { ...ds, history: equipmentIds.map((e) => ({ equipment_id: e, ts: T0 })), weather: [], sensorHistory: [],
    siteId: SITE, pointIds: {}, window, equipId: equipmentIds[0] };
  const runs = [];
  for (const mode of MODES) {
    for (let round = 0; round < opts.rounds; round++) {
      await releaseDuckDb();
      const eng = await createEngine({ kind: "duckdb", pack, config: { parquetDir: cfg.dir, retentionDays: 0, ...(mode === "threads=1" ? { threads: 1 } : {}) } });
      const labels = {};
      try {
        const s = await eng.settings();
        labels["meta:engine_threads"] = String(s.threads);
        await eng.load(input);
        await tableLabels(eng, labels);
        await packLabels(eng, labels);
        await analyticsLabels(eng, equipmentIds, mode, labels);
      } finally { await eng.close(); }
      runs.push({ worker: cfg.index, mode, round, labels });
    }
  }
  await releaseDuckDb();
  process.stdout.write("RESULT " + JSON.stringify({ runs, detail: DETAIL }) + "\n");
}

// ---------------------------------------------------------------- the parent: spawn, compare, print

function spawnWorker(opts, dir, index) {
  return new Promise((resolve) => {
    const args = [fileURLToPath(import.meta.url), "--procs", String(opts.procs), "--equipment", String(opts.equipment), "--days", String(opts.days),
      "--rounds", String(opts.rounds), "--step", String(opts.step), "--worker", JSON.stringify({ dir, index })];
    const p = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("close", (code) => {
      const line = out.split("\n").find((l) => l.startsWith("RESULT "));
      const parsed = line ? JSON.parse(line.slice(7)) : { runs: [], detail: {} };
      resolve({ index, code, runs: parsed.runs, detail: parsed.detail, err });
    });
  });
}

const groupOf = (label) => label.split(":")[0];

async function main(opts) {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-window-stress-"));
  const t0 = Date.now();
  let failed = false;
  try {
    const expected = await buildStore(dir, opts);
    console.log(`store: ${dir}\n  equipment ${opts.equipment}, days ${opts.days}, step ${opts.step}s, 3 overlapping batches; distinct keys: ${JSON.stringify(expected)}`);
    console.log(`  ${opts.procs} worker process(es) x ${MODES.length} modes x ${opts.rounds} round(s); node ${process.version}, ${availableParallelism()} cores`);
    const results = await Promise.all(Array.from({ length: opts.procs }, (_, i) => spawnWorker(opts, dir, i)));
    for (const r of results.filter((x) => x.code !== 0 || !x.runs.length)) {
      failed = true;
      console.error(`worker ${r.index} exit ${r.code}: ${r.err.trim().split("\n").slice(-6).join("\n")}`);
    }
    const runs = results.flatMap((r) => r.runs);
    const detail = Object.assign({}, ...results.map((r) => r.detail || {}));
    const labels = [...new Set(runs.flatMap((r) => Object.keys(r.labels)))].filter((l) => !l.startsWith("meta:")).sort();
    const table = {};
    const mismatches = [];
    const modesOf = (rs) => [...new Set(rs.map((r) => r.mode))].join("+");
    for (const label of labels) {
      const t = (table[groupOf(label)] ||= { labels: 0, mismatched: 0, errors: 0, runs: 0 });
      t.labels++;
      const vals = new Map();   // value -> runs that produced it
      for (const r of runs) {
        const v = r.labels[label] === undefined ? "<missing>" : r.labels[label];
        t.runs++;
        if (String(v).startsWith("ERROR")) t.errors++;
        vals.set(v, [...(vals.get(v) || []), r]);
      }
      let bad = vals.size > 1;
      if (bad) mismatches.push({ label, values: [...vals].map(([v, rs]) => ({ v, modes: modesOf(rs), n: rs.length })) });
      const want = label.startsWith("table:") ? expected[label.slice(6)] : undefined;
      if (want !== undefined) {
        for (const [v, rs] of vals) {
          if (Number(String(v).split(":")[0]) === want) continue;
          bad = true;
          mismatches.push({ label: `${label}: row count differs from the JS count ${want}`, values: [{ v, modes: modesOf(rs), n: rs.length }] });
        }
      }
      if (bad) t.mismatched++;
    }
    const threadsOf = (m) => [...new Set(runs.filter((r) => r.mode === m).flatMap((r) => [r.labels["meta:engine_threads"], r.labels["meta:analytics_threads"]]))].join("/");
    console.log(`\nthreads seen (engine/analytics): threads=1 -> ${threadsOf("threads=1")}; default -> ${threadsOf("default")}`);
    console.log("\ngroup            labels  comparisons  errors  mismatching labels");
    for (const [g, t] of Object.entries(table)) console.log(`${g.padEnd(16)} ${String(t.labels).padStart(6)}  ${String(t.runs).padStart(11)}  ${String(t.errors).padStart(6)}  ${String(t.mismatched).padStart(8)}`);
    if (mismatches.length) {
      failed = true;
      console.log(`\nMISMATCH (${mismatches.length}); each label with the distinct values seen (count:hash, modes, runs):`);
      for (const m of mismatches.slice(0, 40)) console.log(`  ${m.label}\n${m.values.map((x) => `      ${x.v}  [${x.modes}] x${x.n}${detail[x.v] ? "  " + detail[x.v] : ""}`).join("\n")}`);
    }
    console.log(`\n${failed ? "FAIL" : "OK"}: ${runs.length} runs, ${labels.length} labels, ${Math.round((Date.now() - t0) / 1000)} s`);
  } finally {
    if (opts.keep) console.log(`kept ${dir}`); else rmSync(dir, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.worker) await worker(opts, opts.worker); else await main(opts);
