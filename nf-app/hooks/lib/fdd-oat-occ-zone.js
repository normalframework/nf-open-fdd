const scheduleLib = require('../../static/schedule.js');
const occupancyLib = require('../../static/occupancy.js');
const siteTz = require('./site-timezone.js');
const zoneBand = require('./zone-band.js');
const SA = require('./sql-analytics.js');
const { fetchHistory, errText } = require('./fdd-shared.js');
const { siPlan } = require('./fdd-si.js');
const { epochGrid } = require('./fdd-input-build.js');

function applyOatPolicy(rows, { localOat, weatherOn, canSubstitute }) {
  const out = { source: /** @type {'web' | 'local' | 'none'} */ ('none'), local: null, skipped: /** @type {string[]} */ ([]) };
  if (rows.some((r) => (r.bound.weather_service_air_temperature || []).length)) out.source = 'web';
  for (const r of rows) {
    const roles = [...r.required, ...r.optional];
    if (!roles.includes('weather_service_air_temperature') || (r.bound.weather_service_air_temperature || []).length) continue;
    const compares = roles.includes('outdoor_air_intake_temperature');
    if (!compares && localOat && canSubstitute) {
      r.bound.weather_service_air_temperature = [localOat];
      r.oatLocal = true;
      r.missing = r.required.filter((x) => !(r.bound[x] || []).length);
      r.pointInputs = true;
      r.runnable = r.missing.length === 0;
      out.local = localOat;
      if (out.source === 'none') out.source = 'local';
      continue;
    }
    if (weatherOn) continue;                                   // nothing bound yet: old behaviour
    r.runnable = false;
    r.skipReason = compares
      ? 'needs web weather to compare with the equip outside-air sensor, and weather is disabled (app option weather=false)'
      : `needs an outside-air temperature: weather is disabled (app option weather=false) and ${localOat ? 'the local sensor cannot be used on the timescale engine' : 'this equip has no outside-air temperature sensor tagged'}`;
    out.skipped.push(r.rule.id);
  }
  return out;
}
async function siteOccupancy({ http, model, shared, siteId, cache, config, calendar = null, scheduleOption = null }) {
  if (calendar && calendar.calendar) {
    // #1636: the saved calendar wins over the NF schedule; it carries its own wall-clock zone
    const sched = occupancyLib.calendarSchedule(calendar.calendar);
    return { source: 'calendar', label: `${sched.label} rev ${calendar.revision}`, tz: sched.tz, tz_source: 'occupancy calendar',
      tz_fallback: false, revision: calendar.revision, at: (ms) => scheduleLib.occupied(sched, ms, sched.tz) };
  }
  if (scheduleOption) {
    const sched = occupancyLib.calendarSchedule(scheduleOption);
    return { source: 'option', label: `${sched.label} (app option schedule)`, tz: sched.tz, tz_source: 'app option schedule',
      tz_fallback: false, revision: null, at: (ms) => scheduleLib.occupied(sched, ms, sched.tz) };
  }
  if (!cache.schedules) cache.schedules = scheduleLib.loadSchedules(async (p) => { const r = await http.get(p); return r && r.data; });
  const schedules = await cache.schedules;
  const site = model.sites.find((x) => shared.idOf(x) === siteId);
  if (!cache.nfSites) cache.nfSites = siteTz.loadNfSites(http);
  const nf = await cache.nfSites;
  const z = siteTz.resolveSiteTimeZone(site, { config, sites: nf.sites });
  // the schedule label names the zone from the site record: hand it the resolved one
  const sites = z.source === 'model site' || !site ? model.sites
    : model.sites.map((x) => (x === site ? { ...x, attrs: { ...(x.attrs || {}), tz: z.zone } } : x));
  const picked = scheduleLib.pickSiteSchedule(schedules, { sites, points: model.points }, siteId);
  const sched = picked || scheduleLib.defaultSchedule(z.zone);
  const tz = z.zone;
  return { source: picked ? 'schedule' : 'default', label: sched.label, tz, tz_source: z.source, tz_fallback: z.fallback,
    tz_ignored: z.ignored, tz_sites_error: nf.error, at: (ms) => scheduleLib.occupied(sched, ms, tz) };
}
const ZONE_FRACTION_ROLE = 'zone_satisfied_fraction';
const ZONE_TEMP_ROLE = 'zone_air_temperature';
const ZONE_EQUIP_KIND = 'vav';
const FEEDER_EQUIP_KIND = 'ahu';       // an air-side feeder: AHU, RTU, MAU, DOAS (equipment_kinds.json); judged against the zones it feeds
const ZONE_MAX_GAP_SECONDS = 3600;     // MAX_GAP_HOURS (sql/fdd/run_proof.json alignment, runtime_defaults.json)
function siteZoneBandFor(tuning, siteId) {
  const b = tuning && typeof tuning.zoneBand === 'function' ? tuning.zoneBand(siteId) : null;
  if (b) return { lo_c: b.lo_c, hi_c: b.hi_c, source: b.source || 'occupancy_calendar', revision: b.revision == null ? null : b.revision };
  return { ...zoneBand.defaultBand(), source: 'default', revision: null };
}
function siteZoneFraction({ http, engine, model, shared, siteId, band, from, to, step, cache, log, warned, assumeSingle = true, minValidShare = 0.5 }) {
  const key = `${siteId}\u0001${band.lo_c}|${band.hi_c}|${from}|${to}|${assumeSingle ? 1 : 0}|${minValidShare}`;
  if (!cache.has(key)) cache.set(key, (async () => {
    const out = { available: false, reason: '', siteReason: '', zones: 0, unbound: 0, skipped: 0, unfed: 0, ahus: 0, minValidShare,
      /** @type {{ site: { served: number, needed: number, steps: number, dropped: number } | null, ahu: Record<string, { served: number, needed: number, steps: number, dropped: number }> }} */
      scopes: { site: null, ahu: {} },
      band: { lo_c: band.lo_c, hi_c: band.hi_c, source: band.source, revision: band.revision },
      pick: /** @type {(rec: any) => { reason?: string, at?: (ms: number) => number | null, zones?: number, scope?: string }} */ ((_rec) => ({ reason: out.reason })) };
    /** @type {Map<string, { at: (ms: number) => number | null, zones: number }>} */
    const byAhu = new Map();
    /** @type {{ at: (ms: number) => number | null, zones: number } | null} */
    let site = null;
    const servedAhus = new Set();   // AHUs that feed at least one usable VAV zone (membership, apart from whether samples exist)
    try {
      if (typeof engine.zoneSatisfiedFraction !== 'function') {
        out.reason = 'zone_satisfied_fraction unavailable: this engine cannot compute the site zone fraction';
        return out;
      }
      const vavs = model.equips.filter((e) => ((e.attrs || {}).siteRef || '') === siteId && shared.equipKinds(e, shared.catalog).includes(ZONE_EQUIP_KIND));
      /** @type {{ uuid: string, convert: (v: number) => number, ahu: string | null }[]} */
      const zones = [];
      for (const equipRec of vavs) {
        const point = shared.bindRoles([ZONE_TEMP_ROLE], shared.equipPool(equipRec, model), shared.catalog, equipRec)[ZONE_TEMP_ROLE][0];
        if (!point) { out.unbound++; continue; }
        const plan = siPlan({ [ZONE_TEMP_ROLE]: point }, shared.catalog, log, warned);
        if (plan.skipped.has(ZONE_TEMP_ROLE)) { out.skipped++; continue; }   // unknown unit: logged by siPlan, never guessed
        // the feeding AHU: the run-proof feeder links first, else (option) the site's only AHU
        const fed = shared.runProofFeeders(equipRec, model, shared.catalog).find((f) => shared.equipKinds(f.rec, shared.catalog).includes(FEEDER_EQUIP_KIND));
        const single = !fed && assumeSingle ? shared.singleAhuRecord(equipRec, model, shared.catalog) : null;
        const ahuRec = fed ? fed.rec : single;
        if (!ahuRec) out.unfed++;
        zones.push({ uuid: point.uuid, convert: plan.convert[ZONE_TEMP_ROLE] || ((v) => v), ahu: ahuRec ? shared.idOf(ahuRec) : null });
      }
      out.zones = zones.length;
      if (!zones.length) {
        out.reason = vavs.length
          ? `zone_satisfied_fraction unavailable: none of the ${vavs.length} VAV equipment has a usable ${ZONE_TEMP_ROLE} point`
          : 'zone_satisfied_fraction unavailable: the site has no VAV equipment with a zone air temperature';
        return out;
      }
      const lookback = ZONE_MAX_GAP_SECONDS * 1000;   // a sample just before the window still serves its first timestamps
      const hist = await fetchHistory(http, [...new Set(zones.map((z) => z.uuid))], from - lookback, to, step);
      const samplesOf = (/** @type {typeof zones} */ list) => {
        const rows = [];
        for (const z of list) {
          for (const [ts, v] of hist[z.uuid] || []) {
            const x = z.convert(v);
            if (x != null && Number.isFinite(x)) rows.push({ zone_key: z.uuid, ts_ms: ts, value: x });
          }
        }
        return rows;
      };
      const grid = epochGrid(from, to, step);   // the epoch buckets loadHistory's time_bucket (Timescale) and NF's resample (DuckDB) use
      // One scope = the zones it serves (list.length, also those with no sample) and the share of them that must report:
      // a time step with fewer valid zones is unknown (null), never a 0 or 100 decided by one zone. Steps with no valid zone
      // at all are not "dropped" (nothing reported); dropped counts steps where some zones reported but too few.
      const answer = async (/** @type {typeof zones} */ list) => {
        const rows = await engine.zoneSatisfiedFraction({ samples: samplesOf(list), grid, lo: band.lo_c, hi: band.hi_c, maxGapSeconds: ZONE_MAX_GAP_SECONDS, nZones: list.length, minValidShare });
        const byTs = new Map();
        let dropped = 0;
        for (const r of rows || []) {
          if (r.zone_satisfied_fraction != null && Number.isFinite(Number(r.zone_satisfied_fraction))) byTs.set(Number(r.t_ms), Number(r.zone_satisfied_fraction));
          else if (Number(r.n_valid) > 0) dropped++;
        }
        const stat = { served: list.length, needed: SA.minValidZones(list.length, minValidShare), steps: (rows || []).length, dropped };
        // a timestamp of the run grid (which starts at `from`) reads the epoch bucket at or before it: as-of backward, never a later value
        const stepMs = step * 1e3;
        return { stat, scope: byTs.size ? { zones: list.length, at: (/** @type {number} */ ms) => { const k = Math.floor(ms / stepMs) * stepMs; return byTs.has(k) ? byTs.get(k) : null; } } : null };
      };
      const siteAns = await answer(zones);
      site = siteAns.scope;
      out.scopes.site = siteAns.stat;
      const ahuIds = [...new Set(zones.map((z) => z.ahu).filter((x) => x != null))];
      for (const id of ahuIds) {
        const one = await answer(zones.filter((z) => z.ahu === id));
        out.scopes.ahu[/** @type {string} */ (id)] = one.stat;
        if (one.scope) byAhu.set(/** @type {string} */ (id), one.scope);
      }
      out.ahus = ahuIds.length;
      for (const id of ahuIds) servedAhus.add(/** @type {string} */ (id));
      out.siteReason = site ? '' : (out.scopes.site && out.scopes.site.dropped
        ? `zone_satisfied_fraction unavailable: fewer than ${out.scopes.site.needed} of the site's ${zones.length} VAV zones reported in every time step (zoneMinValidShare ${minValidShare})`
        : `zone_satisfied_fraction unavailable: no sample of the site's ${zones.length} VAV zone temperatures in the window`);
      // available when any scope has a value: an AHU whose own zones report is judged even when the site-wide series is unknown
      if (site || byAhu.size) out.available = true;
      else out.reason = out.siteReason;
    } catch (e) {
      out.available = false;
      site = null;
      byAhu.clear();
      out.reason = `zone_satisfied_fraction unavailable: ${errText(e)}`;
    }
    out.pick = (/** @type {any} */ equipRec) => {
      if (!out.available) return { reason: out.reason };
      if (shared.equipKinds(equipRec, shared.catalog).includes(FEEDER_EQUIP_KIND)) {   // an AHU / fan: the zones it feeds
        const own = byAhu.get(shared.idOf(equipRec));
        if (own) return { at: own.at, zones: own.zones, scope: 'ahu' };
        const st = out.scopes.ahu[shared.idOf(equipRec)];
        if (st && st.dropped) return { reason: `zone_satisfied_fraction unavailable: fewer than ${st.needed} of the ${st.served} VAV zones fed by this AHU reported in every time step (zoneMinValidShare ${minValidShare})` };
        if (servedAhus.has(shared.idOf(equipRec))) return { reason: 'zone_satisfied_fraction unavailable: no recent zone temperature samples for the VAV zones fed by this AHU in the window' };
        return { reason: 'zone_satisfied_fraction unavailable: no VAV zone with a zone air temperature is fed by this AHU (set airRef on its VAVs, or leave assumeSingleFeeder on for a single-AHU site)' };
      }
      if (!site) return { reason: out.siteReason };
      return { at: site.at, zones: site.zones, scope: 'site' };   // plant motors: every zone of the site
    };
    return out;
  })());
  return cache.get(key);
}
function zoneScopesText(/** @type {any} */ z) {
  const one = (/** @type {any} */ st) => `${st.dropped}/${st.steps} time steps unknown, needs ${st.needed} of ${st.served} zones`;
  const parts = [];
  if (z.scopes && z.scopes.site) parts.push(`site ${one(z.scopes.site)}`);
  const ahus = Object.entries((z.scopes && z.scopes.ahu) || {});
  const hit = ahus.filter(([, st]) => /** @type {any} */ (st).dropped > 0);
  for (const [id, st] of hit) parts.push(`AHU ${id} ${one(st)}`);
  if (ahus.length > hit.length) parts.push(`${ahus.length - hit.length} AHU scopes complete`);
  return `min valid share ${z.minValidShare}: ${parts.join('; ')}`;
}

module.exports = {
  applyOatPolicy, siteOccupancy, siteZoneFraction, siteZoneBandFor, ZONE_FRACTION_ROLE, zoneScopesText,
};
