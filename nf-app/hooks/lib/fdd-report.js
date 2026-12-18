const FAN_BINDING_REASON = "no covered time: bind this unit's supply fan status or command (its run proof resolves only through the feeding equipment)";
function noFanBinding(r, proof, out, gateOn) {
  if (!gateOn || !proof || !proof.found || proof.tier !== 'feeder') return false;
  if (out.status !== 'not-assessed' || out.coverage !== 0) return false;
  const roles = [...(r.required || []), ...(r.optional || [])];
  return roles.includes('supply_fan_operating_status') || roles.includes('supply_fan_command');
}
function runProofGateOn(rule, ruleTpl, tunedHere) {
  if (!rule || rule.operating_status !== 'gated') return false;
  const rp = tunedHere && tunedHere.parameters && tunedHere.parameters.rule_params;
  const layers = rp && rp.overrides ? [rp.overrides.equip, rp.overrides.site] : [];
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    const v = layer.require_run_proof !== undefined ? layer.require_run_proof : layer.require_operational_gate;
    if (v !== undefined && v !== null) return Number(v) >= 0.5;
  }
  const ctrl = (ruleTpl && ruleTpl.controls) || {};
  const shipped = ctrl.require_run_proof || ctrl.require_operational_gate;
  return shipped ? Number(shipped.default) >= 0.5 : true;
}
function modelProblemOf(model) {
  const r = model.read || { records: 0, total: null };
  const read = `${r.records} model records read${r.total != null ? ` of totalCount ${r.total}` : ''}`;
  const counts = `${model.sites.length} sites, ${model.equips.length} equipment, ${model.points.length} points`;
  if (!model.equips.length) {
    const had = model.results.size;
    return had
      ? `model incomplete: 0 equipment resolved from the model layer (${counts}; ${read}) although ${had} published results exist; `
        + 'the model layer was not read completely or its equipment records are gone'
      : `model empty: 0 equipment resolved from the model layer (${counts}; ${read}); model the site's equipment in NF (Haystack) first`;
  }
  if (!model.points.length) {
    return `model incomplete: ${model.equips.length} equipment but 0 points loaded (${counts}; ${read}); `
      + `${model.sites.length ? 'the per-site point query returned nothing' : 'no SITE record was found, so no points were queried'}`;
  }
  return null;
}

/** Always-logged run report: engine and window, input freshness, evaluated / written / skipped / stale with reasons. */
function runReport(s, windowHours) {
  const tally = (items, f) => Object.entries(items.reduce((a, x) => ({ ...a, [f(x)]: (a[f(x)] || 0) + 1 }), {}))
    .map(([k, n]) => `${k} x${n}`).join('; ') || 'none';
  const fr = s.source_freshness;
  const age = (m) => (m == null ? '' : ` (${m} min ago)`);
  const lines = [
    `open-fdd run: engine ${s.engine}, data window ${s.window.from} .. ${s.window.to} (${windowHours} h); `
    + `newest input sample in the ${s.engine} source ${fr.newest_sample || 'not read'}${age(fr.age_minutes)}, `
    + `NF latest value ${fr.nf_latest || 'none'}${age(fr.nf_latest_age_minutes)}`,
    `open-fdd counts: eligible ${s.eligible}, evaluated ${s.equips}, written ${s.written}, skipped ${s.skipped.length}, stale ${s.reported_stale ?? s.status.stale} (equipment ${s.status.stale}, sensor ${s.sensor_results.stale || 0}); `
    + `skipped by reason: ${tally(s.skipped, (x) => x.kind)}; stale by reason: ${Object.entries(s.stale_reasons).map(([k, n]) => `${k} x${n}`).join('; ') || 'none'}`,
  ];
  if (s.assumed_feeders) lines.push(`open-fdd run proof: ${s.assumed_feeders} VAVs use the site's only AHU (no airRef)`);
  if (s.airref_hint) lines.push(`open-fdd run proof: ${s.airref_hint}`);
  for (const x of s.skipped.slice(0, 20)) lines.push(`open-fdd skipped ${x.site ? `${x.site}/` : ''}${x.equip}: ${x.detail}`);
  if (s.skipped.length > 20) lines.push(`open-fdd skipped: ${s.skipped.length - 20} more equips (same format)`);
  if (s.failure) lines.push(`open-fdd FAILED: ${s.failure}`);
  return lines;
}

module.exports = { FAN_BINDING_REASON, noFanBinding, runProofGateOn, modelProblemOf, runReport };
