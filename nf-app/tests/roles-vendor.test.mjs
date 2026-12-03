// The vendored role file and binding are the pinned core's generator output. Drift fails this test.
// (core-pin.json, checked by scripts/check_core_pin.py, pins the same bytes without needing the core checkout.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CORE, coreSkip } from "./core.mjs";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const vendored = path.resolve(here, "../static/roles");

test("vendored role file and binding match the pinned core's gen_roles_223p.py output", { skip: coreSkip }, () => {
  const py = ["python3", "python"].find((cmd) => spawnSync(cmd, ["-c", "print(1)"]).status === 0);
  assert.ok(py, "python3 or python is required to check the vendored role files");
  const run = spawnSync(py, ["scripts/nf/gen_roles_223p.py", "--check"], { cwd: CORE, encoding: "utf8" });
  assert.equal(run.status, 0, (run.stdout || "") + (run.stderr || ""));
  for (const f of ["openfdd-roles.json", "role-binding.json", "roles-223p.ttl", "roles.sha256"]) {
    const norm = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
    assert.equal(norm(path.join(vendored, f)), norm(path.join(CORE, "nf-app", "static", "roles", f)), `${f} differs from the pinned core`);
  }
});
