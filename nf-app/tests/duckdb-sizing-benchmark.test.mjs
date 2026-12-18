// node --test nf-app/tests/duckdb-sizing-benchmark.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/nf/benchmark_duckdb_sizing.mjs", import.meta.url));

test("benchmark_duckdb_sizing.mjs runs and returns JSON with timing fields", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--profile", "small", "1", "3", "8"], {
    encoding: "utf8",
    timeout: 300000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const doc = JSON.parse(r.stdout.trim());
  if (doc.skip) return; // no native DuckDB on this platform
  assert.equal(doc.ok, true);
  assert.equal(doc.profile, "small");
  assert.equal(doc.duckdb_options.threads, "1");
  assert.match(doc.duckdb_options.memory_limit, /96/i);
  assert.ok(doc.timing_ms.cold_start_engine >= 0);
  assert.ok(doc.timing_ms.load_and_parquet >= 0);
  assert.ok(doc.rss_mb.peak_process >= doc.rss_mb.baseline_node);
  assert.equal(doc.rules.failed, 0);
});