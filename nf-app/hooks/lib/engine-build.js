"use strict";
/**
 * Which runtime build this install is. `static/engine-build.json` is the source copy (the DuckDB build).
 * `scripts/nf/build_app_dist.py` rewrites it, and the plugin HTML, for the Timescale recipe.
 * The visible badge is the resolved backend ("DuckDB backend" or "Timescale backend"), not the
 * install recipe. `libraryVersion` is for the status API and is not shown in the badge.
 */
const fs = require("fs");
const path = require("path");

const BUILD_FILE = path.join(__dirname, "..", "..", "static", "engine-build.json");
const LABELS = Object.freeze({ duckdb: "DuckDB backend", timescale: "Timescale backend" });

function readBuild() {
  try {
    const j = JSON.parse(fs.readFileSync(BUILD_FILE, "utf8"));
    if (j && (j.id === "duckdb" || j.id === "timescale")) return j;
  } catch (e) { /* missing file: the source default is the DuckDB build */ }
  return { id: "duckdb", label: LABELS.duckdb, library: "@duckdb/node-api", libraryVersion: "2.0.1-r.1" };
}

/** The npm package (and pinned version) each backend runs on (nf-app/package.json). */
const LIBRARIES = Object.freeze({ duckdb: ["@duckdb/node-api", "2.0.1-r.1"], timescale: ["pg", "8.23.1"] });

/**
 * nf#33: the build record of the engine that actually runs (`id` = the resolved engine). The install recipe's own
 * library and version are used when the recipe is that engine; otherwise the engine's pinned package. A Timescale site
 * pushed from the source tree (the DuckDB recipe) so reports "Timescale backend" / "pg", not the DuckDB recipe.
 * @param {string} id @returns {{ id: string, label: string, library: string, libraryVersion: string }}
 */
function engineRecord(id) {
  const rec = record();
  const want = id === "timescale" ? "timescale" : "duckdb";
  if (rec.id === want) return rec;
  const [library, libraryVersion] = LIBRARIES[want];
  return { id: want, label: LABELS[want], library, libraryVersion };
}

function record() {
  const j = readBuild();
  return {
    id: j.id,
    label: LABELS[j.id],
    library: j.library || (j.id === "timescale" ? "pg" : "@duckdb/node-api"),
    libraryVersion: j.libraryVersion || (j.id === "timescale" ? "8.23.1" : "2.0.1-r.1"),
  };
}

/** The sentence the UI, the log and the status API show. No engine is substituted. */
function duckdbLoadError(reason) {
  const why = String(reason || "module did not load").replace(/\s+/g, " ").trim();
  return `DuckDB engine failed to load: ${why}. Reinstall the DuckDB backend or switch to the Timescale backend.`;
}

/**
 * The engine this config will run. Matches pickEngine's auto rule: Timescale when the name is
 * timescale, or when auto and this install is the Timescale recipe or the timescale option is set.
 * An explicit duckdb stays DuckDB. sqlite and pglite are not resolved here (the caller rejects them).
 * @param {any} [config]
 * @param {string} [buildId]
 * @returns {"duckdb"|"timescale"}
 */
function resolvedEngineId(config, buildId) {
  const raw = config && typeof config === "object" ? config : {};
  const name = String(raw.engine == null || String(raw.engine).trim() === "" ? "auto" : raw.engine).trim().toLowerCase();
  const build = buildId || record().id;
  let timescaleOn = false;
  try {
    const settings = require("./settings.js");
    timescaleOn = !!settings.parseTimescale(raw.timescale);
  } catch (e) {
    timescaleOn = !!raw.timescale;
  }
  if (name === "timescale" || (name === "auto" && (build === "timescale" || timescaleOn))) return "timescale";
  return "duckdb";
}

function retiredEngineError(name) {
  return `engine "${name}" was removed in 5.0.22. Set the app option engine to "duckdb" (single site) or "timescale".`;
}

function duckdbLoadable() {
  try {
    require("@duckdb/node-api");
    return { ok: true, reason: "" };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || String(e) };
  }
}

/** `hasDuckdb` is duckdbLoadable, `() => true/false` (older tests), or `() => ({ ok, reason })`. */
function describeLoad(hasDuckdb) {
  const fn = hasDuckdb || duckdbLoadable;
  let probe;
  try { probe = fn(); } catch (e) { return { ok: false, reason: (e && e.message) || String(e) }; }
  if (probe && typeof probe === "object") {
    return { ok: !!probe.ok, reason: probe.reason || (probe.ok ? "" : "module did not load") };
  }
  return probe ? { ok: true, reason: "" } : { ok: false, reason: "module did not load" };
}

/**
 * Status-API fields. `engine`, `engine_label`, `engine_build` and `engine_library` all describe the resolved backend
 * (what runs and what the header shows; nf#33: a Timescale install pushed from the source tree is "Timescale backend" /
 * "pg", never the DuckDB recipe). `engine_recipe` is the install recipe id of static/engine-build.json, for diagnosis only.
 * A DuckDB package that does not load sets `engine_error`.
 */
function statusFields(load, config) {
  const rec = record();
  const id = resolvedEngineId(config, rec.id);
  let engine_error = null;
  if (rec.id === "duckdb" || id === "duckdb") {
    const probe = describeLoad(load);
    if (!probe.ok) engine_error = duckdbLoadError(probe.reason);
  }
  const run = engineRecord(id);
  return {
    engine: id,
    engine_label: LABELS[id],
    engine_build: run.label,
    engine_library: run.library,
    engine_library_version: run.libraryVersion,
    engine_recipe: rec.id,
    engine_error,
  };
}

module.exports = {
  LABELS, LIBRARIES, BUILD_FILE, readBuild, record, engineRecord, duckdbLoadError, retiredEngineError, duckdbLoadable, describeLoad,
  resolvedEngineId, statusFields,
};
