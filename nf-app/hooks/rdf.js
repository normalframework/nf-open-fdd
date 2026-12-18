// GENERATED COPY of shared/hooks/rdf.js by scripts/nf/sync_shared.py: edit the source, then re-run the script.
'use strict';
// The site model as Turtle: on-request hook (source shared/hooks/rdf.js).
//
//   POST /api/v1/apps/<app>/hooks/rdf                    {"offset": "0", "limit": "150000"}   (flat string map)
//   GET  /api/v1/apps/<app>/hooks/rdf/runs?include_results=true&include_logs=true   -> the answer (one JSON event line)
//
// Answer: {ok, base, snapshot, total_chars, offset, next_offset | null, points, turtle}. Offsets count UTF-16 characters;
// `limit` is UTF-8 bytes. Pass the first answer's `snapshot` on later pages: a changed model answers model_changed. The slice is of the same Turtle the Model & RDF tab builds (static/model.js modelToTurtle); page with
// next_offset until it is null. Both backends answer SPARQL on the sparql hook (the oxigraph package in the Node
// process). The Timescale backend also has the sparql-data hook. A client may still query this Turtle itself (open_fdd.nf.sparql_data,
// rdflib) and read history through NF's /api/v1/point/data. Read-only: it only reads NF's point records. Nothing site-specific here.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { queryPoints } = require('./lib/paging.js');
const startArgs = require('./lib/start-hook-args.js');

const MANIFEST_NAME = 'rdf-graph.json';

const STATIC = path.join(__dirname, '..', 'static');
const DEFAULT_LIMIT = 150000;   // UTF-8 bytes of Turtle per answer (NF keeps the answer as one event line)
const MAX_LIMIT = 190000;
const { normalizeConfig } = require('./lib/settings.js');

/** static/model.js in a sandbox: toPoint, idOf, ENTITY_TYPES, modelToTurtle, rdfBaseOf (the UI's own code). */
function loadShared() {
  const ctx = vm.createContext({ console, URLSearchParams, TextDecoder, atob, btoa });
  vm.runInContext(fs.readFileSync(path.join(STATIC, 'model.js'), 'utf8'), ctx, { filename: 'model.js' });
  const get = (n) => vm.runInContext(n, ctx);
  return { toPoint: get('toPoint'), idOf: get('idOf'), ENTITY_TYPES: get('ENTITY_TYPES'), modelToTurtle: get('modelToTurtle'),
    rdfBaseOf: get('rdfBaseOf') };
}

/** Model-layer entities plus every point of each site (default layer), as the UI loads them. */
async function loadModel(http, shared) {
  const recs = await queryPoints(http, { layer: 'model' });
  const of = (t) => recs.filter((r) => r.pointType === t);
  const model = { sites: of('SITE'), equips: of('EQUIPMENT'), devices: of('DEVICE'), points: [] };
  for (const s of model.sites) {
    const pts = await queryPoints(http, { layer: 'default', structuredQuery: { field: { property: 'siteRef', text: shared.idOf(s) } } });
    model.points.push(...pts.filter((r) => !shared.ENTITY_TYPES.includes(r.pointType)).map(shared.toPoint));
  }
  return model;
}

/**
 * Base IRI: the UI's own rdfBaseOf (static/model.js, the fixed `urn:nf:`), never the access host or sdk.http's
 * baseURL (#1773), so the hook and the Model & RDF tab give the same subjects. args.base wins.
 */
function baseOf(args = {}, shared = loadShared()) {
  if (args.base) return String(args.base);
  return shared.rdfBaseOf();
}

/** Cache directory when configured (hook arg, env, or app option rdfCacheDir); null disables persistence. */
function cacheDirOf(args = {}, config = {}) {
  if (args.noCache === true || args.cache === false) return null;
  const fromArg = args.rdfCacheDir != null && String(args.rdfCacheDir).trim();
  if (fromArg) return path.resolve(String(fromArg));
  if (process.env.OPENFDD_RDF_CACHE_DIR) return path.resolve(process.env.OPENFDD_RDF_CACHE_DIR);
  const cfg = normalizeConfig(config || {});
  if (cfg.rdfCacheDir) return path.resolve(String(cfg.rdfCacheDir));
  if (process.env.OPENFDD_APP_DATA) return path.join(path.resolve(process.env.OPENFDD_APP_DATA), 'rdf-cache');
  return null;
}

const byUuid = (a, b) => String(a.uuid || '').localeCompare(String(b.uuid || ''));

