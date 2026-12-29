"use strict";
// Timescale-only: replay fault_timeline samples over stored input history in day-sized chunks (resume via cursor).
const fs = require("fs");
const path = require("path");
const settings = require("./settings.js");
const ts = require("./timescale.js");
const { loadShared, loadModel } = require("./fdd-shared.js");
const { runFddRun } = require("./fdd-run.js");
const { timelineUuid, resultKey } = require("./fdd-results.js");
const { pickEngine } = require("./fdd-engine-pick.js");
const { createPhaseTimer } = require("./phase-timer.js");

const DEFAULT_CHUNK_HOURS = 24;
const COVERAGE_BATCH = 200;

function alignDown(ms, stepSec) {
  const step = Math.max(1, Math.round(stepSec)) * 1000;
  return Math.floor(ms / step) * step;
}

function planBackfillChunk({ cursorMs, fromMs, toMs, chunkHours = DEFAULT_CHUNK_HOURS, stepSec }) {
  if (!(toMs > fromMs)) throw new Error("backfill: to must be after from");
  const chunkMs = Math.max(1, Number(chunkHours) || DEFAULT_CHUNK_HOURS) * 3600e3;
  const start = alignDown(Number.isFinite(cursorMs) ? cursorMs : fromMs, stepSec);
  const end = alignDown(toMs, stepSec);
  if (start >= end) return { done: true, chunkFromMs: end, chunkToMs: end, nextCursorMs: end };
  const chunkToMs = Math.min(end, start + chunkMs);
  const nextCursorMs = chunkToMs >= end ? end : chunkToMs;
  return { done: nextCursorMs >= end, chunkFromMs: start, chunkToMs, nextCursorMs };
}

function isWindowCovered(row, fromMs, toMs, stepSec) {
  if (!row || Number(row.n) < 1) return false;
  const margin = Math.max(1, Math.round(stepSec)) * 1000 * 2;
  const tmin = row.tmin instanceof Date ? row.tmin.getTime() : Date.parse(String(row.tmin));
  const tmax = row.tmax instanceof Date ? row.tmax.getTime() : Date.parse(String(row.tmax));
  if (!Number.isFinite(tmin) || !Number.isFinite(tmax)) return false;
  return tmin <= fromMs + margin && tmax >= toMs - margin;
}

function loadPack() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "rules", "pack-postgres.json"), "utf8"));
}

function listTimelineUuids(model, shared, pack, equipFilter) {
  const out = new Set();
  for (const equipRec of model.equips) {
    const equipId = shared.idOf(equipRec);
    const siteId = (equipRec.attrs || {}).siteRef || "";
    if (equipFilter && !equipFilter.has(equipId)) continue;
    const key = resultKey(equipRec, siteId, equipId);
    const bound = shared.equipRules(equipRec, model, shared.catalog).filter((r) => pack.rules[r.rule.id]);
    for (const r of bound) {
      if (!pack.rules[r.rule.id].timeline_sql) continue;
      out.add(timelineUuid(key, r.rule.id));
      if (pack.rules[r.rule.id].output_columns?.includes("series_id")) {
        for (const points of Object.values(r.bound || {})) {
          for (const pt of points || []) out.add(timelineUuid(key, r.rule.id, pt.uuid));
        }
      }
    }
  }
  return [...out];
}

async function timelineCoverageMap(client, uuids, fromMs, toMs) {
  const map = new Map();
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  for (let i = 0; i < uuids.length; i += COVERAGE_BATCH) {
    const batch = uuids.slice(i, i + COVERAGE_BATCH);
    const { rows } = await client.query(
      `SELECT s.point_uuid, count(*)::bigint AS n, min(s.ts) AS tmin, max(s.ts) AS tmax
         FROM openfdd.nf_samples s
        WHERE s.point_uuid = ANY($1::text[])
          AND s.ts >= $2::timestamptz AND s.ts < $3::timestamptz
        GROUP BY 1`,
      [batch, from, to],
    );
    for (const r of rows) map.set(r.point_uuid, r);
  }
  return map;
}

async function inputSampleBounds(client) {
  const { rows } = await client.query("SELECT min(ts) AS tmin, max(ts) AS tmax FROM fdd.input_sample");
  const row = rows[0] || {};
  const tmin = row.tmin instanceof Date ? row.tmin.getTime() : row.tmin ? Date.parse(String(row.tmin)) : NaN;
  const tmax = row.tmax instanceof Date ? row.tmax.getTime() : row.tmax ? Date.parse(String(row.tmax)) : NaN;
  return { tmin, tmax };
}

