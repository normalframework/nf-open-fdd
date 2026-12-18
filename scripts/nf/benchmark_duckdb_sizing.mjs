#!/usr/bin/env node
// Reproducible DuckDB sizing measurements for small hosts (#42).
// Memory, cold start, Parquet ingest, and a full rule sweep on synthetic data.
//
//   node scripts/nf/benchmark_duckdb_sizing.mjs [--profile small|default] [equipments] [days] [pointsPerEquip]
//
// Profile `small` applies duckdbMemoryLimit=96MB and duckdbThreads=1 (Raspberry Pi 3 class).
// Prints one JSON object to stdout (CI and docs cite these fields).
import { createRequire } from "node:module";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const profile = argv[0] === "--profile" ? argv.shift() && argv.shift() : "default";
const equipments = Number(argv[0] || 1);
const days = Number(argv[1] || 7);
const pointsPerEquip = Number(argv[2] || 12);

const mb = (b) => +(b / 1048576).toFixed(1);
const pack = JSON.parse(readFileSync(new URL("../../nf-app/rules/pack-postgres.json", import.meta.url), "utf8"));
const { createEngine, releaseDuckDb, duckDbOptions } = require("../../nf-app/hooks/lib/engines.js");
const { buildDataset } = require("../../nf-app/tests/fixtures/synthetic_dataset.js");

let unavailable = "";
try { await import("@duckdb/node-api"); } catch (e) { unavailable = e.message; }
if (unavailable) {
  console.log(JSON.stringify({ ok: false, skip: unavailable }));
  process.exit(0);
}

const duckCfg = profile === "small"
  ? { memoryLimit: "96MB", threads: 1 }
  : {};
const engineCfg = {
  parquetDir: mkdtempSync(join(tmpdir(), "openfdd-sizing-")),
  retentionDays: 90,
  ...duckCfg,
};

let peak = 0;
const sample = () => { peak = Math.max(peak, process.memoryUsage().rss); };
const timer = setInterval(sample, 25);

const baseline = process.memoryUsage().rss;
sample();

const tBuildData = performance.now();
const input = buildDataset(pack, { equipments, days, stepSeconds: 300, pointsPerEquip });
const afterData = process.memoryUsage().rss;
sample();

const tCold = performance.now();
const eng = await createEngine({ kind: "duckdb", pack, config: engineCfg });
const coldStartMs = performance.now() - tCold;
sample();

const tLoad = performance.now();
await eng.load(input);
const loadMs = performance.now() - tLoad;
sample();

const tRules = performance.now();
let rulesRan = 0;
let rulesFailed = 0;
for (const rid of Object.keys(pack.rules)) {
  try { await eng.query(rid); rulesRan++; } catch { rulesFailed++; }
  sample();
}
const rulesMs = performance.now() - tRules;

await eng.close();
await releaseDuckDb();
clearInterval(timer);
sample();

try { rmSync(engineCfg.parquetDir, { recursive: true, force: true }); } catch { /* ignore */ }

const historyRows = input.history.length;
const gridBuckets = Math.ceil((days * 86400) / 300) * equipments;

console.log(JSON.stringify({
  ok: true,
  profile,
  duckdb_options: duckDbOptions(duckCfg),
  scale: { equipments, days, points_per_equip: pointsPerEquip, history_rows: historyRows, approx_buckets_per_equip: gridBuckets },
  rss_mb: {
    baseline_node: mb(baseline),
    after_dataset_build: mb(afterData),
    peak_process: mb(peak),
    peak_minus_dataset: mb(peak - afterData),
  },
  timing_ms: {
    build_dataset: Math.round(performance.now() - tBuildData),
    cold_start_engine: Math.round(coldStartMs),
    load_and_parquet: Math.round(loadMs),
    all_rules: Math.round(rulesMs),
    total: Math.round(performance.now() - tBuildData),
  },
  rules: { ran: rulesRan, failed: rulesFailed, total: Object.keys(pack.rules).length },
}, null, 2));