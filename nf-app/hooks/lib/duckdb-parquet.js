"use strict";
/**
 * Parquet history for the NF plugin's Node DuckDB engine (@duckdb/node-api).
 *
 * Open-FDD does not run a Python DuckDB process. This module is the on-disk store the hook
 * reads and writes through the warm in-process connection. Layout (openfdd.parquet.v1):
 *
 *   <root>/samples/point_id=<id>/date=<YYYY-MM-DD>/part-<batch>.parquet
 *   <root>/checkpoint.json    per raw point id: min_ms, max_ms (written after the file rename)
 *   <root>/layout.json        { format, layout_version }
 *   <root>/tmp/               DuckDB spill, capped (not the history)
 *
 * Hive columns are point_id and date (UTC). File columns: ts_ms, value, value_text, site_id,
 * equipment_id, role, kind (history|sensor|weather), unit, batch_id. A point id that is not a
 * safe path segment is stored as p-<sha256 32 hex>. Dedupe key is (kind, point_id, ts_ms);
 * the greatest batch_id wins. The window is read from Parquet ONCE per load into TEMP tables (openfdd_window, history,
 * weather, sensor_history); every rule and timeline query reads those tables, not the files (nf-open-fdd#6: as views,
 * each of ~170 queries per equipment re-read, de-duplicated and pivoted every Parquet file).
 * retentionDays 0 keeps every date; the default is 90.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { NO_TIMER } = require("./phase-timer");

const FORMAT = "openfdd.parquet.v1";
const LAYOUT_VERSION = 1;
const PARQUET_TABLES = new Set(["history", "weather", "sensor_history"]);

function sqlStr(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function sqlDouble(value) {
  if (value == null || Number.isNaN(value)) return "NULL";
  if (value === Infinity) return "CAST('Infinity' AS DOUBLE)";
  if (value === -Infinity) return "CAST('-Infinity' AS DOUBLE)";
  if (!Number.isFinite(value)) return "NULL";
  return String(value);
}

function pointIdFor(pointId) {
  const text = String(pointId);
  if (/^[A-Za-z0-9._:~-]{1,200}$/.test(text)) return text;
  return "p-" + crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function retentionOf(cfg) {
  if (cfg.retentionDays == null || cfg.retentionDays === "") return 90;
  const days = Number(cfg.retentionDays);
  if (!Number.isFinite(days) || days < 0) throw new Error("parquetRetentionDays must be a number >= 0 (0 keeps every date)");
  return days;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return null; }
}

function writeJson(file, value) {
  const tmp = file + ".partial";
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function checkpointPath(root) { return path.join(root, "checkpoint.json"); }

function loadCheckpoint(root) {
  const doc = readJson(checkpointPath(root));
  return doc && doc.points ? doc : { points: {} };
}

function saveCheckpoint(root, doc) { writeJson(checkpointPath(root), doc); }

function ensureLayout(root) {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, "layout.json");
  if (!fs.existsSync(file)) writeJson(file, { format: FORMAT, layout_version: LAYOUT_VERSION });
}

function parquetFiles(root) {
  const out = [];
  const samples = path.join(root, "samples");
  if (!fs.existsSync(samples)) return out;
  for (const point of fs.readdirSync(samples)) {
    const pointDir = path.join(samples, point);
    if (!point.startsWith("point_id=") || !fs.statSync(pointDir).isDirectory()) continue;
    for (const date of fs.readdirSync(pointDir)) {
      const dateDir = path.join(pointDir, date);
      if (!date.startsWith("date=") || !fs.statSync(dateDir).isDirectory()) continue;
      for (const name of fs.readdirSync(dateDir)) {
        if (name.endsWith(".parquet")) out.push(path.join(dateDir, name));
      }
    }
  }
  return out;
}

/** First UTC date (YYYY-MM-DD) kept by a `days` retention at `nowMs` (epoch ms; the wall clock by default). */
function retentionCutoffDay(days, nowMs = Date.now()) {
  const cutoff = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  cutoff.setUTCHours(0, 0, 0, 0);
  cutoff.setUTCDate(cutoff.getUTCDate() - days);
  return cutoff.toISOString().slice(0, 10);
}