async function runTimelineBackfill(p) {
  const sdk = p.sdk;
  const log = (m) => (sdk.logEvent ? sdk.logEvent(m) : console.log(m));
  const rawConfig = settings.normalizeConfig(p.config || {});
  const args = p.args || {};
  const dryRun = args.dryRun === true || args.dryRun === "true" || rawConfig.dryRun === true;
  const config = { ...rawConfig, engine: "timescale", dryRun };

  const { kind } = await pickEngine(sdk.http, "timescale", config.timescale, undefined, undefined);
  if (kind !== "timescale") throw new Error("fdd-backfill: Timescale engine is required");

  config.timescale = settings.parseTimescale(config.timescale);
  if (!config.timescale) throw new Error("fdd-backfill: Timescale connection not configured");

  const shared = loadShared();
  const pack = p.pack || loadPack();
  const stepSec = pack.poll_seconds;
  const nowMs = p.now != null ? p.now : Date.now();

  const client = await ts.connect(config.timescale);
  let bounds;
  try {
    bounds = await inputSampleBounds(client);
  } finally {
    await client.end();
  }

  const fromMs = args.from ? Date.parse(String(args.from)) : bounds.tmin;
  const toMs = args.to ? Date.parse(String(args.to)) : alignDown(nowMs, stepSec);
  const cursorMs = args.cursor ? Date.parse(String(args.cursor)) : fromMs;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    throw new Error("backfill: could not resolve from/to (pass from/to or ensure fdd.input_sample has rows)");
  }

  const plan = planBackfillChunk({ cursorMs, fromMs, toMs, chunkHours: args.chunkHours, stepSec });
  const chunkHours = (plan.chunkToMs - plan.chunkFromMs) / 3600e3;
  const equipFilter = Array.isArray(args.equips) && args.equips.length ? new Set(args.equips) : null;

  const model = await loadModel(sdk.http, shared);
  const timelineUuids = listTimelineUuids(model, shared, pack, equipFilter);

  const covClient = await ts.connect(config.timescale);
  let coverage;
  try {
    coverage = await timelineCoverageMap(covClient, timelineUuids, plan.chunkFromMs, plan.chunkToMs);
  } finally {
    await covClient.end();
  }

  const coveredUuids = new Set();
  for (const u of timelineUuids) {
    if (isWindowCovered(coverage.get(u), plan.chunkFromMs, plan.chunkToMs, stepSec)) coveredUuids.add(u);
  }

  config.backfill = {
    timelinesOnly: true,
    chunkFromMs: plan.chunkFromMs,
    chunkToMs: plan.chunkToMs,
    coveredUuids,
  };
  config.windowHours = chunkHours;
  if (equipFilter) config.equips = [...equipFilter];

  const summary = await runFddRun({
    sdk,
    config,
    pack,
    now: plan.chunkToMs,
    createEngine: p.createEngine,
    timer: createPhaseTimer(log),
  });

  return {
    ok: !summary.errors,
    dryRun,
    engine: "timescale",
    range: {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      input_oldest: Number.isFinite(bounds.tmin) ? new Date(bounds.tmin).toISOString() : null,
      input_newest: Number.isFinite(bounds.tmax) ? new Date(bounds.tmax).toISOString() : null,
    },
    chunk: { from: new Date(plan.chunkFromMs).toISOString(), to: new Date(plan.chunkToMs).toISOString(), hours: chunkHours },
    nextCursor: plan.done ? null : new Date(plan.nextCursorMs).toISOString(),
    done: plan.done,
    skipped_timelines: coveredUuids.size,
    timeline_uuids: timelineUuids.length,
    written: summary.timeline || { points: 0, samples: 0 },
    dry_run_planned: dryRun ? (summary.backfill_planned || { points: 0, samples: 0 }) : undefined,
    equips: summary.equips,
    rule_runs: summary.rules,
    errors: summary.errors,
    failure: summary.failure,
  };
}

module.exports = {
  runTimelineBackfill, planBackfillChunk, isWindowCovered, listTimelineUuids, DEFAULT_CHUNK_HOURS,
};
