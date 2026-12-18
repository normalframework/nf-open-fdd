// node --test nf-app/tests/rdf-export-parity.test.mjs — JS Turtle vs Python read_turtle (#43).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PYTHON = process.env.OPENFDD_PYTHON || (process.platform === "win32" ? "python" : "python3");
const SCRIPT = fileURLToPath(new URL("./fixtures/rdf_to_turtle.mjs", import.meta.url));
const rdflibOk = spawnSync(PYTHON, ["-c", "import rdflib"], { encoding: "utf8" }).status === 0;

test("Python read_turtle recovers the same sites, equips and point uuids as the JS export", { skip: !rdflibOk && "rdflib not installed" }, () => {
  const turtle = spawnSync("node", [SCRIPT], { cwd: ROOT, encoding: "utf8" });
  assert.equal(turtle.status, 0, turtle.stderr);
  const py = spawnSync(PYTHON, ["-c", `
import json, sys
from open_fdd.nf.export import read_turtle
m = read_turtle(sys.stdin.read())
print(json.dumps({
  "site_uuids": sorted(s["uuid"] for s in m.sites),
  "equip_uuids": sorted(e["uuid"] for e in m.equips),
  "point_uuids": sorted(p.uuid for p in m.points),
}))
`], { input: turtle.stdout, encoding: "utf8", cwd: ROOT });
  assert.equal(py.status, 0, py.stderr);
  const parsed = JSON.parse(py.stdout);
  assert.deepEqual(parsed.site_uuids, ["11111111-0000-4000-8000-000000000001"]);
  assert.deepEqual(parsed.equip_uuids, ["11111111-0000-4000-8000-000000000002"]);
  assert.deepEqual(parsed.point_uuids, [
    "11111111-0000-4000-8000-000000000004",
    "11111111-0000-4000-8000-000000000005",
  ]);
});