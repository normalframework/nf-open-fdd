const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const engineBuild = require('./engine-build.js');
const roleLimits = require('./role-limits.js');
const ruleTuning = require('./rule-tuning.js');
const zoneBand = require('./zone-band.js');
const occupancyLib = require('../../static/occupancy.js');
const { errText } = require('./fdd-shared.js');

function engineStopped(message, config) {
  return {
    ok: false, error: message, failure: message, engine: null,
    engine_configured: (config && config.engine) || 'auto', engine_note: message, engine_error: message,
    errors: 0, written: 0, rules: 0, equips: 0, eligible: 0, results: [], skipped: [], stale_reasons: {},
    status: { ok: 0, fault: 0, 'not-assessed': 0, stale: 0 },
    sensor_results: { total: 0, ok: 0, fault: 0, 'not-assessed': 0, stale: 0 },
    window: { from: null, to: null, hours: 0 },
    source_freshness: { engine: null, newest_sample: null, age_minutes: null, nf_latest: null, nf_latest_age_minutes: null },
  };
}
async function pickEngine(http, wanted, timescaleConfig, hasDuckdb, buildId) {
  void http;
  const name = String(wanted == null || String(wanted).trim() === '' ? 'auto' : wanted).trim().toLowerCase();
  if (name === 'sqlite' || name === 'pglite') {
    const err = new Error(engineBuild.retiredEngineError(name));
    /** @type {any} */ (err).code = 'OPENFDD_ENGINE_RETIRED';
    throw err;
  }
  if (name !== 'auto' && name !== 'duckdb' && name !== 'timescale') {
    throw new Error(`unknown engine ${JSON.stringify(name)}. Use "duckdb", "timescale", or "auto" `
      + '(auto runs DuckDB unless this is the Timescale build or Timescale is configured).');
  }
  const build = buildId || engineBuild.record().id;
  const kind = (name === 'timescale' || (name === 'auto' && (build === 'timescale' || timescaleConfig))) ? 'timescale' : 'duckdb';
  // A DuckDB build that cannot load its package stops, even if Timescale is also configured. A Timescale build
  // does not load DuckDB unless the option asks for it. Neither path substitutes another engine.
  if (build === 'duckdb' || kind === 'duckdb') {
    const probe = engineBuild.describeLoad(hasDuckdb || engineBuild.duckdbLoadable);
    if (!probe.ok) {
      const err = new Error(engineBuild.duckdbLoadError(probe.reason));
      /** @type {any} */ (err).code = 'OPENFDD_DUCKDB_UNAVAILABLE';
      throw err;
    }
  }
  return { kind, note: '' };
}
async function loadRoleLimitOverrides({ engine, pack, log, scheduleOption = null }) {
  const summary = { source: 'shipped', revisions: 0, equips: 0, rule_revisions: 0, errors: /** @type {string[]} */ ([]) };
  /** @type {{ summary: typeof summary, forEquip: (siteId: string, equipId: string) => any, forRule: (siteId: string, equipId: string, ruleId: string) => any, occupancyCalendar: (siteId: string) => ({ revision: number, calendar: any } | null) }} */
  const none = { summary, forEquip: () => null, forRule: () => null, occupancyCalendar: () => null };
  // The app option `schedule` (the DuckDB home of the calendar document) can carry the zone band too; a site's saved
  // calendar band (Timescale rule_config) wins over it. Only a usable band counts (the lenient read, like a saved one).
  const ob = scheduleOption && scheduleOption.zone_band != null ? zoneBand.resolveBand(scheduleOption.zone_band) : null;
  const optionBand = ob && ob.source === 'saved' ? { lo_c: ob.lo_c, hi_c: ob.hi_c, revision: null, source: 'app_option_schedule' } : null;
  const readFn = engine.ruleConfigOverrides || engine.roleLimitOverrides;
  if (!readFn && !optionBand) return none;
  let rows = [];
  if (readFn) {
    try { rows = await readFn(); } catch (e) {
      summary.errors.push(`could not read tuning overrides: ${errText(e)}`);
      log(`tuning: could not read fdd.rule_config (${errText(e)}); shipped rules used`);
      if (!optionBand) return none;
    }
  }
  if (!rows.length && !optionBand) return none;
  /** The site's active saved weekly occupancy calendar { revision, calendar }, or null (none, or reset). #1636 */
  const occupancyCalendar = (/** @type {string} */ siteId) => {
    const r = rows.find((x) => x.site_id === siteId && x.rule_id === occupancyLib.RULE_ID && x.scope_key === ruleTuning.SITE_SCOPE);
    if (!r || !r.parameters || r.parameters.reset || !r.parameters.calendar) return null;
    return { revision: r.revision, calendar: r.parameters.calendar };
  };
  /**
   * The site's saved occupied zone temperature range (5.0.22; the OCC-CALENDAR document's zone_band, degC), validated
   * on read: { lo_c, hi_c, revision, source } or null (none saved, or an unusable value: the shipped rule thresholds apply).
   * Order: the site's saved calendar band, then the app option `schedule` band.
   */
  const siteZoneBand = (/** @type {string} */ siteId) => {
    const c = occupancyCalendar(siteId);
    if (c && c.calendar && c.calendar.zone_band != null) {
      const b = zoneBand.resolveBand(c.calendar.zone_band);
      if (b.source === 'saved') return { lo_c: b.lo_c, hi_c: b.hi_c, revision: c.revision, source: 'occupancy_calendar' };
    }
    return optionBand;
  };
  if (!pack.role_limit_templates) return { ...none, occupancyCalendar, zoneBand: siteZoneBand };   // a pack without tuning templates: calendar only
  const svRows = rows.filter((r) => !r.rule_id || r.rule_id === roleLimits.LIMITS_RULE_ID);
  const ruleRows = rows.filter((r) => r.rule_id && r.rule_id !== roleLimits.LIMITS_RULE_ID);
  summary.source = rows.length ? 'fdd.rule_config' : 'app option schedule';
  summary.revisions = svRows.length;
  summary.rule_revisions = ruleRows.length;
  const tpl = pack.role_limit_templates;
  const ruleTpls = pack.rule_tuning_templates;
  const bySvKey = new Map(svRows.map((r) => [`${r.site_id}\u0001${r.scope_key}`, r]));
  const byRuleKey = new Map(ruleRows.map((r) => [`${r.site_id}\u0001${r.rule_id}\u0001${r.scope_key}`, r]));
  const svCache = new Map();
  const ruleCache = new Map();
  const emptySv = (r) => !r || !r.parameters || !r.parameters.roles || !Object.keys(r.parameters.roles).length;
  const emptyRule = (r) => !r || !r.parameters || !r.parameters.params || !Object.keys(r.parameters.params).length;
  const sha = (/** @type {string} */ t) => crypto.createHash('sha256').update(t).digest('hex');
  const getSv = (siteId, equipId) => {
    const site = bySvKey.get(`${siteId}\u0001${roleLimits.SITE_SCOPE}`);
    const equip = bySvKey.get(`${siteId}\u0001${roleLimits.EQUIP_SCOPE_PREFIX}${equipId}`);
    if (emptySv(site) && emptySv(equip)) return null;
    const text = roleLimits.configText(site && site.parameters, equip && equip.parameters);
    // Include text/siteId in cache key so distinct sites sharing revision numbers never collide.
    const key = `${siteId}\u0001${site ? site.revision : ''}|${equip ? equip.revision : ''}|${text}`;
    if (!svCache.has(key)) {
      try {
        const limits = roleLimits.effectiveRoleLimits(tpl.shipped, tpl.allowlists, site && site.parameters, equip && equip.parameters);
        const sweeps = roleLimits.renderSweeps(pack, limits);
        svCache.set(key, {
          limits,
          sweeps,
          ruleHashes: Object.fromEntries(Object.entries(sweeps).map(([id, x]) => [id, sha(x.sql)])),
          configHash: sha(text),
          configRevision: !emptySv(equip) ? equip.revision : site.revision,
          parameters: { role_limits: { config_rule_id: roleLimits.LIMITS_RULE_ID, site_revision: site ? site.revision : null,
            equipment_revision: equip ? equip.revision : null, overrides: JSON.parse(text) } },
        });
      } catch (e) {
        const msg = `${siteId || '(no site)'} / ${equipId}: role-limit override not applied (${errText(e)}); shipped limits used`;
        summary.errors.push(msg);
        log(`role limits: ${msg}`);
        svCache.set(key, null);
      }
    }
    return svCache.get(key);
  };
  return {
    summary,
    occupancyCalendar,
    zoneBand: siteZoneBand,
    forEquip(siteId, equipId) {
      const out = getSv(siteId, equipId);
      if (out) summary.equips++;
      return out;
    },
    forRule(siteId, equipId, ruleId) {
      const svHere = roleLimits.SWEEP_RULES.includes(ruleId) ? getSv(siteId, equipId) : null;
      const siteR = byRuleKey.get(`${siteId}\u0001${ruleId}\u0001${ruleTuning.SITE_SCOPE}`);
      const equipR = byRuleKey.get(`${siteId}\u0001${ruleId}\u0001${ruleTuning.EQUIP_SCOPE_PREFIX}${equipId}`);
      const hasExplicit = !(emptyRule(siteR) && emptyRule(equipR));
      // 5.0.22: a rule with a comfort pair (VAV-1 zone_t_lo/hi, SCHED-1 comfort_low/high) follows the site's saved zone
      // temperature range unless that key was tuned on the rule itself (shipped < site band < site rule < equipment rule).
      const ruleTplHere = ruleTpls && ruleTpls.rules && ruleTpls.rules[ruleId];
      const band = ruleTplHere && zoneBand.rulePairs(ruleTplHere.controls).length ? siteZoneBand(siteId) : null;
      const hasRule = hasExplicit || !!band;
      if (!hasRule) {
        if (!svHere || !svHere.sweeps[ruleId]) return null;
        return {
          sql: svHere.sweeps[ruleId].sql,
          timeline_sql: svHere.sweeps[ruleId].timeline_sql,
          ruleHash: svHere.ruleHashes[ruleId],
          configHash: svHere.configHash,
          configRevision: svHere.configRevision,
          parameters: svHere.parameters,
        };
      }
      const rTpl = ruleTpls && ruleTpls.rules && ruleTpls.rules[ruleId];
      if (!rTpl) return null;
      const ruleText = ruleTuning.canonicalJson({
        site: !emptyRule(siteR) ? siteR.parameters.params : null,
        equip: !emptyRule(equipR) ? equipR.parameters.params : null,
      });
      const bandText = band ? `${band.lo_c}|${band.hi_c}|${band.revision}` : '';
      const cacheKey = `${siteId}\u0001${ruleId}\u0001${siteR ? siteR.revision : ''}|${equipR ? equipR.revision : ''}|${ruleText}|${svHere ? svHere.configHash : ''}|${bandText}`;
      if (!ruleCache.has(cacheKey)) {
        try {
          const merged = ruleTuning.mergeRuleParams(rTpl.controls, siteR && siteR.parameters, equipR && equipR.parameters, ruleId, rTpl.legacy);
          for (const m of merged.migration) log(`${equipId}: ${ruleId} saved tuner ${m.layer}.${m.key} ${m.action}${m.to || m.by ? ' -> ' + (m.to || m.by) : ''}${m.reason ? ' (' + m.reason + ')' : ''}`);
          const banded = zoneBand.applyToEffective(rTpl.controls, merged.effective, merged.overrideKeys, band);
          const values = ruleTuning.resolvePlaceholders(ruleTuning.ruleDefaults(ruleTpls, rTpl), rTpl.controls, banded.effective, merged.overrideKeys, pack.poll_seconds, ruleId);
          const roleLimitsOpt = roleLimits.SWEEP_RULES.includes(ruleId) && tpl.rules && tpl.rules[ruleId]
            ? {
              roleTemplate: tpl.rules[ruleId],
              limits: svHere ? svHere.limits : roleLimits.effectiveRoleLimits(tpl.shipped, tpl.allowlists),
              fillTemplate: roleLimits.fillTemplate,
            }
            : null;
          const sql = ruleTuning.renderRuleSql(rTpl.sql, values, ruleId, roleLimitsOpt);
          const timeline_sql = rTpl.timeline_sql ? ruleTuning.renderRuleSql(rTpl.timeline_sql, values, ruleId, roleLimitsOpt) : null;
          const combinedOverrides = {
            ...(hasExplicit ? { rule_params: { rule_id: ruleId, site_revision: !emptyRule(siteR) ? siteR.revision : null,
              equipment_revision: !emptyRule(equipR) ? equipR.revision : null, effective: banded.effective,
              overrides: JSON.parse(ruleText) } } : {}),
            // the band that fed this run (degC), which parameters took it, and which explicit tuning won
            ...(band ? { zone_band: { source: band.source || 'occupancy_calendar', rule_id: occupancyLib.RULE_ID, revision: band.revision,
              lo_c: band.lo_c, hi_c: band.hi_c, applied: banded.applied, skipped: banded.skipped, effective: banded.effective } } : {}),
            ...(svHere ? svHere.parameters : {}),
          };
          const combinedHashInput = `${svHere ? `${ruleText}|${svHere.configHash}` : ruleText}${bandText ? `|zone_band:${bandText}` : ''}`;
          ruleCache.set(cacheKey, {
            sql,
            timeline_sql,
            ruleHash: sha(sql),
            configHash: sha(combinedHashInput),
            configRevision: !emptyRule(equipR) ? equipR.revision : (!emptyRule(siteR) ? siteR.revision : (band ? band.revision : svHere.configRevision)),
            parameters: combinedOverrides,
          });
        } catch (e) {
          const msg = `${siteId || '(no site)'} / ${equipId} / ${ruleId}: rule-tuning override not applied (${errText(e)}); shipped rule used`;
          summary.errors.push(msg);
          log(`tuning: ${msg}`);
          ruleCache.set(cacheKey, svHere && svHere.sweeps[ruleId] ? {
            sql: svHere.sweeps[ruleId].sql,
            timeline_sql: svHere.sweeps[ruleId].timeline_sql,
            ruleHash: svHere.ruleHashes[ruleId],
            configHash: svHere.configHash,
            configRevision: svHere.configRevision,
            parameters: svHere.parameters,
          } : null);
        }
      }
      return ruleCache.get(cacheKey);
    },
  };
}

function duckdbPin() {
  try {
    const pkg = require('../../package.json');
    return (pkg.dependencies && pkg.dependencies['@duckdb/node-api']) || '2.0.1-r.1';
  } catch (e) { return '2.0.1-r.1'; }
}

function parquetDirOf(config) {
  if (config.parquetDir) return String(config.parquetDir);
  if (process.env.OPENFDD_PARQUET_DIR) return process.env.OPENFDD_PARQUET_DIR;
  // node --test runs files in parallel (NODE_TEST_CONTEXT=child-v8; execArgv is empty in that child).
  // A shared directory makes one run's coverage hide the next run's history.
  if (process.env.NODE_TEST_CONTEXT) return fs.mkdtempSync(path.join(os.tmpdir(), 'openfdd-parquet-'));
  return path.join(process.cwd(), 'openfdd-parquet');
}

module.exports = {
  engineStopped, pickEngine, loadRoleLimitOverrides, duckdbPin, parquetDirOf,
};