function enforceRetention(root, days, nowMs = Date.now()) {
  if (!(days > 0)) return 0;
  const cutoffDay = retentionCutoffDay(days, nowMs);
  const samples = path.join(root, "samples");
  if (!fs.existsSync(samples)) return 0;
  let removed = 0;
  for (const point of fs.readdirSync(samples)) {
    const pointDir = path.join(samples, point);
    if (!point.startsWith("point_id=") || !fs.statSync(pointDir).isDirectory()) continue;
    for (const date of fs.readdirSync(pointDir)) {
      const dateDir = path.join(pointDir, date);
      if (!date.startsWith("date=") || !fs.statSync(dateDir).isDirectory()) continue;
      if (date.slice(5) < cutoffDay) {
        fs.rmSync(dateDir, { recursive: true, force: true });
        removed++;
      }
    }
    if (fs.existsSync(pointDir) && fs.readdirSync(pointDir).length === 0) fs.rmdirSync(pointDir);
  }
  if (removed) {
    const doc = loadCheckpoint(root);
    for (const id of Object.keys(doc.points)) {
      const hive = "point_id=" + pointIdFor(id);
      const dir = path.join(samples, hive);
      if (!fs.existsSync(dir)) delete doc.points[id];
    }
    saveCheckpoint(root, doc);
  }
  return removed;
}

function pushSample(out, rawId, ts, raw, siteId, equipmentId, role, kind, unit, keepNull) {
  // keepNull: a derived role the run found UNKNOWN at this timestamp is stored as an explicit NULL, so the newer row replaces a value an earlier run wrote
  if (raw === undefined || raw === null || (typeof raw === "number" && Number.isNaN(raw))) { if (!(keepNull && raw === null)) return; }
  const tsMs = Number(ts);
  if (!Number.isFinite(tsMs)) return;
  const text = typeof raw === "string";
  out.push({
    raw_id: String(rawId),
    point_id: pointIdFor(rawId),
    date: utcDate(tsMs),
    ts_ms: tsMs,
    value: text || raw === null ? null : Number(raw),
    value_text: text ? raw : null,
    site_id: siteId || "",
    equipment_id: equipmentId || "",
    role: String(role),
    kind,
    unit: unit || "",
  });
}

// roles the hook derives (not points): unknown is written as NULL, never left out (see pushSample)
const DERIVED_ROLES = new Set(["zone_satisfied_fraction"]);

function samplesFromInput(input) {
  const out = [];
  const ids = input.pointIds || {};
  const site = input.siteId || "";
  const textCols = new Set((input.historyColumns || []).filter((c) => c.type === "text").map((c) => c.name));
  const asStored = (role, raw) => (textCols.has(role) && raw != null && typeof raw !== "string" ? String(raw) : raw);
  for (const row of input.history || []) {
    const equipmentId = row.equipment_id || input.equipId || "";
    for (const [role, raw] of Object.entries(row)) {
      if (role === "equipment_id" || role === "ts" || role === "timestamp_utc") continue;
      pushSample(out, ids[role] || `${equipmentId}~${role}`, row.ts, asStored(role, raw), site, equipmentId, role, "history", "", DERIVED_ROLES.has(role));
    }
  }
  for (const row of input.weather || []) {
    for (const [role, raw] of Object.entries(row)) {
      if (role === "ts" || role === "timestamp_utc") continue;
      pushSample(out, ids[role] || `weather~${role}`, row.ts, raw, site, "", role, "weather", "");
    }
  }
  for (const row of input.sensorHistory || []) {
    if (!row.series_id) continue;
    pushSample(out, row.series_id, row.ts, row.value, site, row.equipment_id || input.equipId || "", row.sensor_role || "", "sensor", row.unit || "");
  }
  return out;
}

