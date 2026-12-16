// node --test nf-app/tests/core-version-upgrade.test.mjs — nf#30: openfdd.config schema_version (install.sql) and
// fdd.schema_meta core_version (core.sql) are checked apart, so an install already at schema_version 6 whose core.sql
// predates core_version 5 is upgraded by the first fdd run (or fails with the remedy) instead of silently skipped.
// The same scenario on a real TimescaleDB is in timescale/test/timescale.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("../hooks/lib/timescale.js");
const engines = require("../hooks/lib/engines.js");

/** A scripted pg client: schema_version + fdd.schema_meta state; install.sql files move the core to `installsTo`. */
function client({ schema = ts.SCHEMA_VERSION, core = null, installsTo = ts.CORE_VERSION, installFails = null } = {}) {
  const state = { schema, core, installs: 0 };
  const log = [];
  return { state, log, async query(sql) {
    const s = String(sql);
    log.push(s);
    // core.sql (5.1.1) also mentions openfdd.config and fdd.schema_meta inside the migration. The install file is the
    // whole script; the probes are short. Match the install before those substrings or the file is mistaken for a probe.
    if (s.includes("CREATE TABLE IF NOT EXISTS fdd.schema_meta")) {
      if (installFails) throw new Error(installFails);
      state.installs += 1; state.core = installsTo; return { rows: [] };
    }
    if (s.includes("to_regclass('openfdd.config')")) return { rows: [{ r: "openfdd.config" }] };
    if (s.includes("FROM openfdd.config WHERE key = 'schema_version'")) return { rows: [{ value: state.schema }] };
    if (s.includes("to_regclass('fdd.schema_meta')")) return { rows: [{ meta: state.core === null ? null : "fdd.schema_meta" }] };
    if (s.includes("FROM fdd.schema_meta")) return { rows: state.core === null ? [] : [{ core_version: state.core }] };
    if (s.includes("SELECT key, value FROM openfdd.config WHERE key IN")) return { rows: [{ key: "schema_version", value: state.schema }] };
    return { rows: [], rowCount: 0 };
  } };
}
const pack = { rules: {}, contract: { history: [] } };

test("ts.CORE_VERSION is the core_version core.sql brings", async () => {
  const { readFileSync } = await import("node:fs");
  const sql = readFileSync(new URL("../timescale/core.sql", import.meta.url), "utf8");
  assert.match(sql, new RegExp(`core_version ${ts.CORE_VERSION}\\b`));
  // 5.1.1 stamps core_version 5 with INSERT ... ON CONFLICT. A modern database is not rescaled again.
  assert.match(sql, new RegExp(`INSERT INTO fdd\\.schema_meta \\(id, core_version\\) VALUES \\(1, ${ts.CORE_VERSION}\\)`));
  assert.match(sql, /ON CONFLICT \(id\) DO UPDATE SET core_version = EXCLUDED\.core_version/);
});

test("coreVersion: 0 when fdd.schema_meta is missing, else the stored core_version", async () => {
  assert.equal(await ts.coreVersion(client({ core: null })), 0);
  assert.equal(await ts.coreVersion(client({ core: 4 })), 4);
  assert.equal(await ts.coreVersion(client({ core: 5 })), 5);
});

test("schema_version 6 but no fdd.schema_meta: the engine re-applies the install (core.sql) once", async () => {
  const c = client({ schema: ts.SCHEMA_VERSION, core: null });
  const eng = await engines.createEngine({ kind: "timescale", pack, client: c });
  assert.equal(eng.kind, "timescale");
  assert.equal(c.state.installs, 1);
  assert.equal(c.state.core, ts.CORE_VERSION);
});

test("schema_version 6 and core_version 5: no install", async () => {
  const c = client({ schema: ts.SCHEMA_VERSION, core: ts.CORE_VERSION });
  await engines.createEngine({ kind: "timescale", pack, client: c });
  assert.equal(c.state.installs, 0);
});

test("schema_version behind: install as before", async () => {
  const c = client({ schema: ts.SCHEMA_VERSION - 1, core: ts.CORE_VERSION });
  await engines.createEngine({ kind: "timescale", pack, client: c });
  assert.equal(c.state.installs, 1);
});

test("the install fails (runtime role without DDL rights): a clear error naming core.sql", async () => {
  const c = client({ schema: ts.SCHEMA_VERSION, core: null, installFails: "permission denied for schema fdd" });
  await assert.rejects(engines.createEngine({ kind: "timescale", pack, client: c }),
    /schema upgrade not applied \(permission denied for schema fdd\); run timescale\/core\.sql, adapter_nf\.sql and install\.sql as the installer role/);
});

test("the install runs but core_version stays behind: refused with the remedy, never a silent pass", async () => {
  const c = client({ schema: ts.SCHEMA_VERSION, core: 4, installsTo: 4 });
  await assert.rejects(engines.createEngine({ kind: "timescale", pack, client: c }),
    /core_version 4 after the upgrade \(this release needs 5\); run timescale\/core\.sql as the installer role/);
});
