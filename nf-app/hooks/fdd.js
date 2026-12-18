// Open-FDD rule runner (ADR-014 slice 3). Scheduled NF hook, no point bindings.
//
// Each run, for every Haystack equip in NF's model layer:
//   1. bind rule roles to the equip's points (static/fdd.js — the exact code the FDD tab runs)
//   2. read the bound points' history from NF, resampled server side to the pack's grid
//      (GET /api/v1/point/data …&window=300s&method=AVERAGE) for the trailing window
//      (values are brought to the role's declared scale first: SI by unit, fraction 0-1, boolean 0/1; see siPlan)
//   3. run every runnable rule of the SQL pack (sql/fdd → rules/pack-*.json) in an
//      embedded engine: server-side Node DuckDB (@duckdb/node-api) over Parquet, or Timescale on the Timescale build.
//   4. write one result point per (site, equip, rule): automation layer (history) + model layer (all queued, then
//      flushed in batches at the end of the run: one UpdatePoints + one AddData call per chunk, see flushWrites)
//      (Haystack tags fault/ruleRef/equipRef/siteRef), value = fault % of covered time
//      (metric rules: their first declared output), trended every run.
//
// Result identity (site scoped): the uuid is derived from resultKey(equip) + rule id, where the key is the equip
// record's own NF uuid when it has one (stable across renames of the equip id or the site, and unique across sites),
// else "site:<siteRef>:<equip id>". Equip ids alone are NOT unique across sites. MIGRATION (5.0.0 -> 5.0.1): 5.0.0
// derived the uuid from "<equip id>:<rule id>" only, so those old result points are not reused and not touched; new
// points appear next to them. The operator can delete the old ones (application_id open-fdd, no siteRef-scoped name,
// no fddStatus attribute) once the new ones are trending. Nothing is deleted automatically.
//
// FAULT TIMELINE (5.0.3). fault_pct is a rolling number (one value per run over the trailing window): a fault that
// cleared an hour ago still shows a percentage, and it says nothing about WHEN. So every fault rule whose pack entry has
// a timeline_sql (68 of 77; see scripts/nf/build_sql_pack.py) also publishes a per-timestamp series on a SECOND result
// point per (equip, rule): markers point,his,fault_timeline (deliberately NOT `fdd`/`fault`, so the FDD results table
// and the old fault_pct lookups never see it), uuid = nameUuid("<resultKey>:<rule id>:timeline"), same ruleRef /
// equipRef / siteRef (+ equipUuid) attributes. Each sample is the rule's own confirmed flag at that history timestamp:
//   1 = confirmed fault, 0 = assessed and ok, NOT WRITTEN = not assessed (last sample, a gap longer than MAX_GAP_HOURS,
//   or a REQUIRED input of the rule missing at that timestamp). Unknown is never written as 0.
// Append-only: a run writes only samples newer than the point's attribute fddTimelineThrough (ISO, the newest sample
// written so far; advanced only after the AddData call that carried them succeeded), so nothing is written twice and
// NF is never asked to overwrite. The first run writes the whole trailing window. A rule without a timeline_sql
// (ratio / count / window-statistic rules) keeps only its per-run status sample.
// The fault_pct point, its uuid and its meaning are unchanged (FDD table, BACnet export, 5.0.1/5.0.2 readers).
//
// OCCUPANCY (5.0.3). A runnable rule that lists occupancy_status as OPTIONAL (VAV-1, ...) and has no bound occupancy_status point gets
// occupancy_status synthesized onto its history rows before the SQL runs, from the site's saved weekly occupancy calendar
// (OCC-CALENDAR in fdd.rule_config, the Overview editor; #1636), else the app option `schedule` (the same document as
// JSON), else the site's NF schedule (read only, static/schedule.js: a schedule that targets the site's occupancy
// point, holidays included), else the default calendar (Mon-Fri 07:00-17:00, Sat/Sun 09:00-13:00), in the site timezone: 1 = occupied, 0 = unoccupied (the SQL treats <= 0.05 as
// unoccupied). The source lands in the result attributes as fddOccSource = point | calendar | schedule | default
// (rules with occupancy_status REQUIRED, e.g. VAV-2, are untouched: no point, no run). The timescale engine writes the
// synthesized occupancy_status into its session history table after loading (engine.occupancy).
//
// Result contract (typed, unknown is never healthy):
//   fault rule   = pack output_columns contain fault_pct or fault_hours. Published value = fault_pct (unit %) else
//                  fault_hours (unit h). covered_hours null/0 -> fddStatus "not-assessed", NO numeric value written.
//                  Otherwise fddStatus "ok" (0) or "fault" (> 0) and fddCoverageHours. Always keeps the fault marker.
//   metric rule  = every other rule. Publishes its first declared output column (0 is a valid value), markers
//                  point,his,metric,fdd, unit = the column's SI unit (static/fdd.js FDD_METRIC_UNITS; #1775).
//   stale        = a previously published result point whose rule could not be refreshed this run (no history,
//                  roles missing, rule error): its record gets fddStatus "stale" + fddReason, no new value.
//   Every model record also carries fddLastRun (ISO). Any rule error makes the hook throw at the very end, after
//   everything else was written, so NF records the run as failed.
//   LOUD FAILURE (5.0.5, #1550). A run that had eligible equips (results published before, or rules runnable now) but
//   freshly assessed none of them (ok + fault = 0) also throws, never STATE_SUCCESS with nothing written. Each equip
//   that produced nothing says why, and stale results carry the same reason: "required roles missing" | "unit unusable" |
//   "no input data in window (newest sample at <ISO>)" | "rule error: ...". The log always has the engine, the data
//   window, the newest input sample (engine source and NF latest value) and eligible / evaluated / written / skipped /
//   stale counts (summary.eligible, .skipped, .stale_reasons, .source_freshness, .window, .failure).
//
// Nothing site-specific: sites, equips, points and units all come from NF.
// config (hook settings, all optional). NF stores these as app OPTIONS and passes them as ctx.config (scalars only:
// see lib/settings.js; a string value such as "24" or a JSON string for timescale is converted):
//   engine        "auto" | "duckdb" | "timescale"
//                 auto: Timescale when this is the Timescale build or the timescale option is set, otherwise DuckDB.
//                 sqlite and pglite were removed: naming either fails the run and names duckdb. There is no fallback and no WASM engine.
//                 On the DuckDB build, if @duckdb/node-api does not load, the run logs the error and does not run rules.
//                 With the option timescale set, duckdb reads the saved tuning (fdd.rule_config) from it like the timescale engine.
//   duckdbMemoryLimit  DuckDB memory cap, e.g. "96MB" on a 1 GB Pi (default: none); duckdbThreads  DuckDB threads (default: all cores). Engine duckdb only
//   timescale     the NF Timescale connection: JSON {"host","port","database","user","password"} or a postgres:// URL
//   windowHours   trailing window per run (default 24)
//   weather       false = web weather is OFF (#1552): weather points are ignored (they are stale leftovers), rules that read
//                 weather_service_air_temperature use the equip's own outside-air sensor when tagged, else skip with a reason (alias weatherEnabled)
//   timezone      IANA zone (e.g. America/Chicago) for the occupancy schedule when the model site has no tz (#1587)
//   equips        list of equip ids to limit a run to (default: every equip)
//   dryRun        true → compute and log, write nothing
//   bacnet        { enabled: true, firstInstance: 1000 } → fault count per equip as an AV on
//                 NF's BACnet server (off by default; see exportToBacnet)
const engineBuild = require('./lib/engine-build.js');
const { runFdd } = require('./lib/fdd-run.js');
const { freshnessAgeMinutes } = require('./lib/fdd-freshness.js');
const { loadShared, loadModel } = require('./lib/fdd-shared.js');
const { applyOatPolicy, siteOccupancy, siteZoneFraction, siteZoneBandFor, ZONE_FRACTION_ROLE } = require('./lib/fdd-oat-occ-zone.js');
const { loadRoleLimitOverrides, pickEngine } = require('./lib/fdd-engine-pick.js');
const { modelProblemOf, noFanBinding, FAN_BINDING_REASON } = require('./lib/fdd-report.js');
const {
  nameUuid, resultKey, resultUuid, sensorResultUuid, timelineUuid, timelineSamples,
  resultValue, equipmentResult, resultRecords, OFDD_RESULT_ATTRS,
} = require('./lib/fdd-results.js');
const { siPlan } = require('./lib/fdd-si.js');
const { epochGrid, buildInput, buildSensorInput } = require('./lib/fdd-input-build.js');
const { chunkBySize } = require('./lib/fdd-writes.js');
const { bacnetPlan } = require('./lib/fdd-bacnet.js');