let writeChain = Promise.resolve();
function locked(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(() => {}, () => {});
  return run;
}

async function insertBatch(conn, rows, batchId) {
  await conn.run(`CREATE OR REPLACE TEMP TABLE openfdd_batch (
    point_id VARCHAR, date VARCHAR, ts_ms DOUBLE, value DOUBLE, value_text VARCHAR,
    site_id VARCHAR, equipment_id VARCHAR, role VARCHAR, kind VARCHAR, unit VARCHAR, batch_id VARCHAR)`);
  for (let i = 0; i < rows.length; i += 80) {
    const values = rows.slice(i, i + 80).map((r) => `(${[
      sqlStr(r.point_id), sqlStr(r.date), sqlDouble(r.ts_ms), sqlDouble(r.value),
      r.value_text == null ? "NULL" : sqlStr(r.value_text), sqlStr(r.site_id), sqlStr(r.equipment_id),
      sqlStr(r.role), sqlStr(r.kind), sqlStr(r.unit), sqlStr(batchId),
    ].join(", ")})`).join(", ");
    await conn.run(`INSERT INTO openfdd_batch VALUES ${values}`);
  }
}

async function flushSamples(conn, root, rows, ph = NO_TIMER) {
  if (!rows.length) return 0;
  const batchId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  await ph.run("parquet.write.batch", () => insertBatch(conn, rows, batchId), { detail: `${rows.length} rows` });
  const seen = new Set();
  for (const row of rows) seen.add(row.point_id + "\0" + row.date);
  const files = ph.begin("parquet.write.files", { detail: `${seen.size} files` });
  try {
  for (const key of seen) {
    const [pointId, date] = key.split("\0");
    const dir = path.join(root, "samples", `point_id=${pointId}`, `date=${date}`);
    fs.mkdirSync(dir, { recursive: true });
    const finalPath = path.join(dir, `part-${batchId}.parquet`);
    const partial = finalPath + ".partial";
    await conn.run(`COPY (
      SELECT CAST(ts_ms AS BIGINT) AS ts_ms, value, value_text, site_id, equipment_id, role, kind, unit, batch_id
      FROM openfdd_batch
      WHERE point_id = ${sqlStr(pointId)} AND date = ${sqlStr(date)}
    ) TO ${sqlStr(partial)} (FORMAT parquet, COMPRESSION zstd)`);
    fs.renameSync(partial, finalPath);
  }
  } catch (e) { files.fail(e); throw e; }
  files.end();
  ph.run("parquet.write.checkpoint", () => {
    const doc = loadCheckpoint(root);
    for (const row of rows) {
      const rec = doc.points[row.raw_id] || { min_ms: row.ts_ms, max_ms: row.ts_ms };
      rec.min_ms = Math.min(rec.min_ms, row.ts_ms);
      rec.max_ms = Math.max(rec.max_ms, row.ts_ms);
      doc.points[row.raw_id] = rec;
    }
    saveCheckpoint(root, doc);
  });
  return rows.length;
}

/** A warm connection from an older build may still hold these names as TEMP VIEWs; a TABLE cannot replace a VIEW. */
const INPUT_TABLES = ["openfdd_window", "history", "weather", "sensor_history"];
async function dropOldInputViews(conn) {
  const names = INPUT_TABLES.map(sqlStr).join(", ");
  const r = await conn.runAndReadAll(`SELECT view_name FROM duckdb_views() WHERE temporary AND view_name IN (${names})`);
  for (const [name] of r.getRows()) await conn.run(`DROP VIEW IF EXISTS ${String(name)}`);
}

/** SQL predicate on (site_id, equipment_id). Two sites on one box may share an equipment id (both have AHU-1). A load
 *  with no site id keeps the old equipment-only key: samples written without a site carry site_id '' and stay readable. */
