'use strict';
// Read-only schema probe (5.0.13, #1585): which openfdd schema_version does the Timescale database behind the app
// option "timescale" have, and does it meet what this release needs?
//
//   POST /api/v1/apps/open-fdd/hooks/schema            (no args)
//   GET  /api/v1/apps/open-fdd/hooks/schema/runs?include_results=true     -> {ok, installed, required}
//
// Why it is a hook: the database is usually on the NF host's loopback, so the installer workstation (nf_app_sync.py
// install / doctor) can neither reach it nor needs a PostgreSQL client. The hook already runs next to the database with
// the app's own option, so the check happens there and only the schema fields leave NF.
//
// READ ONLY, enforced by the database: BEGIN TRANSACTION READ ONLY ... ROLLBACK. It never installs or upgrades a schema.
// It returns { ok, installed, required, core_ok, core_version, core_required, core_shape, point_legacy, point_modern,
// config_legacy, config_modern } (core_ok = core tables exist and fdd.schema_meta is at least core_required;
// core_shape is legacy, modern, mixed or empty). ok is false when the core migration is behind, or when rows are
// mixed and core_version is still below core_required, so core.sql is not applied over data it would refuse. Never a
// host, user, password or connection string; a failure carries the error text with the connection redacted.
//
// It also returns `settings`, the display settings the page needs and a viewer with no login cannot read from NF's app
// list (which holds the database connection): time zone, weather switch, single-feeder switch, whether Timescale is set
// (yes / no), and the occupancy calendar: the `schedule` option and each site's saved calendar. See
// publicSettings: only checked values of named options leave NF.
const settings = require('./lib/settings.js');
const ts = require('./lib/timescale.js');
const engineBuild = require('./lib/engine-build.js');
const occupancy = require('../static/occupancy.js');
const calendarFile = require('./lib/calendar-store.js');

/** The display options a viewer with no login gets. Each is checked first, so text put in the wrong option never leaves NF. */
function publicSettings(/** @type {any} */ config) {
  /** @type {Record<string, any>} */
  const out = {
    timescale: config.timescale != null && String(config.timescale).trim() !== '',
    engine: engineBuild.resolvedEngineId(config, engineBuild.record().id),
  };
  for (const name of ['weather', 'weatherEnabled', 'assumeSingleFeeder']) {
    if (/^(true|false|1|0|yes|no|on|off)$/i.test(String(config[name] ?? ''))) out[name] = String(config[name]);
  }
  try { if (config.timezone) out.timezone = new Intl.DateTimeFormat('en-US', { timeZone: String(config.timezone) }).resolvedOptions().timeZone; } catch (e) { /* not a zone */ }
  try {
    const calendar = settings.parseSchedule(config.schedule, occupancy.normalizeCalendar);
    if (calendar) out.schedule = JSON.stringify(calendar);
  } catch (e) { /* not a calendar: the fdd hook logs why */ }
  return out;
}

const bySite = (/** @type {any[]} */ rows) => Object.fromEntries(rows.filter((r) => r.parameters && r.parameters.calendar).map((r) => [r.site_id, r.parameters.calendar]));

/** Saved occupancy calendars, { site: calendar }. Best effort: the probe must answer even when the table is missing. */
async function savedCalendars(/** @type {any} */ client) {
  await client.query('SAVEPOINT calendars');
  try {
    const rows = await ts.activeRuleConfigs(client, { ruleId: occupancy.RULE_ID });
    return bySite(rows);
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT calendars');
    return {};
  }
}

/**
 * @param {{ sdk?: any, config?: any, client?: any, loadDuckdb?: Function }} p
 * client = an already connected pg client (tests). loadDuckdb stubs the native package probe.
 */
