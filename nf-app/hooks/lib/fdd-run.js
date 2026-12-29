const fs = require('fs');
const settings = require('./settings.js');
const engineBuild = require('./engine-build.js');
const { createPhaseTimer } = require('./phase-timer.js');
const faultCorrelation = require('./fault-correlation.js');
const occupancyLib = require('../../static/occupancy.js');
const {
  loadShared, loadPack, loadModel, fetchHistory, errText, tsMs, isoOrNull,
} = require('./fdd-shared.js');
const { freshnessAgeMinutes, newestLatest, newestOfHistory, maxOrNull } = require('./fdd-freshness.js');
const { siPlan } = require('./fdd-si.js');
const {
  roleInputs, preferUsablePoints, conversionsOf, buildInput, buildSensorInput, siteInputPoint, inputPointForSite, oatMeteoTuningForEquip,
} = require('./fdd-input-build.js');
const {
  resultKey, resultUuid, sensorResultUuid, timelineUuid, timelineSamples, timelineRecords,
  resultValue, equipmentResult, resultRecords,
} = require('./fdd-results.js');
const { noFanBinding, FAN_BINDING_REASON, windowContents, noCoveredTimeReason, runProofGateOn, modelProblemOf, runReport } = require('./fdd-report.js');
const {
  applyOatPolicy, siteOccupancy, siteZoneFraction, siteZoneBandFor, ZONE_FRACTION_ROLE, zoneScopesText,
} = require('./fdd-oat-occ-zone.js');
const { staleRecord, flushWrites, RETRY_BASE_MS } = require('./fdd-writes.js');
const {
  engineStopped, pickEngine, loadRoleLimitOverrides, duckdbPin, parquetDirOf,
} = require('./fdd-engine-pick.js');
const { exportToBacnet } = require('./fdd-bacnet.js');

const OAT_ROLE = 'outdoor_air_intake_temperature';
const WEB_OAT_NOTE = "outdoor air from web weather: the site's own sensor sent nothing in the window";

/** Backfill: take samples in the chunk window and never lower fddTimelineThrough. */
function backfillAfter(bf, prevThrough, stepSec) {
  if (bf && bf.timelinesOnly) return bf.chunkFromMs - Math.max(1, Math.round(stepSec)) * 1000;
  return Number.isFinite(prevThrough) ? prevThrough : -Infinity;
}
function clipBackfillSamples(samples, bf) {
  if (!bf || !bf.timelinesOnly) return samples;
  return samples.filter((s) => s.ms >= bf.chunkFromMs && s.ms < bf.chunkToMs);
}
function backfillThrough(prevThrough, samples) {
  const last = samples.length ? samples[samples.length - 1].ms : NaN;
  return Math.max(Number.isFinite(prevThrough) ? prevThrough : -Infinity, Number.isFinite(last) ? last : -Infinity);
}
/** Metadata records: keep fddTimelineThrough off until AddData succeeds (normal runs). Backfill may set max watermark. */
function timelineMetaThrough(bf, prevThrough, samples) {
  return bf && bf.timelinesOnly ? backfillThrough(prevThrough, samples) : prevThrough;
}
function timelineAdvanceThrough(bf, prevThrough, samples) {
  if (bf && bf.timelinesOnly) return backfillThrough(prevThrough, samples);
  return samples.length ? samples[samples.length - 1].ms : prevThrough;
}
function timelineSkipped(bf, tuuid) {
  return !!(bf && bf.coveredUuids && bf.coveredUuids.has(tuuid));
}

/** Which inputs of these rules the loaded window really holds; null when it cannot be read (the reasons then stay general). */
async function inputContents(engine, equipId, pack, runnable, log) {
  if (typeof engine.exec !== 'function') return null;
  const columns = new Set(pack.contract.history.map((c) => c.name));
  const roles = [...new Set([OAT_ROLE, ...runnable.flatMap((r) => [...r.required, ...r.optional])])].filter((role) => columns.has(role));
  try { return await windowContents(engine, equipId, roles); } catch (e) { log(`${equipId}: could not read which inputs are silent (${errText(e)})`); return null; }
}

/**
 * @typedef {{ engine?: string, windowHours?: number, equips?: string[], dryRun?: boolean,
 *   bacnet?: { enabled?: boolean, firstInstance?: number }, timescale?: object, writeRetryMs?: number,
 *   duckdbMemoryLimit?: string, duckdbThreads?: number | string, parquetDir?: string, parquetRetentionDays?: number,
 *   schedule?: object | string, backfill?: { timelinesOnly?: boolean, chunkFromMs?: number, chunkToMs?: number,
 *   coveredUuids?: Set<string> } }} FddConfig
 * @param {{ sdk: any, config?: FddConfig, createEngine?: Function, pack?: any, now?: number,
 *   hasDuckdb?: Function, buildId?: string, clock?: () => number }} args
 */
async function runFdd(args) {
  const sdk = args.sdk;
  // Phase timing (lib/phase-timer.js): start/end lines through the hook's own log, one summary line at the end.
  const timer = createPhaseTimer((m) => (sdk.logEvent ? sdk.logEvent(m) : console.log(m)));
  try { return await runFddRun({ ...args, timer }); } finally { timer.finish(); }
}

/**
 * @param {{ sdk: any, config?: FddConfig, createEngine?: Function, pack?: any, now?: number,
 *   hasDuckdb?: Function, buildId?: string, timer: ReturnType<typeof createPhaseTimer>, clock?: () => number }} args
 */