function equipKey(siteId, equipmentIds) {
  const eq = `equipment_id IN (${equipmentIds.map(sqlStr).join(", ")})`;
  return siteId ? `(site_id = ${sqlStr(siteId)} AND ${eq})` : eq;
}

async function viewWindow(conn, root, fromMs, toMs, ph = NO_TIMER, equipmentIds = null, siteId = "") {
  await dropOldInputViews(conn);
  const files = ph.run("parquet.list_files", () => parquetFiles(root));
  if (!files.length) {
    await conn.run(`CREATE OR REPLACE TEMP TABLE openfdd_window AS
      SELECT * FROM (SELECT
        NULL::VARCHAR AS point_id, NULL::VARCHAR AS date, NULL::BIGINT AS ts_ms,
        NULL::DOUBLE AS value, NULL::VARCHAR AS value_text, NULL::VARCHAR AS site_id,
        NULL::VARCHAR AS equipment_id, NULL::VARCHAR AS role, NULL::VARCHAR AS kind,
        NULL::VARCHAR AS unit, NULL::VARCHAR AS batch_id) WHERE false`);
    return;
  }
  const d0 = utcDate(fromMs);
  const d1 = utcDate(toMs > fromMs ? toMs - 1 : fromMs);
  const glob = path.join(root, "samples", "**", "*.parquet");
  // only this load's equipment (plus weather): the table then holds one equipment's window, not the whole site's.
  // Weather rows (equipment '') key on site: with a site id, its own rows plus site-less ones (site_id '', the fallback
  // viewWeather uses only when the site has none); with no site id, every weather row, as before.
  const weatherKey = siteId ? `kind = 'weather' AND site_id IN (${sqlStr(siteId)}, '')` : "kind = 'weather'";
  const equipFilter = equipmentIds && equipmentIds.length
    ? ` AND (${weatherKey} OR ${equipKey(siteId, equipmentIds)})`
    : "";
  // The newest batch wins per (kind, site, point, role, ts). An arg_max aggregate on purpose, not row_number() OVER (...) = 1:
  // on DuckDB 2.0.1 that window over read_parquet silently dropped rows when the scan ran on several threads (core #1973),
  // and the engine runs uncapped. The struct keeps an explicit NULL value (a derived role found unknown) from losing to an
  // older row. COALESCE(batch_id, ''): arg_max ignores rows whose order key is NULL, so a key whose only row has no batch_id
  // would come back NULL; '' sorts below every real batch id (VARCHAR) and keeps its columns.
  await conn.run(`CREATE OR REPLACE TEMP TABLE openfdd_window AS
    SELECT point_id, r.date AS date, ts_ms, r.value AS value, r.value_text AS value_text, site_id,
      r.equipment_id AS equipment_id, role, kind, r.unit AS unit, r.batch_id AS batch_id
    FROM (
      SELECT kind, site_id, point_id, role, ts_ms,
        arg_max(struct_pack(date := date, value := value, value_text := value_text,
          equipment_id := equipment_id, unit := unit, batch_id := batch_id), COALESCE(batch_id, '')) AS r
      FROM read_parquet(${sqlStr(glob)}, hive_partitioning = true, union_by_name = true)
      WHERE CAST(date AS VARCHAR) >= ${sqlStr(d0)} AND CAST(date AS VARCHAR) <= ${sqlStr(d1)}
        AND ts_ms >= ${Math.trunc(fromMs)} AND ts_ms < ${Math.trunc(toMs)}
      GROUP BY kind, site_id, point_id, role, ts_ms
    ) q
    WHERE true${equipFilter}`);
}

