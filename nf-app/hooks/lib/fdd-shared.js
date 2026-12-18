const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { queryPoints } = require('./paging.js');

const APP_ID = 'open-fdd';
const STATIC = path.join(__dirname, '..', '..', 'static');
const RULES = path.join(__dirname, '..', '..', 'rules');

// ---- shared code with the UI ------------------------------------------------------
/** model.js + fdd.js run unchanged in a sandbox: one binding implementation for UI and hook. */
function loadShared() {
  const ctx = vm.createContext({ console });
  for (const f of ['model.js', 'fdd.js', 'run-proof.js']) {
    vm.runInContext(fs.readFileSync(path.join(STATIC, f), 'utf8'), ctx, { filename: f });
  }
  const get = (n) => vm.runInContext(n, ctx);
  return {
    toPoint: get('toPoint'), idOf: get('idOf'), has: get('has'), equipRules: get('equipRules'),
    bindRoles: get('bindRoles'), equipPool: get('equipPool'), resolveRunProof: get('resolveRunProof'), equipKinds: get('equipKinds'), runProofFeeders: get('runProofFeeders'),
    singleAhuRecord: get('singleAhuRecord'),
    ENTITY_TYPES: get('ENTITY_TYPES'),
    catalog: JSON.parse(fs.readFileSync(path.join(STATIC, 'fdd-catalog.json'), 'utf8')),
  };
}

// duckdb and timescale run the Postgres pack. duckdb's fdd.* helpers are macros (pack.duckdb_helpers_sql).
const PACK_FILE = { timescale: 'pack-postgres.json', duckdb: 'pack-postgres.json' };
const loadPack = (kind) => JSON.parse(fs.readFileSync(path.join(RULES, PACK_FILE[kind]), 'utf8'));

// ---- NF reads -----------------------------------------------------------------------
const errText = (e) => (e && (e.message || (e.response && JSON.stringify(e.response.data)))) || String(e);

// Every point/query goes through the shared pager (lib/paging.js): NF pages by pageOffset + totalCount, not only by a
// next-page token (#1550). It throws a PagingError rather than ever returning a truncated list.
const queryAll = (http, body) => queryPoints(http, body);

async function loadModel(http, shared) {
  const recs = await queryAll(http, { layer: 'model' });
  const of = (t) => recs.filter((r) => r.pointType === t);
  const model = { sites: of('SITE'), equips: of('EQUIPMENT'), devices: of('DEVICE'), points: [], results: new Map(), timelines: new Map(),
    read: { records: recs.length, total: /** @type {any} */ (recs).totalCount, sitePointQueries: 0 } };
  // result points published by earlier runs (model-layer records), by uuid; used to mark them stale
  for (const r of recs) {
    const a = r.attrs || {};
    if (r.uuid && a.ruleRef && /(^|,)fdd(,|$)/.test(String(a.markers || ''))) model.results.set(r.uuid, r);
    if (r.uuid && a.ruleRef && /(^|,)fault_timeline(,|$)/.test(String(a.markers || ''))) model.timelines.set(r.uuid, r);
  }
  for (const s of model.sites) {
    const pts = await queryAll(http, { layer: 'default', structuredQuery: { field: { property: 'siteRef', text: shared.idOf(s) } } });
    model.read.sitePointQueries++;
    model.points.push(...pts.filter((r) => !shared.ENTITY_TYPES.includes(r.pointType)).map(shared.toPoint));
  }
  return model;
}

const scalar = (v) => {
  if (!v) return null;
  for (const k of ['double', 'real', 'unsigned', 'signed', 'enumerated']) if (v[k] != null) return Number(v[k]);
  if (v.boolean != null) return v.boolean === true || v.boolean === 'true' ? 1 : 0;
  return null;
};

/** {uuid: Map(bucketMs -> value)} on the pack grid, NF resamples (AVERAGE per window). */
async function fetchHistory(http, uuids, fromMs, toMs, stepSec) {
  const out = Object.fromEntries(uuids.map((u) => [u, new Map()]));
  for (let i = 0; i < uuids.length; i += 20) {
    const chunk = uuids.slice(i, i + 20);
    const qs = chunk.map((u) => 'uuids=' + encodeURIComponent(u)).join('&')
      + `&from=${new Date(fromMs).toISOString()}&to=${new Date(toMs).toISOString()}&window=${stepSec}s&method=AVERAGE`;
    const { data } = await http.get('/api/v1/point/data?' + qs);
    for (const series of (data && data.data) || []) {
      const m = out[series.uuid];
      if (!m) continue;
      for (const s of series.values || []) {
        const v = scalar(s);
        if (v == null || !Number.isFinite(v) || !s.ts) continue;
        const t = Date.parse(String(s.ts).replace(/(\.\d{3})\d+/, '$1'));
        m.set(Math.floor(t / (stepSec * 1e3)) * stepSec * 1e3, v);
      }
    }
  }
  return out;
}

const tsMs = (ts) => { const t = Date.parse(String(ts).replace(/(\.\d{3})\d+/, '$1')); return Number.isFinite(t) ? t : null; };
const isoOrNull = (ms) => (ms == null ? null : new Date(ms).toISOString());

module.exports = {
  APP_ID, STATIC, RULES, loadShared, loadPack, loadModel, fetchHistory, errText, queryAll, scalar, tsMs, isoOrNull,
};
