// node --test nf-app/tests/schema-probe.test.mjs
// 5.0.13 (#1585): the NF-side read-only schema probe (hooks/schema.js): {ok, installed, required, core_ok} only,
// inside BEGIN TRANSACTION READ ONLY ... ROLLBACK, no connection detail in the answer or the log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const schema = require("../hooks/schema.js");
const ts = require("../hooks/lib/timescale.js");
const eb = require("../hooks/lib/engine-build.js");
const loaded = () => ({ ok: true, reason: "" });
const handle = (opts) => schema.handle({ loadDuckdb: loaded, ...opts });
const fields = (config) => eb.statusFields(loaded, config);

/**
 * A pg-client stand-in that records every statement. `version` = the stored schema_version (null = no table);
 * `coreVer` = fdd.schema_meta core_version (null = no fdd.schema_meta table, #30).
 */
function fakeClient(version, failWith, core = true, coreVer = ts.CORE_VERSION) {
  const sql = [];
  return {
    sql,
    async query(text) {
      sql.push(String(text).trim());
      if (failWith && /to_regclass/.test(text)) throw new Error(failWith);
      if (/AS ok/.test(text)) return { rows: [{ ok: core }] };
      if (/to_regclass\('fdd\.schema_meta'\)/.test(text)) return { rows: [{ meta: coreVer === null ? null : "fdd.schema_meta" }] };
      if (/FROM fdd\.schema_meta/.test(text)) return { rows: coreVer === null ? [] : [{ core_version: coreVer }] };
      if (/to_regclass/.test(text)) return { rows: [{ r: version === null ? null : "openfdd.config" }] };
      if (/schema_version/.test(text)) return { rows: version === null ? [] : [{ value: version }] };
      return { rows: [] };
    },
  };
}
const sdk = () => { const logs = []; return { logs, logEvent: (m) => logs.push(m) }; };
const cfg = { engine: "timescale", timescale: JSON.stringify({ host: "db.internal", user: "u", password: "s3cret-pw" }) };

test("current schema: ok true with installed, required and core_ok only", async () => {
  const s = sdk(), client = fakeClient(ts.SCHEMA_VERSION);
  const r = await handle({ sdk: s, config: cfg, client });
  assert.deepEqual(r, { ok: true, installed: ts.SCHEMA_VERSION, required: ts.SCHEMA_VERSION, core_ok: true, core_version: ts.CORE_VERSION, core_required: ts.CORE_VERSION, ...fields(cfg) });
  assert.equal(r.engine, "timescale");
  assert.equal(r.engine_label, "Timescale backend");
  // nf#33: a Timescale install pushed from the source tree (the DuckDB recipe) reports the backend that runs
  assert.equal(r.engine_build, "Timescale backend");
  assert.equal(r.engine_library, "pg");
  assert.equal(r.engine_library_version, "8.23.1");
  assert.equal(r.engine_recipe, "duckdb");
  assert.equal(client.sql[0], "BEGIN TRANSACTION READ ONLY");
  assert.equal(client.sql.at(-1), "ROLLBACK");
  assert.ok(client.sql.every((q) => !/^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)/i.test(q)), "only reads");
});

test("schema behind or absent: ok false, installed is the stored version (0 when absent)", async () => {
  assert.deepEqual(await handle({ sdk: sdk(), config: cfg, client: fakeClient(2) }),
    { ok: false, installed: 2, required: ts.SCHEMA_VERSION, core_ok: false, core_version: ts.CORE_VERSION, core_required: ts.CORE_VERSION, ...fields(cfg) });
  assert.deepEqual(await handle({ sdk: sdk(), config: cfg, client: fakeClient(null) }),
    { ok: false, installed: 0, required: ts.SCHEMA_VERSION, core_ok: false, core_version: ts.CORE_VERSION, core_required: ts.CORE_VERSION, ...fields(cfg) });
});

test("current version but the core tables / input view are missing: not ok, core_ok false", async () => {
  assert.deepEqual(await handle({ sdk: sdk(), config: cfg, client: fakeClient(ts.SCHEMA_VERSION, null, false) }),
    { ok: false, installed: ts.SCHEMA_VERSION, required: ts.SCHEMA_VERSION, core_ok: false, core_version: ts.CORE_VERSION, core_required: ts.CORE_VERSION, ...fields(cfg) });
});

test("Timescale not selected: a clean skip, no connection attempted", async () => {
  const client = fakeClient(3);
  const r = await handle({ sdk: sdk(), config: {}, client });
  assert.equal(r.ok, true); assert.equal(r.skipped, true);
  assert.equal(r.engine, "duckdb");
  assert.equal(r.engine_label, "DuckDB backend");
  assert.equal(r.engine_build, "DuckDB backend");
  assert.equal(r.engine_error, null);
  assert.equal(client.sql.length, 0);
});

test("sqlite and pglite are refused and name duckdb", async () => {
  const client = fakeClient(3);
  for (const engine of ["sqlite", "pglite"]) {
    const r = await handle({ sdk: sdk(), config: { engine, timescale: cfg.timescale }, client });
    assert.equal(r.ok, false);
    assert.match(r.error, new RegExp(`engine "${engine}" was removed`));
    assert.match(r.error, /duckdb/);
  }
  assert.equal(client.sql.length, 0);
});