async function runFddRun({ sdk, config: rawConfig = {}, createEngine, pack: packIn, now = Date.now(), hasDuckdb, buildId, timer, clock = Date.now }) {
  const wallStart = clock();   // nf#32: freshness is measured when it is looked up (the run's now + the time the run took)
  const makeEngine = createEngine || require('./engines.js').createEngine;
  // NF hands the app options over as ctx.config: strings for numbers and JSON (lib/settings.js converts them)
  const config = timer.run('config.parse', () => {
    const c = /** @type {FddConfig} */ (settings.normalizeConfig(rawConfig));
    settings.zoneMinValidShare(c);   // a bad option fails the run up front, naming it (not once per equipment)
    return c;
  });
  /** @type {{ timelinesOnly?: boolean, chunkFromMs?: number, chunkToMs?: number, coveredUuids?: Set<string> } | null} */
  const bf = config.backfill || null;
  const bfOnly = !!(bf && bf.timelinesOnly);
  const http = sdk.http;
  const log = (m) => (sdk.logEvent ? sdk.logEvent(m) : console.log(m));
  // the app option `schedule` (the calendar as JSON; the DuckDB home of OCC-CALENDAR): an invalid one is logged and ignored
  /** @type {any} */
  let scheduleOption = null;
  try { scheduleOption = settings.parseSchedule(config.schedule, occupancyLib.normalizeCalendar); } catch (e) { log(`${errText(e)}; ignored`); }
  // A test that supplies createEngine is not probing the native package unless it also passes hasDuckdb.
  const probe = hasDuckdb || (createEngine ? () => ({ ok: true, reason: '' }) : undefined);
  let kind, engineNote;
  try {
    ({ kind, note: engineNote } = await timer.run('engine.pick', () => pickEngine(http, config.engine, config.timescale, probe, buildId)));
  } catch (e) {
    const message = (e && e.message) || String(e);
    log(message);
    return engineStopped(message, config);
  }
  if (engineNote) log(engineNote);
  const { shared, pack } = timer.run('pack.load', () => ({ shared: loadShared(), pack: packIn || loadPack(kind) }));
  const step = pack.poll_seconds;
  const windowHours = Number(config.windowHours) > 0 ? Number(config.windowHours) : 24;
  const to = Math.floor(now / (step * 1e3)) * step * 1e3;
  const from = to - windowHours * 3600e3;
  const grid = [];
  for (let t = from; t < to; t += step * 1e3) grid.push(t);

  const model = await timer.run('model.read', () => loadModel(http, shared));
  const weatherOn = settings.weatherEnabled(config);
  if (!weatherOn) model.points = model.points.filter((p) => !shared.has(p, 'weather'));   // stale after the hook was switched off
  const modelProblem = modelProblemOf(model);
  const only = Array.isArray(config.equips) && config.equips.length ? new Set(config.equips) : null;
  const runIso = new Date(now).toISOString();
  const built = engineBuild.engineRecord(kind);   // nf#33: the resolved engine's library (pg on Timescale), not the source recipe
  const summary = { ok: true, engine: kind, engine_configured: config.engine || 'auto', engine_note: engineNote,
    engine_build: built.label, engine_library: built.library, engine_library_version: built.libraryVersion,
    engine_error: null, equips: 0, rules: 0, errors: 0, written: 0, results: [],
    sensor_results: { total: 0, ok: 0, fault: 0, 'not-assessed': 0, stale: 0 },
    status: { ok: 0, fault: 0, 'not-assessed': 0, stale: 0 }, requests: { metadata: 0, data: 0 },
    // site time zone used for the occupancy schedule, per site, with where it came from (#1587)
    // outside-air temperature policy (#1552): web weather first, else the equip's own sensor
    oat: { weather: weatherOn ? 'on' : 'off', web: 0, local: 0, none: 0, local_points: /** @type {{site: string, equip: string, point: string}[]} */ ([]) },
    timezones: /** @type {Record<string, {zone: string, source: string, fallback: boolean}>} */ ({}),
    occupancy: /** @type {Record<string, {source: string, revision: number | null}>} */ ({}),
    // site zone fraction pre-pass (rules that ask for zone_satisfied_fraction): per site, the VAV zones used and the band in effect
    zone_fraction: /** @type {Record<string, {available: boolean, reason: string, zones: number, unbound: number, skipped: number, unfed: number, ahus: number, band: {lo_c: number, hi_c: number, source: string, revision: number | null}, min_valid_share: number, scopes: any}>} */ ({}),
    // loud-failure bookkeeping (#1550): what was eligible, what was skipped and why, how fresh the input was
    eligible: 0, skipped: [], stale_reasons: {}, failure: null, backfill_planned: { points: 0, samples: 0 },
    roles_skipped_by_unit: {}, no_run_proof: 0,
    no_kind_rules: /** @type {{site: string, equip: string, markers: string}[]} */ ([]),   // equipment no equipment-specific rule covers
    assumed_feeders: 0, airref_hint: '',
    window: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), hours: windowHours },
    source_freshness: { engine: kind, newest_sample: null, age_minutes: null, nf_latest: isoOrNull(newestLatest(model.points)), nf_latest_age_minutes: null } };
  let sourceNewest = null;                               // newest input sample the engine could see (ms)
  const seenUuids = new Set();                           // every input point of the run (timescale: one freshness query at the end)
  const queue = { meta: [], values: [], series: [] };    // writes, flushed in batches after all equips ran
  const occCache = { logged: new Set() };    // NF schedules (read once per run) and which sites were logged
  const zoneCache = new Map();               // site + band -> the site zone fraction (one pre-pass per site per run)
  const zoneLogged = new Set();
  const warnedUnits = new Set();
  const severalLogged = new Set();           // equipment/role pairs already logged as fitting several points
  const parquetDir = kind === 'duckdb' ? parquetDirOf(config) : '';
  const retentionDays = config.parquetRetentionDays == null ? 90 : Number(config.parquetRetentionDays);
  if (kind === 'duckdb') log(`engine duckdb: @duckdb/node-api ${duckdbPin()}, parquet ${parquetDir}, retention ${retentionDays} days`);
  const engine = await timer.run('engine.create', () => makeEngine({ kind, pack, config: kind === 'duckdb'
    ? { memoryLimit: config.duckdbMemoryLimit, threads: config.duckdbThreads,
        timescale: config.timescale, parquetDir, retentionDays, nowMs: now, phase: timer }
    : config.timescale }));
  try {
    const tuning = await timer.run('tuning.load', () => loadRoleLimitOverrides({ engine, pack, log, scheduleOption,
      calendars: kind === 'duckdb' ? require('./calendar-store.js').calendarStore(parquetDir) : null }));
    summary.role_limits = tuning.summary;
    const correlationRoles = faultCorrelation.rolesFromCatalog(shared.catalog);
    const siteBindings = siteInputPoint(model, shared, pack);
    const manySites = new Set([...model.equips.map((e) => (e.attrs || {}).siteRef), ...model.points.map((p) => p.siteRef)].filter(Boolean)).size > 1;
    for (const equipRec of model.equips) {
      const equipId = shared.idOf(equipRec);
      if (only && !only.has(equipId)) continue;
      const siteId = (equipRec.attrs || {}).siteRef || '';
      const key = resultKey(equipRec, siteId, equipId);
      // results of this equip written (or deliberately flagged) this run; every other previously published
      // result of the equip goes stale with the reason below (per rule) or the equip-level default.
      const touched = new Set();
      const reasons = new Map();
      let defaultReason = 'rule was not run for this equip (not applicable, or required roles missing)';
      let eligible = false;       // had results published before, or has a runnable rule now
      // Why this equip produced nothing: one of the three stale reasons, never a catch-all (#1550).
      const skip = (kind, detail) => {
        defaultReason = detail;
        if (eligible) summary.skipped.push({ site: siteId, equip: equipId, kind, detail });
      };
      // always names itself: the last `phase start: equip [id]` in the log says which equipment a stall is in
      const equipPhase = timer.begin('equip', { detail: equipId, always: true });
      try {
        // Equipment ids are unique only within a site: with no siteRef and several sites, two VAV-1s would become one.
        if (!siteId && manySites) {
          eligible = true;
          summary.eligible++;
          skip('no-site', 'the equipment has no siteRef and the model has several sites: its points cannot be told from another site\'s (add siteRef to the equipment)');
          log(`${equipId}: skipped, no siteRef on the equipment and more than one site in the model`);
          continue;
        }
        const kinds = shared.equipKinds(equipRec, shared.catalog).filter((k) => k !== 'general');
        if (!kinds.length) {
          const tags = String((equipRec.attrs || {}).markers || '').split(',').filter((m) => m && m !== 'equip').join(', ');
          summary.no_kind_rules.push({ site: siteId, equip: equipId, markers: tags });
          log(`${equipId}: only the sensor checks run; no rule is written for its equipment tags (${tags || 'none'})`);
        }
        const bound = shared.equipRules(equipRec, model, shared.catalog).filter((r) => pack.rules[r.rule.id]);
        if (bound.some((r) => [...r.required, ...r.optional].includes('weather_service_air_temperature'))) {
          const localOat = shared.bindRoles(['outdoor_air_intake_temperature'], shared.equipPool(equipRec, model), shared.catalog, equipRec).outdoor_air_intake_temperature[0] || null;
          const oat = applyOatPolicy(bound, { localOat, weatherOn, canSubstitute: kind !== 'timescale' });
          summary.oat[oat.source]++;
          if (oat.local) {
            summary.oat.local_points.push({ site: siteId, equip: equipId, point: oat.local.name });
            log(`${equipId}: no web weather bound, using the local outside-air sensor "${oat.local.name}" for weather_service_air_temperature`);
          }
          if (oat.skipped.length) log(`${equipId}: ${oat.skipped.join(', ')} skipped: no outside-air temperature (${weatherOn ? 'no web weather bound' : 'weather disabled'})`);
        }
        for (const r of bound) {
          if (!r.runnable) reasons.set(r.rule.id, r.skipReason || `required roles missing (${r.missing.length ? r.missing.join(', ') : 'no input role is bound'})`);
        }
        let runnable = bound.filter((r) => r.runnable);
        preferUsablePoints(runnable, shared.catalog, (role, points) => {
          const said = `${equipId}/${role}`;
          if (severalLogged.has(said)) return;
          severalLogged.add(said);
          log(`${equipId}: ${points.length} points fit role ${role}; using "${points[0].dis || points[0].name}", not ${points.slice(1).map((p) => `"${p.dis || p.name}"`).join(', ')}`);
        });
        const hadResults = Object.keys(pack.rules).some((id) => model.results.has(resultUuid(key, id)));
        eligible = hadResults || runnable.length > 0;
        if (eligible) summary.eligible++;
        if (!runnable.length) {
          if (!model.points.length) skip('model-incomplete', 'model incomplete: no points were loaded for any site (not a missing role)');
          else skip('roles-missing', 'required roles missing (no rule has all its required roles bound to points of this equip)');
          continue;
        }
        // zone_satisfied_fraction (a site aggregate, never a point): one pre-pass per site and band; a rule that asks for it
        // and has no zones to judge is skipped with the reason, never run on an assumed value.
        /** @type {{ at: ((ms: number) => number | null) } | null} */
        let zsf = null;
        const zsfRules = runnable.filter((r) => r.optional.includes(ZONE_FRACTION_ROLE) || r.required.includes(ZONE_FRACTION_ROLE));
        if (zsfRules.length) {
          const band = siteZoneBandFor(tuning, siteId);
          const z = await timer.run('site.zone_fraction', () => siteZoneFraction({ http, engine, model, shared, siteId, band, from, to, step, cache: zoneCache, log, warned: warnedUnits,
            assumeSingle: settings.assumeSingleFeeder(config), minValidShare: settings.zoneMinValidShare(config) }), { detail: siteId || 'site' });
          if (!zoneLogged.has(siteId)) {
            zoneLogged.add(siteId);
            summary.zone_fraction[siteId || ''] = { available: z.available, reason: z.reason, zones: z.zones, unbound: z.unbound, skipped: z.skipped, unfed: z.unfed, ahus: z.ahus, band: z.band, min_valid_share: z.minValidShare, scopes: z.scopes };
            log(`${siteId || 'site'}: zone_satisfied_fraction ${z.available ? `from ${z.zones} VAV zones (${z.unbound} unbound, ${z.skipped} unusable unit, ${z.unfed} with no feeding AHU; ${z.ahus} AHUs), zone band ${z.band.lo_c.toFixed(3)}..${z.band.hi_c.toFixed(3)} degC from ${z.band.source}; ${zoneScopesText(z)}` : z.reason}`);
          }
          const mine = z.pick(equipRec);
          // the role is PERCENT 0-100 in the input contract (every ratio role is); the pre-pass answers in 0-1
          if (mine.at && (kind !== 'timescale' || typeof engine.zoneFraction === 'function')) { const f = mine.at; zsf = { at: (ms) => { const x = f(ms); return x == null ? null : x * 100; } }; }
          else {
            const why = mine.at ? 'zone_satisfied_fraction unavailable: this engine cannot write the site zone fraction into its history' : String(mine.reason);
            for (const r of zsfRules) reasons.set(r.rule.id, why);
            runnable = runnable.filter((r) => !zsfRules.includes(r));
            if (!runnable.length) { skip('no-zone-data', why); continue; }
          }
        }
        let roles = roleInputs(runnable);
        // Run proof (#1608): ONE resolved point (own status, own command, or the feeding equipment's), fed to the rules as the
        // history column operating_status. None found = gated rules are SKIPPED no_run_proof (SQL returns covered_hours 0).
        let proof = { found: false };
        if (runnable.some((r) => r.rule.operating_status === 'gated')) {
          proof = shared.resolveRunProof(equipRec, model, shared.catalog, { assumeSingleFeeder: settings.assumeSingleFeeder(config) });
          // #1631: commands with an unknown scale are skipped by the resolver (the next candidate wins); say so
          for (const r of proof.refused || []) log(`${equipId}: run proof candidate ${r.equip}/${r.point} (${r.role}) not used: ${r.reason}`);
          if (!proof.found && (proof.refused || []).length) proof = { ...proof, reason: proof.refused.map((r) => r.reason).join('; ') };
          if (proof.found && proof.via === 'assumedSingleAhu') {
            summary.assumed_feeders++;
            log(`${equipId}: run proof uses the site's only AHU ${proof.equip} (no airRef)`);
          }
          if (proof.found && proof.point) roles.operating_status = proof.point;
        }
        const si = siPlan(roles, shared.catalog, log, warnedUnits);
        const sweepSensors = [];
        for (const r of runnable) {
          if (!pack.rules[r.rule.id].output_columns?.includes('series_id')) continue;
          const assessableRoles = shared.catalog.sensor_sweep_roles?.[r.rule.id];
          if (!Array.isArray(assessableRoles)) throw new Error(`fdd catalog has no assessable-role list for ${r.rule.id}`);
          for (const [role, points] of Object.entries(r.bound || {})) {
            if (!assessableRoles.includes(role) || (r.oatLocal && role === 'weather_service_air_temperature')) continue;
            for (const point of points || []) {
              let sensor = sweepSensors.find((s) => s.point.uuid === point.uuid);
              if (!sensor) { sensor = { role, point, ruleIds: new Set() }; sweepSensors.push(sensor); }
              if (sensor.role === role) sensor.ruleIds.add(r.rule.id);
            }
          }
        }
        if (si.skipped.size) {
          const bad = [...si.skipped].sort().join(', ');
          for (const role of si.skipped) if (!sweepSensors.some((sensor) => sensor.role === role))
            summary.roles_skipped_by_unit[role] = (summary.roles_skipped_by_unit[role] || 0) + 1;
          for (const r of runnable) {
            const hit = r.required.filter((x) => si.skipped.has(x));
            if (hit.length) reasons.set(r.rule.id, `unit unusable (role ${hit.join(', ')}: unknown or missing unit on the point)`);
          }
          runnable = runnable.filter((r) => !r.required.some((x) => si.skipped.has(x)));
          roles = roleInputs(runnable);
          if (proof.found && proof.point) roles.operating_status = proof.point;
          for (const x of si.skipped) delete roles[x];
          if (!runnable.length) {
            skip('unit-unusable', `unit unusable (role ${bad}: unknown or missing unit on the point)`);
            continue;
          }
        }
        const uuids = [...new Set([...Object.values(roles).map((p) => p.uuid), ...sweepSensors.map((s) => s.point.uuid)])];
        uuids.forEach((u) => seenUuids.add(u));
        let newestHere = null;        // newest sample of this equip's inputs (ms): from the engine's own source
        let loadedRows;
        let declaredSweep = 0;        // bound sweep series expected over the window (#1673)
        let histByTs = null;          // ms -> history row (which required inputs exist at a timestamp); not on timescale
        let occ = null;               // synthesized occupancy: a runnable rule has occupancy_status optional and no point is bound
        if (!roles.occupancy_status && runnable.some((r) => r.optional.includes('occupancy_status'))
          && (kind !== 'timescale' || typeof engine.occupancy === 'function')) {
          try {
            let calendar = null;
            try { calendar = tuning.occupancyCalendar(siteId); } catch (e) { log(`${siteId || 'site'}: occupancy calendar unreadable (${errText(e)}); falling back to the schedule option, NF schedule or default`); }
            occ = await timer.run('occupancy.synth', () => siteOccupancy({ http, model, shared, siteId, cache: occCache, config, calendar, scheduleOption }));
            if (!occCache.logged.has(siteId)) {
              occCache.logged.add(siteId);
              log(`${siteId || 'site'}: occupancy_status synthesized from ${occ.source} (${occ.label}, ${occ.tz}, zone from ${occ.tz_source})`);
              if (occ.tz_ignored) log(`${siteId || 'site'}: ${occ.tz_ignored}`);
              if (occ.tz_sites_error) log(`${siteId || 'site'}: NF Sites unavailable for the time zone (${occ.tz_sites_error})`);
              summary.timezones[siteId || ''] = { zone: occ.tz, source: occ.tz_source, fallback: occ.tz_fallback };
              summary.occupancy[siteId || ''] = { source: occ.source, revision: occ.revision ?? null };
            }
          } catch (e) { log(`${equipId}: occupancy schedule unavailable (${errText(e)}); occupancy_status not synthesized`); }
        }
        if (kind === 'timescale') {   // SQL builds the wide and per-series sweep inputs from stored SI data
          const roleToUuid = Object.fromEntries(Object.entries(roles).map(([r, p]) => [r, p.uuid]));
          const unitsByUuid = Object.fromEntries([...Object.values(roles), ...sweepSensors.map((s) => s.point)].map((p) => [p.uuid, p.units || '']));
          const sensorPlan = buildSensorInput({ equipId, sensors: sweepSensors, hist: {}, grid: [], catalog: shared.catalog, log, warned: warnedUnits });
          for (const [role, count] of Object.entries(sensorPlan.skipped)) summary.roles_skipped_by_unit[role] = (summary.roles_skipped_by_unit[role] || 0) + count;
          const pointMeta = Object.fromEntries([...Object.values(roles), ...sweepSensors.map((s) => s.point)]
            .map((p) => [p.uuid, { name: p.name, dis: p.dis, kind: p.kind }]));
          loadedRows = await timer.run('engine.load', () => engine.load({ equipId, siteId, roleToUuid, unitsByUuid, pointMeta,
            sensorSeries: sensorPlan.sensorSeries, fractionRoles: [...si.scaled], booleanRoles: [...si.bool],
            percentRoles: [...si.percent], raisedRoles: [...si.raised], from, to, stepSec: step,
            inputPoint: inputPointForSite(siteBindings, siteId) }));
          declaredSweep = sensorPlan.sensorSeries.length;   // the engine also fills sweep_series over [from, to) (#1673)
          if (loadedRows && occ && engine.occupancy) await engine.occupancy(equipId, occ.at);   // #1636: same occupancy_status as the other engines
          if (loadedRows && zsf && engine.zoneFraction) {   // the site zone fraction, same values as DuckDB
            const n = await engine.zoneFraction(equipId, zsf.at);
            if (!n) log(`${equipId}: zone_satisfied_fraction matched no history row (no timestamp of the pre-pass grid is in the loaded history); the motor rule sees an unknown zone fraction`);
          }
          if (!loadedRows && engine.newestSample) {   // empty window: when did these points last have a sample at all?
            try { newestHere = await engine.newestSample(uuids); } catch (e) { log(`${equipId}: newest-sample lookup failed: ${errText(e)}`); }
          }
        } else {
          let fetchFrom = from;
          // a rule that reads the site zone fraction re-reads its whole window: the parquet rows keep the fraction of the run that
          // wrote them (the band or the zone histories may have changed since), so every row of the window is written again.
          // A point bound to more than one equipment (shared outdoor air) is stored under each equipment's rows. The
          // checkpoint is per point, so another equipment's copy is not this equipment's window: fetch it again.
          const pointEquips = new Map();
          for (const b of inputPointForSite(siteBindings, siteId)) {
            if (!pointEquips.has(b.point_id)) pointEquips.set(b.point_id, new Set());
            pointEquips.get(b.point_id).add(b.equipment_id);
          }
          const sharesPoint = uuids.some((id) => (pointEquips.get(id) || { size: 0 }).size > 1);
          const conversions = conversionsOf(roles, si, sweepSensors);
          if (typeof engine.coverage === 'function' && !zsf && !sharesPoint) {
            try {
              const cov = await timer.run('parquet.coverage', () => engine.coverage(uuids, { siteId, equipId }), { detail: `${uuids.length} points` });
              const rows = uuids.map((id) => cov[id]);
              const gap = rows.some((r, i) => !r || r.min_ms == null || r.min_ms > from || r.conv !== conversions[uuids[i]]);
              // from the newest stored bucket on: it may have been read half full, and an empty one after it needs its value
              const newest = Math.min(...rows.map((r) => (r ? r.max_ms : to)));
              if (!gap && rows.length) fetchFrom = newest + step * 1000 >= to ? to : newest;
            } catch (e) {
              log(`${equipId}: parquet coverage failed (${errText(e)}); reading the full window`);
              fetchFrom = from;
            }
          }
          const hist = fetchFrom >= to
            ? Object.fromEntries(uuids.map((u) => [u, new Map()]))
            : await timer.run('history.fetch', () => fetchHistory(http, uuids, fetchFrom, to, step), { detail: `${uuids.length} points` });
          newestHere = newestOfHistory(hist);
          const input = buildInput({ equipId, siteId, roles, hist, grid, pack, si, occ: occ && occ.at, zsf: zsf && zsf.at });
          const long = buildSensorInput({ equipId, sensors: sweepSensors, hist, grid, catalog: shared.catalog, log, warned: warnedUnits });
          for (const [role, count] of Object.entries(long.skipped)) summary.roles_skipped_by_unit[role] = (summary.roles_skipped_by_unit[role] || 0) + count;
          input.sensorSeries = long.sensorSeries;
          input.sensorHistory = long.sensorHistory;
          // #1673: every bound sweep series was fetched (fetchHistory throws on a failed request), so each is expected
          // over the requested window [from, to): SV-STALE assesses it even with no sample.
          input.sweepSeries = long.sensorSeries.map(({ uuid, role, unit }) => ({ equipment_id: equipId, series_id: uuid,
            sensor_role: role, unit, window_start: from, window_end: to }));
          declaredSweep = input.sweepSeries.length;
          input.pointIds = Object.fromEntries(Object.entries(roles).map(([role, p]) => [role, p.uuid]));
          input.conversions = conversions;
          input.inputPoint = inputPointForSite(siteBindings, siteId);
          input.siteId = siteId;
          input.equipId = equipId;
          input.window = { from, to };
          const loaded = await timer.run('engine.load', () => engine.load(input));
          loadedRows = typeof loaded === 'number' ? loaded : input.history.length + input.sensorHistory.length;
          if (loadedRows && occ && typeof engine.occupancy === 'function') await engine.occupancy(equipId, occ.at);   // rows an earlier run stored
          if (fetchFrom > from && typeof engine.windowHistory === 'function') {
            const wide = await timer.run('engine.window_history', () => engine.windowHistory(equipId));
            histByTs = new Map((wide || []).map((row) => [row.ts, row]));
          } else {
            histByTs = new Map(input.history.map((row) => [row.ts, row]));
          }
        }
        if (newestHere != null) sourceNewest = Math.max(sourceNewest == null ? -Infinity : sourceNewest, newestHere);
        if (!loadedRows) {
          if (newestHere == null) newestHere = newestLatest(Object.values(roles));   // history sources gave nothing: NF's latest values
          const detail = `no input data in window (newest sample at ${newestHere != null ? new Date(newestHere).toISOString() : 'unknown: none found'})`;
          if (!declaredSweep || !runnable.some((r) => r.rule.id === 'SV-STALE')) {
            skip('no-data', detail);
            log(`${equipId}: ${detail}, skipped (window ${summary.window.from} .. ${summary.window.to}, engine ${kind})`);
            continue;
          }
          // #1673: the bound sensors were expected and sent nothing: that is the missing data SV-STALE reports
          log(`${equipId}: ${detail}; only SV-STALE runs (its ${declaredSweep} bound sensor series are expected)`);
          runnable = runnable.filter((r) => r.rule.id === 'SV-STALE');
        }
        defaultReason = 'rule was not run for this equip (not applicable, or required roles missing)';
        summary.equips++;
        const records = [];
        const values = [];
        const timelines = [];         // { records, series } per fault rule with a timeline_sql
        const dbRows = [];            // timescale: rows for fdd.rule_result
        const corrIntervals = [];    // confirmed fault spans; linked after every rule has run
        const contents = await inputContents(engine, equipId, pack, runnable, log);
        tuning.forEquip(siteId, equipId);                         // keep SV-LIMITS summary counter / validation up to date
        for (const r of runnable) {
          let tunedHere = tuning.forRule(siteId, equipId, r.rule.id);
          if (r.rule.id === 'OAT-METEO') {
            const oatTune = oatMeteoTuningForEquip(siteBindings, siteId, equipId, roles, tuning, log);
            if (oatTune.shared && oatTune.tuning) tunedHere = oatTune.tuning;
          }
          const zb = tunedHere && tunedHere.parameters && tunedHere.parameters.zone_band;
          if (zb) log(`${equipId} ${r.rule.id}: occupied zone range ${zb.lo_c.toFixed(3)}..${zb.hi_c.toFixed(3)} degC from the ${zb.source === "app_option_schedule" ? "schedule app option" : `site calendar (rev ${zb.revision})`}; applied: ${Object.entries(zb.applied).map(([k, v]) => `${k}=${Number(v).toFixed(3)}`).join(', ') || 'none (rule tuning wins)'}`);
          let rows;
          try {
            rows = await timer.run('rule.sql', () => engine.query(r.rule.id, tunedHere ? { sql: tunedHere.sql, timeline_sql: tunedHere.timeline_sql } : undefined), { detail: `${equipId} ${r.rule.id}` });
          } catch (e) {
            summary.errors++;
            reasons.set(r.rule.id, `rule error: ${errText(e)}`);
            log(`${equipId} ${r.rule.id}: ${errText(e)}`);
            continue;
          }
          summary.rules++;
          const packRule = pack.rules[r.rule.id];
          const tuned = tunedHere ? { ruleHash: tunedHere.ruleHash,
            configHash: tunedHere.configHash, configRevision: tunedHere.configRevision, parameters: tunedHere.parameters } : {};
          const ruleSensors = packRule.output_columns?.includes('series_id')
            ? sweepSensors.filter((sensor) => sensor.ruleIds.has(r.rule.id)) : [];
          const assessableSeries = new Map(ruleSensors.map((sensor) => [sensor.point.uuid, sensor.role]));
          const ruleRows = packRule.output_columns?.includes('series_id')
            ? (rows || []).filter((x) => assessableSeries.get(x.series_id) === x.sensor_role) : [...(rows || [])];
          for (const sensor of ruleSensors) if (!ruleRows.some((x) => x.equipment_id === equipId && x.series_id === sensor.point.uuid)) {
            ruleRows.push({ equipment_id: equipId, series_id: sensor.point.uuid, sensor_role: sensor.role, fault_hours: null, covered_hours: 0 });
          }
          const perSensorRule = Boolean(packRule.output_columns?.includes('series_id'));
          const row = equipmentResult(packRule, ruleRows, equipId,
            Object.fromEntries(ruleSensors.map((sensor) => [sensor.point.uuid, sensor.point.dis || sensor.point.name || sensor.point.uuid])));
          const out = resultValue(packRule, row);
          const gateOn = runProofGateOn(r.rule, pack.rule_tuning_templates && pack.rule_tuning_templates.rules
            && pack.rule_tuning_templates.rules[r.rule.id], tunedHere);
          const noProof = gateOn && !roles.operating_status;
          if (noProof && out.status === 'not-assessed') {
            const oneAhu = shared.singleAhuRecord(equipRec, model, shared.catalog);
            const hint = oneAhu ? 'add airRef on this VAV (the site has one AHU) to name its feeder' : '';
            out.reason = `${shared.catalog.operating_status.skip_reason}: ${proof.reason && proof.reason !== shared.catalog.operating_status.skip_reason ? proof.reason : 'no status or command of this equipment, or of the equipment feeding it (airRef / chilledWaterRef / hotWaterRef / feeds), is bound'}`
              + (hint ? `; ${hint}` : '');
            summary.no_run_proof++;
            if (hint) {
              if (!summary.airref_vavs) summary.airref_vavs = new Set();
              summary.airref_vavs.add(equipId);
              summary.airref_rules = (summary.airref_rules || 0) + 1;
            }
          }
          const unexplained = out.status === 'not-assessed' && !noProof && (out.coverage === 0 || /^no_active_time$| is null$/.test(out.reason));
          const why = contents && unexplained && !(perSensorRule && !(gateOn && contents.noProof)) ? noCoveredTimeReason(r, roles, contents, gateOn ? proof : null) : '';
          if (noFanBinding(r, proof, out, gateOn, contents)) out.reason = FAN_BINDING_REASON;
          else if (why) out.reason = why;
          else if (contents && out.status !== 'not-assessed' && contents.silent.has(OAT_ROLE) && r.bound?.[OAT_ROLE]?.length && packRule.sql.includes('wx_oa')) out.reason = WEB_OAT_NOTE;
          const sensorFaultHours = row && row.sensor_fault_hours;
          const perSensor = row && row.sensor_rows || [];
          const sensorById = new Map(ruleSensors.map((sensor) => [sensor.point.uuid, {
            series_id: sensor.point.uuid, sensor_role: sensor.role, name: sensor.point.dis || sensor.point.name,
          }]));
          if (!bfOnly && engine.resultRow && perSensor.length) {
            for (const sensorRow of perSensor) dbRows.push(engine.resultRow({ runTs: now, equip: equipId, site: siteId,
              ruleId: r.rule.id, row: sensorRow, windowStart: from, windowEnd: to, ...tuned }));
            if (row) dbRows.push(engine.resultRow({ runTs: now, equip: equipId, site: siteId, ruleId: r.rule.id,
              row, windowStart: from, windowEnd: to, ...tuned }));
          }
          if (!bfOnly && perSensor.length) {
            for (const sensorRow of perSensor) {
              const sensor = sensorById.get(sensorRow.series_id) || { series_id: sensorRow.series_id, sensor_role: sensorRow.sensor_role, name: sensorRow.series_id };
              const sensorOut = resultValue(packRule, sensorRow);
              if ((noProof || why) && sensorOut.status === 'not-assessed') sensorOut.reason = out.reason;
              summary.sensor_results.total++;
              summary.sensor_results[sensorOut.status]++;
              const sensorUuid = sensorResultUuid(key, r.rule.id, sensor.series_id);
              touched.add(sensorUuid);
              const prevSensor = model.results.get(sensorUuid);
              records.push(...resultRecords({ equipRec, siteId, rule: r.rule, out: sensorOut, shared, windowHours, key, runIso,
                sensor, previous: prevSensor, outputSince: new Date(to).toISOString() }));
              if (sensorOut.status !== 'not-assessed') values.push({ uuid: sensorUuid, value: sensorOut.value });
            }
          }
          if (!bfOnly) summary.status[out.status]++;
          if (!bfOnly && out.status !== 'not-assessed') {
            const faultHours = row && row.fault_hours != null && Number.isFinite(Number(row.fault_hours))
              ? Number(row.fault_hours) : null;
            summary.results.push({ site: siteId, equip: equipId, rule: r.rule.id, value: out.value, unit: out.unit, fault: out.fault, status: out.status,
              ...(faultHours != null ? { fault_hours: faultHours } : {}),
              ...(row && row.subject_point_id ? { subject_point_id: row.subject_point_id, shared_point: !!row.shared_point } : {}),
              ...(sensorFaultHours ? { sensor_fault_hours: sensorFaultHours } : {}) });
            if (!bfOnly && engine.resultRow && !perSensor.length) dbRows.push(engine.resultRow({ runTs: now, equip: equipId, site: siteId, ruleId: r.rule.id, row, windowStart: from, windowEnd: to, ...tuned }));
          } else if (!bfOnly && engine.resultRow && !perSensor.length) {
            // Persist not-assessed (metric NULL, zero coverage, no_run_proof) so a same-window rerun
            // replaces a prior assessed fdd.rule_result row. noProof still overwrites status below.
            dbRows.push(engine.resultRow({ runTs: now, equip: equipId, site: siteId, ruleId: r.rule.id,
              row: row || { equipment_id: equipId, fault_hours: null, covered_hours: null }, windowStart: from, windowEnd: to, ...tuned }));
          }
          if (noProof && out.status === 'not-assessed') {
            for (const dbRow of dbRows) if (dbRow && dbRow.rule_id === r.rule.id && dbRow.equipment_id === equipId) {
              Object.assign(dbRow, { status: 'SKIPPED', reason: shared.catalog.operating_status.skip_reason, fault_hours: null, covered_hours: null, fault_pct: null });
            }
          }
          const uuid = resultUuid(key, r.rule.id);
          if (!bfOnly) touched.add(uuid);
          const usesOcc = r.required.includes('occupancy_status') || r.optional.includes('occupancy_status');
          const occSource = usesOcc ? (roles.occupancy_status ? 'point' : occ ? occ.source : undefined) : undefined;
          if (!bfOnly) {
            records.push(...resultRecords({ equipRec, siteId, rule: r.rule, out, shared, windowHours, key, runIso, occSource,
              sensorFaultHours, previous: model.results.get(uuid), outputSince: new Date(to).toISOString() }));
            if (out.status !== 'not-assessed') values.push({ uuid, value: out.value });
          }
          const timelineAllowed = out.kind === 'fault' && !noProof && engine.timeline && pack.rules[r.rule.id].timeline_sql
            && (!config.dryRun || bfOnly);
          if (timelineAllowed) {
            try {
              const timelineRows = await timer.run('rule.timeline', () => engine.timeline(r.rule.id, tunedHere ? { sql: tunedHere.sql, timeline_sql: tunedHere.timeline_sql } : undefined), { detail: `${equipId} ${r.rule.id}` });
              if (!bfOnly) corrIntervals.push(...faultCorrelation.intervalsFromTimeline(r.rule.id, timelineRows, equipId));
              const sensorTimelineRows = timelineRows?.some((x) => x.series_id) ? timelineRows : null;
              if (sensorTimelineRows) {
                const timelineBySeries = new Map();
                for (const event of sensorTimelineRows) {
                  if (!event.series_id) continue;
                  if (!timelineBySeries.has(event.series_id)) timelineBySeries.set(event.series_id, []);
                  timelineBySeries.get(event.series_id).push(event);
                }
                for (const sensorRow of perSensor) {
                  const sensor = sensorById.get(sensorRow.series_id) || { series_id: sensorRow.series_id, sensor_role: sensorRow.sensor_role, name: sensorRow.series_id };
                  const tuuid = timelineUuid(key, r.rule.id, sensor.series_id);
                  if (timelineSkipped(bf, tuuid)) continue;
                  const prev = model.timelines.get(tuuid);
                  const prevThrough = prev ? Date.parse((prev.attrs || {}).fddTimelineThrough || '') : NaN;
                  let samples = timelineSamples(timelineBySeries.get(sensor.series_id) || [], { equipId, seriesId: sensor.series_id,
                    after: backfillAfter(bf, prevThrough, pack.poll_seconds), stepSec: pack.poll_seconds });
                  samples = clipBackfillSamples(samples, bf);
                  const [auto, model2] = timelineRecords({ equipRec, siteId, rule: r.rule, shared, windowHours, key, runIso,
                    through: timelineMetaThrough(bf, prevThrough, samples), sensor });
                  const t = { records: [auto, model2], series: null };
                  if (samples.length) {
                    const through = timelineAdvanceThrough(bf, prevThrough, samples);
                    t.series = { uuid: tuuid, values: samples.map((x) => ({ ts: new Date(x.ms).toISOString(), real: x.value })),
                      record: { ...model2, attrs: { ...model2.attrs, fddTimelineThrough: new Date(through).toISOString() } } };
                  }
                  timelines.push(t);
                }
                // Keep the documented equipment timeline as "any sensor faulting" for older readers.
                const equipTimelineUuid = timelineUuid(key, r.rule.id);
                if (!timelineSkipped(bf, equipTimelineUuid)) {
                const equipPrev = model.timelines.get(equipTimelineUuid);
                const equipThrough = equipPrev ? Date.parse((equipPrev.attrs || {}).fddTimelineThrough || '') : NaN;
                let equipSamples = timelineSamples(sensorTimelineRows, { equipId,
                  after: backfillAfter(bf, equipThrough, pack.poll_seconds), stepSec: pack.poll_seconds });
                equipSamples = clipBackfillSamples(equipSamples, bf);
                const [equipAuto, equipModel] = timelineRecords({ equipRec, siteId, rule: r.rule, shared, windowHours, key,
                  runIso, through: timelineMetaThrough(bf, equipThrough, equipSamples) });
                const equipT = { records: [equipAuto, equipModel], series: null };
                if (equipSamples.length) {
                  const through = timelineAdvanceThrough(bf, equipThrough, equipSamples);
                  equipT.series = { uuid: equipTimelineUuid, values: equipSamples.map((x) => ({ ts: new Date(x.ms).toISOString(), real: x.value })),
                    record: { ...equipModel, attrs: { ...equipModel.attrs, fddTimelineThrough: new Date(through).toISOString() } } };
                }
                timelines.push(equipT);
                }
              } else {
              const tuuid = timelineUuid(key, r.rule.id);
              if (!timelineSkipped(bf, tuuid)) {
              const prev = model.timelines.get(tuuid);
              const prevThrough = prev ? Date.parse((prev.attrs || {}).fddTimelineThrough || '') : NaN;
              // a timestamp is assessed only when every REQUIRED input of the rule has a value there (unknown is not ok).
              // A shared OAT-METEO row is one sensor across AHUs: do not require every input of this equipment.
              const oatSharedTimeline = r.rule.id === 'OAT-METEO' && row && row.shared_point;
              const assessed = oatSharedTimeline ? null : (histByTs ? (ms) => { const rowAt = histByTs.get(ms); return !!rowAt && r.required.every((role) => rowAt[role] != null); } : null);
              let samples = timelineSamples(timelineRows,
                { assessed, equipId, after: backfillAfter(bf, prevThrough, pack.poll_seconds), stepSec: pack.poll_seconds });
              samples = clipBackfillSamples(samples, bf);
              const [auto, model2] = timelineRecords({ equipRec, siteId, rule: r.rule, shared, windowHours, key, runIso,
                through: timelineMetaThrough(bf, prevThrough, samples) });
              const t = { records: [auto, model2], series: null };
              if (samples.length) {
                const through = timelineAdvanceThrough(bf, prevThrough, samples);
                t.series = { uuid: tuuid, values: samples.map((x) => ({ ts: new Date(x.ms).toISOString(), real: x.value })),
                  record: { ...model2, attrs: { ...model2.attrs, fddTimelineThrough: new Date(through).toISOString() } } };
              }
              timelines.push(t);
              }
              }
            } catch (e) {
              summary.errors++;
              log(`${equipId} ${r.rule.id} timeline: ${errText(e)}`);
            }
          }
        }
        if (!bfOnly && !config.dryRun && engine.exec && pack.fault_correlation_sql && corrIntervals.length) {
          try {
            const links = await faultCorrelation.correlate(engine, pack.fault_correlation_sql, corrIntervals, correlationRoles);
            faultCorrelation.applyLinks(records, dbRows, links);
          } catch (e) {
            summary.errors++;
            log(`${equipId} fault correlation: ${errText(e)}`);
          }
        }
        if (bfOnly) {
          for (const t of timelines) {
            if (!t.series) continue;
            summary.backfill_planned.points += 1;
            summary.backfill_planned.samples += t.series.values.length;
          }
          if (config.dryRun) continue;
          if (!timelines.some((t) => t.series)) continue;
          for (const t of timelines) {
            queue.meta.push(...t.records);
            if (t.series) queue.series.push(t.series);
          }
          continue;
        }
        if (config.dryRun) continue;
        if (dbRows.length) await engine.writeResults(dbRows);   // timescale: also keep results in the database
        if (!records.length && !timelines.length) continue;
        queue.meta.push(...records);
        for (const t of timelines) { queue.meta.push(...t.records); if (t.series) queue.series.push(t.series); }
        const ts = new Date(to).toISOString();
        for (const v of values) queue.values.push({ uuid: v.uuid, ts, value: v.value });
      } catch (e) {
        summary.errors++;
        defaultReason = `run error: ${errText(e)}`;
        log(`${equipId}: ${errText(e)}`);
        equipPhase.fail(e);
      } finally {
        equipPhase.end();
        // previously published results this run did not refresh: flag, never overwrite with a number
        const stale = [];
        for (const [uuid, prev] of model.results) {
          const attrs = prev.attrs || {};
          const ruleId = attrs.ruleRef;
          if (!pack.rules[ruleId] || touched.has(uuid)) continue;
          const expectedUuid = attrs.sensorRef
            ? sensorResultUuid(key, ruleId, attrs.sensorRef)
            : resultUuid(key, ruleId);
          if (uuid !== expectedUuid) continue;
          const why = reasons.get(ruleId) || defaultReason;
          stale.push(staleRecord(prev, why, runIso));
          if (attrs.sensorRef) {
            summary.sensor_results.total++;
            summary.sensor_results.stale++;
            const bucket = why.replace(/\s*\(.*$/s, '').slice(0, 60);
            summary.stale_reasons[bucket] = (summary.stale_reasons[bucket] || 0) + 1;
            const timeline = model.timelines.get(timelineUuid(key, ruleId, attrs.sensorRef));
            if (timeline) stale.push(staleRecord(timeline, why, runIso));
          } else {
            summary.status.stale++;
            const bucket = why.replace(/\s*\(.*$/s, '').slice(0, 60);   // group by the reason, not its details
            summary.stale_reasons[bucket] = (summary.stale_reasons[bucket] || 0) + 1;
          }
        }
        if (stale.length && !config.dryRun && !bfOnly) queue.meta.push(...stale);
      }
    }
    if (!config.dryRun) {
      const retryMs = Number(config.writeRetryMs) >= 0 && config.writeRetryMs != null ? Number(config.writeRetryMs) : RETRY_BASE_MS;
      await timer.run('results.write', () => flushWrites(http, queue, summary, log, retryMs), { detail: `${queue.meta.length} records, ${queue.values.length} values` });
    }
    if (kind === 'timescale' && engine.newestSample && seenUuids.size) {   // freshness of the source the engine reads
      try { sourceNewest = maxOrNull([sourceNewest, await engine.newestSample([...seenUuids])]); } catch (e) { log(`newest-sample lookup failed: ${errText(e)}`); }
    }
    if (engine.maybeEnforceCap && !config.dryRun && !bfOnly) {   // retention cap (a no-op when the TimescaleDB job exists)
      try { summary.cap = await timer.run('engine.cap', () => engine.maybeEnforceCap()); } catch (e) { summary.errors++; log(`size cap: ${errText(e)}`); }
    }
  } finally {
    await timer.run('engine.close', () => engine.close());
    // Small edges: hand freed engine memory back now rather than at the next GC.
    if (typeof global.gc === 'function') global.gc();
  }
  const faults = summary.results.filter((r) => r.fault && r.value > 0);
  const faultHoursOf = (r) => {
    if (r.fault_hours != null && Number.isFinite(Number(r.fault_hours))) return Number(r.fault_hours);
    if (r.unit === 'h') return Number(r.value) || 0;
    return 0;
  };
  summary.fault_hours = faults.reduce((sum, r) => sum + faultHoursOf(r), 0);
  const sharedOatKeys = new Set();
  summary.fault_hours_deduped = faults.reduce((sum, r) => {
    if (r.rule === 'OAT-METEO' && r.shared_point && r.subject_point_id) {
      if (sharedOatKeys.has(r.subject_point_id)) return sum;
      sharedOatKeys.add(r.subject_point_id);
    }
    return sum + faultHoursOf(r);
  }, 0);
  if (config.bacnet && config.bacnet.enabled && !config.dryRun) {
    try {
      summary.bacnet = await timer.run('bacnet.export', () => exportToBacnet(http, summary.results, config.bacnet, log));
    } catch (e) {
      summary.errors++;
      log(`BACnet export: ${errText(e)}`);
    }
  }
  const st = summary.status;
  const sensorStale = summary.sensor_results.stale || 0;
  const reportedStale = st.stale + sensorStale;
  summary.reported_stale = reportedStale;
  const reportedNa = st['not-assessed'] + (summary.sensor_results['not-assessed'] || 0);
  const skippedRoles = Object.entries(summary.roles_skipped_by_unit).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
  const skippedRoleCount = skippedRoles.reduce((n, [, count]) => n + count, 0);
  const unitSkipText = `roles skipped by unit: ${skippedRoleCount} (${skippedRoles.length ? skippedRoles.map(([role, count]) => `${role} ${count}`).join(', ') : 'none'})`;
  summary.roles_skipped_by_unit_total = skippedRoleCount;
  const fresh = summary.source_freshness;
  fresh.newest_sample = isoOrNull(sourceNewest);
  const lookupAt = now + Math.max(0, clock() - wallStart);   // the newest sample was read near the end of the run, not at now
  fresh.age_minutes = freshnessAgeMinutes(lookupAt, sourceNewest);
  fresh.nf_latest_age_minutes = fresh.nf_latest ? freshnessAgeMinutes(lookupAt, Date.parse(fresh.nf_latest)) : null;
  // eligible equips (had results, or have runnable rules) but not one output freshly assessed: this run did nothing useful
  if (!bfOnly && !config.dryRun && summary.eligible > 0 && st.ok + st.fault === 0) {
    summary.failure = `no fresh results were written for any of ${summary.eligible} eligible equips`;
  }
  // An empty / incomplete MODEL is its own failure with its own reason: never "required roles missing" (#1550)
  if (modelProblem) summary.failure = modelProblem;
  if (summary.airref_vavs && summary.airref_vavs.size) {
    summary.airref_hint = `add airRef to ${summary.airref_vavs.size} VAVs to enable ${summary.airref_rules} rules`;
    summary.airref_vavs = summary.airref_vavs.size;
  }
  for (const line of runReport(summary, windowHours)) log(line);
  timer.finish();   // the phase summary stays just above the run's final summary line (that one is the last line of the log)
  log(`open-fdd ${kind}: ${summary.equips} equips, ${summary.rules} rule runs, ${summary.errors} errors, `
    + `${faults.length} with fault time, ${summary.written} values written (window ${windowHours} h); `
    + `ok ${st.ok}, fault ${st.fault}, not-assessed ${reportedNa}, stale ${reportedStale} (equipment ${st.stale}, sensor ${sensorStale}); `
    + `requests: ${summary.requests.metadata} metadata, ${summary.requests.data} data; ${unitSkipText}`);
  return summary;
}

module.exports = {
  runFdd, runFddRun, backfillAfter, clipBackfillSamples, backfillThrough, timelineMetaThrough, timelineAdvanceThrough, timelineSkipped,
};
