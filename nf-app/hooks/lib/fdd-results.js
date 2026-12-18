const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { APP_ID, STATIC } = require('./fdd-shared.js');

// ---- outputs ------------------------------------------------------------------------
/** Deterministic RFC 4122 v5-style uuid from a name (stable across runs and restarts). */
function nameUuid(name) {
  const h = crypto.createHash('sha1').update(`${APP_ID}:${name}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Site-scoped identity of an equip's results: its NF uuid when it has one, else "site:<siteRef>:<equip id>". */
function resultKey(equipRec, siteId, equipId) {
  return equipRec && equipRec.uuid ? `equip:${equipRec.uuid}` : `site:${siteId || ''}:${equipId}`;
}
const resultUuid = (key, ruleId) => nameUuid(`${key}:${ruleId}`);
const sensorResultUuid = (key, ruleId, seriesId) => nameUuid(`${key}:${ruleId}:${seriesId}`);

// NF merges attrs in UpdatePoints, so every Open-FDD-owned key is written on every update.
const OFDD_RESULT_ATTRS = Object.freeze([
  'fddStatus', 'fddOutput', 'unit', 'fddLastRun', 'fddCoverageHours', 'fddSensorFaultHours',
  'fddOccSource', 'fddReason', 'fddWindowHours', 'equipUuid', 'sensorRef', 'roleRef', 'fddSummary',
  'fddOutputSince', 'fddCorrelation',
]);

const FAULT_COLS = ['fault_pct', 'fault_hours'];

/** SI unit of a metric output column ('' when not declared), from static/fdd.js (shared with the UI). */
let metricUnits = null;
function metricUnit(column) {
  if (!metricUnits) {
    const ctx = vm.createContext({});
    vm.runInContext(fs.readFileSync(path.join(STATIC, 'fdd.js'), 'utf8'), ctx, { filename: 'fdd.js' });
    metricUnits = vm.runInContext('FDD_METRIC_UNITS', ctx);
  }
  return metricUnits[column] || '';
}

/**
 * What one rule run publishes.
 * @returns {{ kind: string, status: 'ok'|'fault'|'not-assessed', value: any, unit: string,
 *   fault: boolean, column: string, coverage: any, reason: string }}
 */
function resultValue(packRule, row) {
  const cols = (packRule && packRule.output_columns) || Object.keys(row || {});
  const num = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  if (cols.some((c) => FAULT_COLS.includes(c))) {
    const column = cols.includes('fault_pct') ? 'fault_pct' : 'fault_hours';
    const unit = column === 'fault_pct' ? '%' : 'h';
    const base = { kind: 'fault', unit, fault: true, column, value: null, coverage: null };
    if (!row) return { ...base, status: 'not-assessed', reason: 'rule returned no row (no usable input)' };
    const coverage = cols.includes('covered_hours') ? num(row.covered_hours) : null;
    if (cols.includes('covered_hours') && !(coverage > 0)) {
      return { ...base, coverage: coverage || 0, status: 'not-assessed', reason: 'no covered time in the window (covered_hours 0)' };
    }
    const value = num(row[column]);
    if (value == null) {
      // #1670: rules that report why they did not assess (SCHED-247 insufficient_proof / no_proof) say so
      const why = typeof row.assessment === 'string' && row.assessment !== 'assessed' ? row.assessment : `${column} is null`;
      return { ...base, coverage, status: 'not-assessed', reason: why };
    }
    return { ...base, value, coverage, status: value > 0 ? 'fault' : 'ok', reason: '' };
  }
  const column = cols.find((c) => c !== 'equipment_id') || '';
  const base = { kind: 'metric', unit: metricUnit(column), fault: false, column, value: null, coverage: null };
  if (!row) return { ...base, status: 'not-assessed', reason: 'rule returned no row (no usable input)' };
  const value = num(row[column]);
  if (value == null) return { ...base, status: 'not-assessed', reason: `${column} is null` };
  return { ...base, value, status: 'ok', reason: '' };
}

/** Equipment summary is the max per-series hours; retain rows for per-series result records. */
function equipmentResult(packRule, rows, equipId, sensorNames = {}) {
  if (!packRule.output_columns?.includes('sensor_role')) {
    return rows.find((row) => row.equipment_id === equipId) || rows[0];
  }
  const scores = rows.filter((row) => row.equipment_id === equipId && typeof row.series_id === 'string'
    && typeof row.sensor_role === 'string');
  if (!scores.length) return undefined;
  const sensorValues = scores.map((row) => ({ row, out: resultValue(packRule, row) }));
  const assessed = sensorValues.filter(({ out }) => out.status !== 'not-assessed');
  return {
    equipment_id: equipId,
    fault_hours: assessed.length ? Math.max(...assessed.map(({ out }) => out.value)) : null,
    covered_hours: Math.max(...sensorValues.map(({ out }) => Number(out.coverage) || 0)),
    sensor_rows: scores,
    sensor_fault_hours: Object.fromEntries(sensorValues.map(({ row, out }) => [row.series_id, {
      role: row.sensor_role, name: sensorNames[row.series_id] || row.series_id,
      hours: out.status === 'not-assessed' ? null : out.value, status: out.status,
    }])),
  };
}

const siteEquipLabel = (siteId, equipId) => (siteId ? `${siteId}/${equipId}` : equipId);

function resultRecords({ equipRec, siteId, rule, out, shared, windowHours, key, runIso, occSource = undefined,
  sensorFaultHours = undefined, sensor = null, previous = null, outputSince = runIso }) {
  const equipId = shared.idOf(equipRec);
  const uuid = sensor ? sensorResultUuid(key, rule.id, sensor.series_id) : resultUuid(key, rule.id);
  const dis = `${(equipRec.attrs || {}).dis || equipRec.name} ${rule.id}`;
  const name = `${siteEquipLabel(siteId, equipId)}/${rule.id}${sensor ? `/${sensor.name || sensor.series_id}` : ''}`;
  const markers = ['point', 'his', out.kind === 'fault' ? 'fault' : 'metric', 'fdd'];
  const oldAttrs = previous && previous.attrs || {};
  const boundary = oldAttrs.fddOutput === out.column && oldAttrs.fddOutputSince
    ? oldAttrs.fddOutputSince : outputSince;
  const attrs = Object.fromEntries(OFDD_RESULT_ATTRS.map((k) => [k, '']));
  Object.assign(attrs, {
    dis, markers: markers.join(','), kind: 'Number', unit: out.unit,
    siteRef: siteId, equipRef: equipId, ruleRef: rule.id,
    fddWindowHours: String(windowHours), fddOutput: out.column,
    fddStatus: out.status, fddReason: out.reason || '', fddLastRun: runIso, fddOutputSince: boundary,
    fddCoverageHours: out.coverage == null ? '' : String(out.coverage),
    fddSensorFaultHours: sensorFaultHours ? JSON.stringify(sensorFaultHours) : '',
    fddOccSource: occSource || '', equipUuid: equipRec.uuid || '',
    sensorRef: sensor ? sensor.series_id : '', roleRef: sensor ? sensor.sensor_role : '',
    fddSummary: sensor ? 'sensor' : 'equip',
  });
  return [
    { uuid, name, layer: 'automation', pointType: 'POINT', attrs: {
      application_id: APP_ID, type: 'fdd-result', label: rule.id, group_key: siteEquipLabel(siteId, equipId),
      description: rule.description || rule.id, units: out.unit } },
    { uuid, name, layer: 'model', attrs },
  ];
}
// ---- fault timeline (see the header) ---------------------------------------------------------
const timelineUuid = (key, ruleId, seriesId = '') => nameUuid(`${key}:${ruleId}${seriesId ? `:${seriesId}` : ''}:timeline`);

/**
 * Timeline rows (engine.timeline) -> the samples to publish: [{ ms, value: 1 | 0 }], oldest first.
 * Skipped (= not assessed, nothing written): held_seconds 0 (last sample, gap over MAX_GAP_HOURS), a null flag,
 * a timestamp for which assessed(ms) is false (a required input missing), and anything at or before `after` (already written).
 * Sensor sweeps use SQL's assessed intervals, including silence, and combine their overlap on the pack grid.
 * @param {any[]} rows @param {{ assessed?: ((ms: number) => boolean) | null, after?: number, equipId?: string, stepSec?: number, seriesId?: string | null }} [o]
 */
function timelineSamples(rows, { assessed, after = -Infinity, equipId, stepSec = 300, seriesId = null } = {}) {
  if (rows?.some((row) => typeof row.sensor_role === 'string')) {
    return sweepTimelineSamples(rows, equipId, after, stepSec, seriesId);
  }
  const out = [];
  for (const r of rows || []) {
    if (equipId != null && r.equipment_id !== equipId) continue;
    const ms = Math.round(Number(r.ts_epoch) * 1000);
    if (!Number.isFinite(ms) || ms <= after) continue;
    if (!(Number(r.held_seconds) > 0) || r.confirmed == null) continue;
    if (assessed && !assessed(ms)) continue;
    out.push({ ms, value: Number(r.confirmed) === 1 ? 1 : 0 });
  }
  return out.sort((a, b) => a.ms - b.ms);
}

/** Collapse overlapping sensor intervals into one equipment lane on the pack grid. */
function sweepTimelineSamples(rows, equipId, after, stepSec, seriesId = null) {
  const events = new Map();
  const add = (ms, assessed, faults) => {
    const event = events.get(ms) || { assessed: 0, faults: 0 };
    event.assessed += assessed;
    event.faults += faults;
    events.set(ms, event);
  };
  for (const row of rows) {
    if ((equipId != null && row.equipment_id !== equipId) || (seriesId != null && row.series_id !== seriesId)) continue;
    const start = Math.round(Number(row.ts_epoch) * 1000);
    const end = start + Math.round(Number(row.held_seconds) * 1000);
    if (!Number.isFinite(end) || end <= start || end <= after || row.confirmed == null) continue;
    const fault = Number(row.confirmed) === 1 ? 1 : 0;
    add(start, 1, fault);
    add(end, -1, -fault);
  }
  const step = Math.max(1, Math.round(stepSec * 1000));
  const times = [...events.keys()].sort((a, b) => a - b);
  const samples = [];
  let assessed = 0, faults = 0;
  for (let i = 0; i + 1 < times.length; i++) {
    const start = times[i], next = times[i + 1];
    const event = events.get(start);
    assessed += event.assessed;
    faults += event.faults;
    if (assessed <= 0) continue;
    const value = faults > 0 ? 1 : 0;
    if (start > after) samples.push({ ms: start, value });
    for (let ms = Math.floor(Math.max(start, after) / step) * step + step; ms < next; ms += step) {
      samples.push({ ms, value });
    }
  }
  return samples;
}

/** The two records (automation + model) of an equip + rule's timeline point; `through` (ms) = newest sample written so far. */
function timelineRecords({ equipRec, siteId, rule, shared, windowHours, key, runIso, through, sensor = null }) {
  const equipId = shared.idOf(equipRec);
  const uuid = timelineUuid(key, rule.id, sensor && sensor.series_id);
  const dis = `${(equipRec.attrs || {}).dis || equipRec.name} ${rule.id} fault timeline`;
  const name = `${siteEquipLabel(siteId, equipId)}/${rule.id}${sensor ? `/${sensor.name || sensor.series_id}` : ''}/timeline`;
  const attrs = { dis, markers: ['point', 'his', 'fault_timeline'].join(','), kind: 'Number', unit: '',
    siteRef: siteId, equipRef: equipId, ruleRef: rule.id, fddKind: 'fault-timeline', fddTimelineOf: sensor
      ? sensorResultUuid(key, rule.id, sensor.series_id) : resultUuid(key, rule.id),
    fddWindowHours: String(windowHours), fddLastRun: runIso };
  if (equipRec.uuid) attrs.equipUuid = equipRec.uuid;
  if (sensor) { attrs.sensorRef = sensor.series_id; attrs.roleRef = sensor.sensor_role; }
  if (Number.isFinite(through)) attrs.fddTimelineThrough = new Date(through).toISOString();
  return [
    { uuid, name, layer: 'automation', pointType: 'POINT', attrs: {
      application_id: APP_ID, type: 'fdd-fault-timeline', label: `${rule.id} timeline`, group_key: siteEquipLabel(siteId, equipId),
      description: `${rule.id} confirmed fault per assessed timestamp: 1 fault, 0 ok, no sample = not assessed`, units: '' } },
    { uuid, name, layer: 'model', attrs },
  ];
}

module.exports = {
  nameUuid, resultKey, resultUuid, sensorResultUuid, timelineUuid, timelineSamples, timelineRecords,
  resultValue, equipmentResult, resultRecords, metricUnit, OFDD_RESULT_ATTRS, FAULT_COLS, siteEquipLabel,
};