/**
 * NF hook entry point; helpers are exported for tests. Extra arguments (pack, createEngine, now) pass through to
 * runFdd. A rule error does not stop the run (everything else is still written), but it must not look like a
 * success to NF: after the last write the hook throws with the per-status summary.
 */
async function hook({ sdk, config, ...rest }) {
  const summary = await runFdd({ sdk, config: config || {}, ...rest });
  if (summary && summary.ok === false && summary.error) {
    const err = new Error(summary.error);
    /** @type {any} */ (err).summary = summary;
    throw err;
  }
  const st = summary.status;
  if (summary.errors || summary.failure) {
    const fr = summary.source_freshness;
    const why = Object.entries(summary.stale_reasons).map(([k, n]) => `${k} x${n}`).join('; ');
    const skipped = Object.entries(summary.skipped.reduce((a, x) => ({ ...a, [x.kind]: (a[x.kind] || 0) + 1 }), {})).map(([k, n]) => `${k} x${n}`).join('; ');
    const err = new Error((summary.errors ? `open-fdd: ${summary.errors} error${summary.errors === 1 ? '' : 's'} during the run (see the log); ` : 'open-fdd: ')
      + (summary.failure ? `${summary.failure}; ` : '')
      + `ok ${st.ok}, fault ${st.fault}, not-assessed ${st['not-assessed'] + (summary.sensor_results['not-assessed'] || 0)}, stale ${st.stale + (summary.sensor_results.stale || 0)} (equipment ${st.stale}, sensor ${summary.sensor_results.stale || 0}); `
      + `eligible ${summary.eligible}, evaluated ${summary.equips}, written ${summary.written}, skipped ${summary.skipped.length}${skipped ? ` (${skipped})` : ''}`
      + `${why ? `; stale reasons: ${why}` : ''}; engine ${summary.engine}, window ${summary.window.from} .. ${summary.window.to}; `
      + `newest input sample ${fr.newest_sample || 'not read'}, NF latest value ${fr.nf_latest || 'none'}`);
    /** @type {any} */ (err).summary = summary;
    throw err;
  }
  return summary;
}
module.exports = Object.assign(hook, { freshnessAgeMinutes, epochGrid, loadShared, applyOatPolicy, siteOccupancy, siteZoneFraction, siteZoneBandFor, ZONE_FRACTION_ROLE, runFdd, loadRoleLimitOverrides, modelProblemOf, loadModel, pickEngine, duckdbLoadable: engineBuild.duckdbLoadable, nameUuid, resultKey, resultUuid, sensorResultUuid, timelineUuid, timelineSamples, buildInput, buildSensorInput, siPlan, resultValue, noFanBinding, FAN_BINDING_REASON, equipmentResult, resultRecords, OFDD_RESULT_ATTRS, bacnetPlan, chunkBySize });