/** Stable fingerprint of the NF model the Turtle is built from (invalidates cache when tags or refs change). */
function modelTagHash(model, base, nfBase = '') {
  const entity = (r) => ({ uuid: r.uuid, name: r.name, pointType: r.pointType, attrs: r.attrs });
  const point = (p) => ({
    uuid: p.uuid, name: p.name, dis: p.dis, equipRef: p.equipRef, siteRef: p.siteRef, deviceRef: p.deviceRef,
    tags: p.tags, unit: p.unit, kind: p.kind, cls: p.cls,
    ofddRole: ((p.rec || {}).attrs || {}).ofddRole || '',
  });
  const payload = {
    base, nfBase: nfBase || '',
    sites: [...model.sites].map(entity).sort(byUuid),
    equips: [...model.equips].map(entity).sort(byUuid),
    devices: [...model.devices].map(entity).sort(byUuid),
    points: [...model.points].map(point).sort(byUuid),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function manifestPath(dir) { return path.join(dir, MANIFEST_NAME); }

/** @returns {{ snapshot: string, base: string, path: string, built_at: string, model_tag: string, nfBase?: string } | null} */
function readCacheManifest(dir) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(dir), 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/** @returns {{ turtle: string, snapshot: string, fromCache: true } | null} */
function readCachedTurtle(dir, modelTag, base, nfBase) {
  const manifest = readCacheManifest(dir);
  if (!manifest || manifest.model_tag !== modelTag || manifest.base !== base || (manifest.nfBase || '') !== (nfBase || '')) return null;
  const ttlPath = path.isAbsolute(manifest.path) ? manifest.path : path.join(dir, manifest.path);
  if (!fs.existsSync(ttlPath)) return null;
  const turtle = fs.readFileSync(ttlPath, 'utf8');
  const snapshot = crypto.createHash('sha256').update(turtle).digest('hex');
  if (manifest.snapshot !== snapshot) return null;
  return { turtle, snapshot, fromCache: true };
}

/** Persist Turtle keyed by model tag; snapshot is sha256(turtle) for paging clients. */
function writeCachedTurtle(dir, modelTag, { base, nfBase, turtle, built_at }) {
  const snapshot = crypto.createHash('sha256').update(turtle).digest('hex');
  const rel = `${snapshot}.ttl`;
  const ttlPath = path.join(dir, rel);
  writeFileAtomic(ttlPath, turtle);
  const manifest = { snapshot, model_tag: modelTag, base, nfBase: nfBase || '', path: rel, built_at };
  writeFileAtomic(manifestPath(dir), `${JSON.stringify(manifest)}\n`);
  return { snapshot, manifest };
}

/** {model, turtle, base, shared, snapshot} for the NF this hook runs on. */
async function buildTurtle(sdk, args = {}, config = {}) {
  const shared = loadShared();
  const model = await loadModel(sdk.http, shared);
  const base = baseOf(args, shared);
  const nfBase = args.nfBase || '';
  const modelTag = modelTagHash(model, base, nfBase);
  const dir = cacheDirOf(args, config);
  const cached = dir ? readCachedTurtle(dir, modelTag, base, nfBase) : null;
  if (cached) {
    return { model, turtle: cached.turtle, base, shared, snapshot: cached.snapshot, modelTag, cacheDir: dir, fromCache: true };
  }
  const { turtle } = shared.modelToTurtle(model, base, { nfBase });
  const snapshot = crypto.createHash('sha256').update(turtle).digest('hex');
  if (dir) writeCachedTurtle(dir, modelTag, { base, nfBase, turtle, built_at: new Date().toISOString() });
  return { model, turtle, base, shared, snapshot, modelTag, cacheDir: dir, fromCache: false };
}

const intArg = (v, dflt, name, max = Infinity) => {
  if (v == null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`args.${name} must be a non-negative integer`);
  return Math.min(n, max);
};

/** The longest slice from `offset` (UTF-16 index) whose UTF-8 size is at most `limit` bytes; never splits a pair. */
function sliceBytes(text, offset, limit) {
  let used = 0, i = offset;
  while (i < text.length) {
    const code = text.codePointAt(i);
    const width = code > 0xffff ? 2 : 1;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (used + size > limit) break;
    used += size; i += width;
  }
  if (i === offset && offset < text.length) throw new Error('args.limit is smaller than one character');
  return text.slice(offset, i);
}

/** @param {{sdk: any, args?: any, config?: any, now?: () => number}} o */
async function handle({ sdk, args = {}, config = {}, now = () => Date.now() }) {
  const log = (m) => (sdk && sdk.logEvent ? sdk.logEvent(m) : console.log(m));
  const t0 = now();
  let result;
  try {
    const offset = intArg(args.offset, 0, 'offset');
    const limit = Math.max(1, intArg(args.limit, DEFAULT_LIMIT, 'limit', MAX_LIMIT));
    const cfg = config && Object.keys(config).length ? config : (sdk && sdk.config) || {};
    const built = await buildTurtle(sdk, args, cfg);
    const { model, turtle, base, snapshot } = built;
    if (args.snapshot && args.snapshot !== snapshot) throw Object.assign(new Error('the model changed while paging; start again from offset 0'), { code: 'model_changed' });
    if (offset > turtle.length) throw new Error('args.offset is past the end of the Turtle');
    // `limit` bounds the logged JSON line, not just the Turtle: JSON escaping (quotes, newlines) adds bytes
    let budget = limit;
    for (;;) {
      const chunk = sliceBytes(turtle, offset, Math.max(1, budget));
      const end = offset + chunk.length;
      result = { ok: true, ms: now() - t0, base, snapshot, total_chars: turtle.length, offset,
        next_offset: end < turtle.length ? end : null, points: model.points.length, turtle: chunk,
        ...(built.modelTag ? { model_tag: built.modelTag, from_cache: !!built.fromCache } : {}) };
      const over = Buffer.byteLength(JSON.stringify(result), 'utf8') - limit;
      if (over <= 0) break;
      if (budget <= 1) throw new Error('args.limit is too small for one character of Turtle plus the answer');
      budget = Math.max(1, budget - over - 16);
    }
  } catch (e) {
    // an error answer is capped too (an upstream message can be long)
    result = { ok: false, ms: now() - t0, error: String((e && e.message) || e).slice(0, 2000), ...(e && e.code ? { error_code: String(e.code).slice(0, 64) } : {}) };
  }
  log(JSON.stringify(result));
  return result;
}

const argsOf = (ctx) => startArgs.startHookArgs(ctx);
module.exports = Object.assign(
  async (ctx) => handle({ sdk: ctx.sdk, args: argsOf(ctx), config: ctx.config }),
  {
    handle, argsOf, buildTurtle, loadShared, loadModel, baseOf, sliceBytes,
    cacheDirOf, modelTagHash, readCacheManifest, readCachedTurtle, writeCachedTurtle,
  },
);
