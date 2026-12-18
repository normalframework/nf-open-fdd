// node --test nf-app/tests/openapi-input-names.test.mjs — InputName parity with roles/openfdd-roles.json (#43).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ROLES_PATH = path.join(ROOT, "nf-app/static/roles/openfdd-roles.json");
const OPENAPI_PATH = path.join(ROOT, "openapi/open-fdd-ui-api.yaml");
const PYTHON = process.env.OPENFDD_PYTHON || (process.platform === "win32" ? "python" : "python3");
const SYNC = path.join(ROOT, "scripts/nf/sync_openapi_input_names.py");

const rolesFile = JSON.parse(fs.readFileSync(ROLES_PATH, "utf8"));
const want = rolesFile.roles.filter((r) => r.rule_input).map((r) => r.role).sort();
const openapi = fs.readFileSync(OPENAPI_PATH, "utf8");
const desc = openapi.split("    InputName:")[1].split("    Capabilities:")[0];
const enumBlock = desc.split("      enum:")[1] || "";
const have = [...enumBlock.matchAll(/^\s+- ([a-z0-9_]+)/gm)].map((m) => m[1]).sort();

test("rule_input count in roles file matches InputName description", () => {
  assert.match(desc, new RegExp(`One of the ${want.length} \`rule_input\` roles`));
});

test("InputName enum equals every rule_input role exactly", () => {
  assert.deepEqual(have, want);
});

test("InputName markdown table lists each rule_input role once", () => {
  const rows = [...desc.matchAll(/^\s+\| `([a-z0-9_]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(rows)].sort(), want);
  assert.equal(rows.length, want.length);
});

test("sync_openapi_input_names.py --check passes", () => {
  const r = spawnSync(PYTHON, [SYNC, "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
});