async function viewHistory(conn, columns, equipmentIds, quoteId, siteId = "") {
  const roles = columns.filter((c) => c.name !== "equipment_id" && c.name !== "timestamp_utc");
  const aggs = roles.map((col) => {
    const src = col.type === "text" ? "value_text" : "value";
    return `max(CASE WHEN role = ${sqlStr(col.name)} THEN ${src} END) AS ${quoteId(col.name)}`;
  });
  const where = equipmentIds.length
    ? `kind = 'history' AND ${equipKey(siteId, equipmentIds)}`
    : "kind = 'history' AND false";
  await conn.run(`CREATE OR REPLACE TEMP TABLE history AS
    SELECT equipment_id, CAST(to_timestamp(ts_ms / 1000.0) AS TIMESTAMPTZ) AS timestamp_utc${aggs.length ? ",\n" + aggs.join(",\n") : ""}
    FROM openfdd_window WHERE ${where}
    GROUP BY equipment_id, ts_ms`);
}

async function viewWeather(conn, columns, quoteId, siteId = "") {
  const roles = columns.filter((c) => c.name !== "timestamp_utc").map((c) => c.name);
  const names = roles.length ? roles : [
    "outdoor_air_intake_temperature",
    "weather_service_air_temperature",
    "weather_service_air_dew_point_temperature",
  ];
  const aggs = names.map((name) => `max(CASE WHEN role = ${sqlStr(name)} THEN value END) AS ${quoteId(name)}`);
  // a site's own weather first; site-less rows (written when no site id was known) only when the site has none
  const where = siteId
    ? `kind = 'weather' AND (site_id = ${sqlStr(siteId)} OR (site_id = '' AND NOT EXISTS (
         SELECT 1 FROM openfdd_window WHERE kind = 'weather' AND site_id = ${sqlStr(siteId)})))`
    : "kind = 'weather'";
  await conn.run(`CREATE OR REPLACE TEMP TABLE weather AS
    SELECT CAST(to_timestamp(ts_ms / 1000.0) AS TIMESTAMPTZ) AS timestamp_utc, ${aggs.join(", ")}
    FROM openfdd_window WHERE ${where}
    GROUP BY ts_ms`);
}

async function viewSensor(conn, equipmentIds, siteId = "") {
  const where = equipmentIds.length
    ? `kind = 'sensor' AND ${equipKey(siteId, equipmentIds)}`
    : "kind = 'sensor' AND false";
  await conn.run(`CREATE OR REPLACE TEMP TABLE sensor_history AS
    SELECT equipment_id, point_id AS series_id, role AS sensor_role, unit,
           CAST(to_timestamp(ts_ms / 1000.0) AS TIMESTAMPTZ) AS timestamp_utc, value
    FROM openfdd_window WHERE ${where}`);
}

async function scratch(conn, api, name, spec, rows, helpers) {
  const { quoteId, cellValue, DUCK_TYPE } = helpers;
  await conn.run(`CREATE OR REPLACE TEMP TABLE ${quoteId(name)} (${spec.map((c) => `${quoteId(c.name)} ${DUCK_TYPE[c.type]}`).join(", ")})`);
  if (!rows.length) return;
  const app = await conn.createAppender(name, "main", "temp");
  try {
    for (const row of rows) {
      for (const col of spec) {
        const value = cellValue(row, col);
        if (value === null) app.appendNull();
        else if (col.type === "timestamp") app.appendTimestampTZ(new api.DuckDBTimestampTZValue(BigInt(Math.round(Number(value) * 1000))));
        else if (col.type === "text") app.appendVarchar(value);
        else app.appendDouble(value);
      }
      app.endRow();
    }
    app.flushSync();
  } finally { app.closeSync(); }
}

async function scalar(conn, sql) {
  const rows = (await conn.runAndReadAll(sql)).getRowObjectsJS();
  const value = rows[0] && Object.values(rows[0])[0];
  return typeof value === "bigint" ? Number(value) : Number(value || 0);
}

/**
 * Append this run's samples, then build the window views and the small scratch tables.
 * Returns history rows plus sensor rows visible in the window (0 when both are empty).
 */