async function handle({ sdk, config: rawConfig = {}, client: given, loadDuckdb }) {
  const log = (/** @type {string} */ m) => (sdk && sdk.logEvent ? sdk.logEvent(m) : console.log(m));
  const config = settings.normalizeConfig(rawConfig);
  const shown = publicSettings(config);
  const store = calendarFile.storeOf(config);
  if (store) { try { shown.calendars = bySite(await store.activeRuleConfigs(null)); } catch (e) { /* the fdd hook logs why */ } }
  const done = (/** @type {any} */ result) => {
    const fields = engineBuild.statusFields(loadDuckdb, config);
    const out = { ...result, ...fields, settings: shown };
    if (fields.engine_error && !out.error) out.error = fields.engine_error;
    if (fields.engine_error) out.ok = false;
    log(JSON.stringify(out));
    return out;
  };
  const engine = String(config.engine || 'auto').toLowerCase();
  if (engine === 'sqlite' || engine === 'pglite') {
    return done({ ok: false, required: ts.SCHEMA_VERSION, error: engineBuild.retiredEngineError(engine) });
  }
  let conn = null;
  try { conn = settings.parseTimescale(config.timescale); } catch (e) {
    return done({ ok: false, required: ts.SCHEMA_VERSION, error: 'the app option "timescale" is not a usable connection (value not shown)' });
  }
  if (!conn && engine !== 'timescale') {
    return done({ ok: true, skipped: true, reason: 'timescale not selected', required: ts.SCHEMA_VERSION });
  }
  if (!conn && !given) return done({ ok: false, required: ts.SCHEMA_VERSION, error: 'engine "timescale" but the app option "timescale" is not set' });
  let client = given;
  try {
    if (!client) client = await ts.connect(conn);
    await client.query('BEGIN TRANSACTION READ ONLY');
    let installed;
    let coreOk = false;
    try {
      installed = await ts.schemaVersion(client);
      const tablesOk = installed >= ts.SCHEMA_VERSION && await ts.coreOk(client);
      const status = await ts.coreMigrationStatus(client);
      const coreRequired = ts.CORE_VERSION;
      const cv = status.core_version;
      const blocked = status.shape === 'mixed' && !(cv != null && cv >= coreRequired);
      const coreBehind = tablesOk && (cv == null || cv < coreRequired);
      coreOk = tablesOk && !coreBehind;
      const reportedCv = cv != null ? cv : (status.shape !== 'mixed' && tablesOk ? 0 : null);
      /** @type {any} */
      const body = {
        ok: tablesOk && coreOk && !blocked,
        installed, required: ts.SCHEMA_VERSION, core_ok: coreOk, core_required: coreRequired,
        core_version: reportedCv, core_shape: status.shape,
        point_legacy: status.point_legacy, point_modern: status.point_modern,
        config_legacy: status.config_legacy, config_modern: status.config_modern,
      };
      if (coreOk) shown.calendars = await savedCalendars(client);
      if (coreBehind && !blocked) {
        body.error = `Timescale schema version ${installed} is current, but fdd.schema_meta core_version is ${reportedCv ?? 'missing'} (0 = table missing); this release requires ${coreRequired}. Run nf-app/timescale/core.sql, adapter_nf.sql and install.sql as installer/owner`;
      }
      return done(body);
    } finally { await client.query('ROLLBACK'); }
  } catch (e) {
    let text = settings.redact((e && e.message) || e, conn);
    for (const v of endpointParts(conn)) {     // a driver error may name the endpoint
      if (v && String(v).length > 2) text = text.split(String(v)).join('***');
    }
    return done({ ok: false, required: ts.SCHEMA_VERSION, error: text });
  } finally {
    if (client && !given) { try { await client.end(); } catch (_) { /* nothing to report */ } }
  }
}

/** Host, user and database of a connection, from its fields or its postgres:// URL (for redacting driver errors). */
function endpointParts(/** @type {any} */ conn) {
  if (!conn) return [];
  const out = [conn.host, conn.user, conn.database].filter(Boolean);
  if (conn.connectionString) {
    try {
      const u = new URL(conn.connectionString);
      out.push(u.hostname, u.username, u.pathname.replace(/^\//, ""));
    } catch { /* not a URL */ }
  }
  return out.filter(Boolean).map(String).sort((x, y) => y.length - x.length);
}

/** NF hook entry point; handle exported for tests. */
const hook = async (/** @type {any} */ ctx) => handle({ sdk: ctx.sdk, config: ctx.config || {} });
module.exports = Object.assign(hook, { handle });
