// node --test nf-app/tests/window-stress.test.mjs   (set OPENFDD_STRESS=1 to run it)
// A tiny run of tests/stress/window-stress.mjs (bbartling/open-fdd#1983): 2 processes, 2 equipment, 1 day. The harness exits 1
// when a TEMP table, a rule, a timeline or an analytic differs between threads = 1 and the default, or from the JS row count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

let unavailable = "";
try { await import("@duckdb/node-api"); } catch (e) { unavailable = e.message; }
const skip = process.env.OPENFDD_STRESS !== "1" ? "set OPENFDD_STRESS=1 to run the window stress harness"
  : unavailable ? `@duckdb/node-api not loadable: ${unavailable}` : false;

test("window functions give the same result at threads = 1 and the default under contention (tiny)", { skip, timeout: 600000 }, () => {
  const script = fileURLToPath(new URL("./stress/window-stress.mjs", import.meta.url));
  const r = spawnSync(process.execPath, [script, "--procs", "2", "--equipment", "2", "--days", "1", "--rounds", "1"], { encoding: "utf8", maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /^OK:/m);
});