test("engine timescale without the option fails loudly and names no value", async () => {
  const r = await handle({ sdk: sdk(), config: { engine: "timescale" } });
  assert.equal(r.ok, false); assert.match(r.error, /"timescale" is not set/);
});

test("a database error is redacted in the answer and the log; the transaction is rolled back", async () => {
  const s = sdk();
  const r = await handle({ sdk: s, config: cfg, client: fakeClient(3, "connect ECONNREFUSED db.internal:5432 password s3cret-pw") });
  assert.equal(r.ok, false);
  const all = JSON.stringify(r) + s.logs.join("\n");
  assert.ok(!all.includes("s3cret-pw"), "password never leaves the hook");
  assert.ok(!all.includes("db.internal"), "host never leaves the hook");
  assert.deepEqual(Object.keys(await handle({ sdk: sdk(), config: cfg, client: fakeClient(3) })).sort(),
    ["core_ok", "core_required", "core_version", "engine", "engine_build", "engine_error", "engine_label", "engine_library", "engine_library_version", "engine_recipe", "installed", "ok", "required"]);
});

test("an unparsable option is reported without echoing it", async () => {
  const r = await handle({ sdk: sdk(), config: { engine: "timescale", timescale: "not json or url s3cret" } });
  assert.equal(r.ok, false); assert.ok(!JSON.stringify(r).includes("s3cret"));
});

test("a postgres:// option: host, user and database from the URL are redacted from a driver error", async () => {
  const s = sdk();
  const config = { engine: "timescale", timescale: "postgres://fdduser:s3cret-pw@db.internal:5432/fdddb" };
  const r = await handle({ sdk: s, config, client: fakeClient(3, "getaddrinfo ENOTFOUND db.internal for fdduser on fdddb") });
  assert.equal(r.ok, false);
  const all = JSON.stringify(r) + s.logs.join("\n");
  for (const v of ["db.internal", "fdduser", "fdddb", "s3cret-pw"]) assert.ok(!all.includes(v), `${v} never leaves the hook`);
});

test("#30: schema_version 6 but no fdd.schema_meta (core.sql core_version 5 never ran): not ok, core_ok false, remedy named", async () => {
  const s = sdk(), client = fakeClient(ts.SCHEMA_VERSION, null, true, null);
  const r = await handle({ sdk: s, config: cfg, client });
  assert.equal(r.ok, false);
  assert.equal(r.installed, ts.SCHEMA_VERSION);
  assert.equal(r.core_ok, false);
  assert.equal(r.core_version, 0);
  assert.equal(r.core_required, ts.CORE_VERSION);
  assert.match(r.error, /core_version 0/);
  assert.match(r.error, /core\.sql/);
  assert.equal(client.sql.at(-1), "ROLLBACK");
  assert.ok(client.sql.every((q) => !/^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)/i.test(q)), "only reads");
});

test("#30: fdd.schema_meta at an older core_version: not ok", async () => {
  const r = await handle({ sdk: sdk(), config: cfg, client: fakeClient(ts.SCHEMA_VERSION, null, true, 4) });
  assert.equal(r.ok, false); assert.equal(r.core_ok, false); assert.equal(r.core_version, 4);
  assert.match(r.error, /core_version 4 .*this release requires 5/);
});

test("nf#33: a Timescale install's schema / statusFields answer names Timescale and pg everywhere, DuckDB stays DuckDB", async () => {
  for (const config of [cfg, { timescale: cfg.timescale }, { engine: "auto", timescale: "postgres://u@db.internal/x" }]) {
    const f = eb.statusFields(loaded, config);
    assert.equal(f.engine, "timescale", JSON.stringify(Object.keys(config)));
    assert.equal(f.engine_label, "Timescale backend");
    assert.equal(f.engine_build, "Timescale backend");
    assert.equal(f.engine_library, "pg");
    assert.ok(!/duckdb/i.test(JSON.stringify({ ...f, engine_recipe: undefined })), "no DuckDB name on a Timescale install");
  }
  const r = await handle({ sdk: sdk(), config: cfg, client: fakeClient(ts.SCHEMA_VERSION) });
  assert.equal(r.ok, true);
  assert.deepEqual([r.engine, r.engine_label, r.engine_build, r.engine_library], ["timescale", "Timescale backend", "Timescale backend", "pg"]);
  const d = eb.statusFields(loaded, { engine: "duckdb", timescale: cfg.timescale });
  assert.deepEqual([d.engine, d.engine_build, d.engine_library, d.engine_library_version], ["duckdb", "DuckDB backend", "@duckdb/node-api", "2.0.1-r.1"]);
  assert.deepEqual(JSON.parse(JSON.stringify(eb.engineRecord("timescale"))), { id: "timescale", label: "Timescale backend", library: "pg", libraryVersion: "8.23.1" });
});

test("nf#33: the pinned engine libraries match nf-app/package.json", async () => {
  const { readFileSync } = await import("node:fs");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const [lib, ver] of Object.values(eb.LIBRARIES)) assert.equal(pkg.dependencies[lib], ver, lib);
});
