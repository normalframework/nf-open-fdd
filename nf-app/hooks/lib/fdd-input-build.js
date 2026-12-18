const { siPlan } = require('./fdd-si.js');

// ---- rule inputs ----------------------------------------------------------------------
/** The point that feeds each bound role of the runnable rules (best match = first). */
function roleInputs(rows) {
  const roles = {};
  for (const r of rows) for (const role of [...r.required, ...r.optional]) {
    const p = r.bound[role] && r.bound[role][0];
    if (p && !roles[role]) roles[role] = p;
  }
  return roles;
}

/** Site-wide input_point rows for every bound role on runnable rules (#1949). */
function siteInputPoint(model, shared, pack) {
  const rows = [];
  const seen = new Set();
  for (const equipRec of model.equips) {
    const equipId = shared.idOf(equipRec);
    const siteId = (equipRec.attrs || {}).siteRef || '';
    const bound = shared.equipRules(equipRec, model, shared.catalog).filter((r) => pack.rules[r.rule.id]);
    const roles = roleInputs(bound);
    for (const [role, p] of Object.entries(roles)) {
      if (!p || !p.uuid) continue;
      const key = `${siteId}\0${equipId}\0${role}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ site_id: siteId, equipment_id: equipId, role, point_id: p.uuid });
    }
  }
  return rows;
}

/** Rows for one site (equipment ids can repeat across sites). */
function inputPointForSite(siteBindings, siteId) {
  return siteBindings.filter((r) => (r.site_id || '') === (siteId || ''))
    .map(({ equipment_id, role, point_id }) => ({ equipment_id, role, point_id }));
}

/**
 * Shared outdoor-air bindings on one site: use one OAT-METEO SQL render so equip overrides cannot diverge (#1949).
 * @returns {{ tuning: any, conflict: boolean, shared: boolean }}
 */
function oatMeteoTuningForEquip(siteBindings, siteId, equipId, roles, tuning, log) {
  const tuned = tuning.forRule(siteId, equipId, 'OAT-METEO');
  const oat = roles.outdoor_air_intake_temperature;
  if (!oat || !oat.uuid) return { tuning: tuned, conflict: false, shared: false };
  const peers = siteBindings.filter((b) => (b.site_id || '') === (siteId || '')
    && b.role === 'outdoor_air_intake_temperature' && b.point_id === oat.uuid);
  const equipIds = [...new Set(peers.map((p) => p.equipment_id))].sort();
  if (equipIds.length <= 1) return { tuning: tuned, conflict: false, shared: false };
  const canonical = equipIds[0];
  const hashes = new Set(equipIds.map((id) => {
    const t = tuning.forRule(siteId, id, 'OAT-METEO');
    return (t && t.configHash) || '';
  }));
  const conflict = hashes.size > 1;
  if (conflict) {
    log(`${siteId || 'site'} OAT-METEO: ${equipIds.length} AHUs share point ${oat.uuid} but use different tuning; `
      + `running the render from ${canonical}`);
  }
  const canonicalTuning = tuning.forRule(siteId, canonical, 'OAT-METEO');
  return { tuning: equipId === canonical ? tuned : canonicalTuning, conflict, shared: true };
}

/** Engine input for one equip: history on the grid, weather, unit catalog for the SV rules. */
function buildInput({ equipId, siteId, roles, hist, grid, pack, si, occ, zsf }) {
  si = si || siPlan(roles, null);
  const conv = (role, v) => (si.convert[role] ? si.convert[role](v) : v);
  const contract = pack.contract.history.filter((c) => c.name !== 'equipment_id' && c.name !== 'timestamp_utc');
  const history = [];
  for (const ts of grid) {
    const row = { equipment_id: equipId, ts };
    let any = false;
    for (const [role, p] of Object.entries(roles)) {
      const v = hist[p.uuid].get(ts);
      const x = v != null ? conv(role, v) : null;
      if (x != null) { row[role] = x; any = true; }
    }
    if (any) {                           // a timestamp with no data at all is a gap, not zeros
      if (occ) row.occupancy_status = occ(ts) ? 1 : 0;   // synthesized from the schedule (occ is only passed when no occupancy_status point is bound)
      if (zsf) { const f = zsf(ts); row.zone_satisfied_fraction = f == null ? null : f; }   // the site's zone fraction; unknown is an explicit null (the Parquet store keeps it, so it replaces a value an earlier run wrote)
      history.push(row);
    }
  }
  const weather = [];
  for (const ts of grid) {
    const w = { ts };
    let any = false;
    for (const role of ['outdoor_air_intake_temperature', 'weather_service_air_temperature', 'weather_service_air_dew_point_temperature']) {
      const p = roles[role];
      const v = p && hist[p.uuid].get(ts);
      const x = v != null ? conv(role, v) : null;
      if (x != null) { w[role] = x; any = true; }
    }
    if (any) weather.push(w);
  }
  return {
    historyColumns: contract.map((c) => ({ name: c.name, type: c.type })),
    history,
    weather,
  };
}

/** Long-form sweep input. Each physical point keeps its own identity and SI conversion. */
function buildSensorInput({ equipId, sensors, hist, grid, catalog, log, warned }) {
  const sensorSeries = [];
  const sensorHistory = [];
  const skipped = {};
  for (const sensor of sensors) {
    const role = sensor.role;
    const point = sensor.point;
    const si = siPlan({ [role]: point }, catalog, log, warned);
    if (si.skipped.has(role)) { skipped[role] = (skipped[role] || 0) + 1; continue; }
    const unit = si.unit[role] != null ? si.unit[role] : point.units || '';
    sensorSeries.push({ uuid: point.uuid, role, unit });
    const samples = hist[point.uuid];
    if (!samples) continue;
    for (const ts of grid) {
      const raw = samples.get(ts);
      if (raw == null) continue;
      const value = si.convert[role] ? si.convert[role](raw) : raw;
      if (value == null || !Number.isFinite(value)) continue;
      sensorHistory.push({ equipment_id: equipId, series_id: point.uuid, sensor_role: role, unit, ts, value });
    }
  }
  return { sensorSeries, sensorHistory, skipped };
}
function epochGrid(from, to, step) {
  const stepMs = step * 1e3;
  const grid = [];
  for (let t = Math.floor(from / stepMs) * stepMs; t < to; t += stepMs) grid.push(t);
  return grid;
}

module.exports = {
  roleInputs, buildInput, buildSensorInput, siteInputPoint, inputPointForSite, oatMeteoTuningForEquip, epochGrid,
};