async function loadWindow(conn, api, pack, input, cfg, helpers) {
  const ph = cfg.phase || NO_TIMER;   // optional phase timer from the fdd hook (diagnostics only)
  const root = String(cfg.parquetDir);
  const days = retentionOf(cfg);
  const samples = ph.run("parquet.samples", () => samplesFromInput(input));
  // the write lock is process-wide: a run that never releases it makes every later run wait here
  const wait = ph.begin("parquet.lock_wait", { always: true });   // the prime stall suspect: always name it
  await ph.run("parquet.sync", () => locked(async () => {
    wait.end();
    ph.run("parquet.layout", () => ensureLayout(root));
    ph.run("parquet.prune", () => enforceRetention(root, days, cfg.nowMs), { detail: `${days} days` });
    await flushSamples(conn, root, samples, ph);
  }));
  const fromMs = Number(input.window && input.window.from);
  const toMs = Number(input.window && input.window.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw new Error("duckdb parquet load needs input.window {from, to} epoch ms");
  const equipmentIds = [];
  const seenEquip = new Set();
  for (const row of input.history || []) {
    const id = row.equipment_id || input.equipId;
    if (id && !seenEquip.has(id)) { seenEquip.add(id); equipmentIds.push(String(id)); }
  }
  if (!equipmentIds.length && input.equipId) equipmentIds.push(String(input.equipId));
  const siteId = input.siteId ? String(input.siteId) : "";   // "" (no site known): equipment-only key, as before
  await ph.run("parquet.view.window", () => viewWindow(conn, root, fromMs, toMs, ph, equipmentIds, siteId));
  const cols = helpers.tableColumns(pack, input);
  await ph.run("parquet.view.history", () => viewHistory(conn, cols.history || [], equipmentIds, helpers.quoteId, siteId));
  await ph.run("parquet.view.weather", () => viewWeather(conn, cols.weather || [], helpers.quoteId, siteId));
  await ph.run("parquet.view.sensor", () => viewSensor(conn, equipmentIds, siteId));
  await ph.run("parquet.scratch", async () => {
    for (const [table, spec] of Object.entries(cols)) {
      if (PARQUET_TABLES.has(table)) continue;
      await scratch(conn, api, table, spec, input[helpers.TABLE_INPUT_KEY[table]] || [], helpers);
    }
  });
  const historyRows = await ph.run("parquet.count", () => scalar(conn, "SELECT count(*) FROM history"));
  const sensorRows = await scalar(conn, "SELECT count(*) FROM sensor_history");
  return historyRows + sensorRows;
}

function coverage(root, pointIds) {
  const points = loadCheckpoint(root).points;
  const out = {};
  for (const id of pointIds || []) {
    const rec = points[String(id)];
    out[String(id)] = rec ? { min_ms: Number(rec.min_ms), max_ms: Number(rec.max_ms) } : null;
  }
  return out;
}

function epochMs(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value > 1e12 ? value : value * 1000;
  if (typeof value === "bigint") return Number(value) / 1000;
  if (typeof value === "object" && value.micros != null) return Number(value.micros) / 1000;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

async function windowHistory(conn, equipmentId, duckRows) {
  const rows = duckRows(await conn.runAndReadAll(`SELECT * FROM history WHERE equipment_id = ${sqlStr(equipmentId)}`));
  return rows.map((row) => ({ ...row, ts: epochMs(row.timestamp_utc) }));
}

async function windowWeather(conn, duckRows) {
  const rows = duckRows(await conn.runAndReadAll("SELECT * FROM weather ORDER BY timestamp_utc"));
  return rows.map((row) => ({ ...row, ts: epochMs(row.timestamp_utc) }));
}

async function explain(conn, sql) {
  const reader = await conn.runAndReadAll("EXPLAIN " + (sql || "SELECT count(*) FROM history"));
  return reader.getRowObjectsJS().map((row) => Object.values(row).join(" ")).join("\n");
}

module.exports = { samplesFromInput, loadWindow, coverage, windowHistory, windowWeather, explain, FORMAT, pointIdFor, parquetFiles, enforceRetention, retentionCutoffDay };
