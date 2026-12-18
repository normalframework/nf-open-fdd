const ofddUnits = require('../../static/units.js');

const STRICT_QUANTITY = ['temperature', 'pressure', 'flow'];

/** Quantity a role carries, from its Haystack-style name (fdd-catalog roles). null = unitless/other. */
function roleQuantity(role, catalog) {
  const name = String(((catalog && catalog.roles && catalog.roles[role]) || {}).name || role);
  if (/request|count/.test(name)) return null;
  if (/temp|dew_?point|wet_?bulb/.test(name)) return 'temperature';
  if (/pressure/.test(name)) return 'pressure';
  if (/airflow|(^|[-_])flow($|[-_])/.test(name)) return 'flow';
  return null;
}

/** Units that already mean "a fraction 0-1" (not a percent). */
const FRACTION_UNIT = /^(ratio|fraction|frac|0-1|0\.\.1|0 to 1|unitless ratio)$/i;
const isBoolKind = (kind) => /^bool/i.test(String(kind || ''));

/**
 * Role scale (issue #1541) from the catalog (sql/fdd/role_scales.json -> fdd-catalog.json roles.<role>.scale):
 *   fraction | boolean | percent_rh | text | si:<unit>. null = the catalog does not declare one (legacy / tests).
 */
function roleScale(role, catalog) {
  const s = ((catalog && catalog.roles && catalog.roles[role]) || {}).scale;
  return typeof s === 'string' ? s : null;
}

/**
 * Per bound role: how to bring the point's values to the role's declared scale and which unit to declare.
 *   convert[role](v) -> value (null = reject this value); unit[role] -> unit string;
 *   skipped = roles that cannot be brought to their scale; scaled = roles divided by 100; bool = 0/1 roles.
 * The scales (sql/fdd/README.md, "Input contract"): the SQL rules never guess a scale by magnitude, so this is the
 * ONE place that decides, from the point's DECLARED unit and kind. hooks/lib/timescale.js applies exactly these
 * decisions (plan.scaled / plan.bool) in SQL.
 *   fraction  unit "%"/"percent" -> v/100; unit ratio/fraction/0-1 -> as is; kind Bool -> as is (0/1 is a valid
 *             fraction); NO unit (or any other unit) -> SKIPPED and logged, never guessed (a unitless 0-100
 *             command cannot be told from a 0-1 one).
 *   boolean   kind Bool -> as is; Number/Enum: a "%" unit is /100 first; the value must then lie in [0, 1]
 *             (a resampled 0/1 status is an on-fraction of the bucket) - anything outside is REJECTED (null), not
 *             thresholded and not rescaled: a 0-100 analog or an enum 1/2/3 is not 0/1 data.
 *   percent_rh / text / si:<unit>  physical quantity (humidity stays 0-100) or categorical: the SI conversion below.
 * A known unit is converted (degF -> degC, inH2O -> Pa, cfm -> L/s ...). An unknown or empty unit leaves the value
 * as it is (humidity, ppm, counts), except for temperature/pressure/flow roles: those are skipped, logged once per
 * point, never guessed.
 */
function siPlan(roles, catalog, log, warned) {
  const plan = { convert: {}, unit: {}, skipped: new Set(), scaled: new Set(), bool: new Set(), percent: new Set(), raised: new Set() };
  const skip = (role, p, why) => {
    plan.skipped.add(role);
    if (log && warned && !warned.has(p.uuid)) { warned.add(p.uuid); log(`${p.name || p.uuid}: role ${role} ${why}, role skipped`); }
  };
  for (const [role, p] of Object.entries(roles)) {
    const unit = p.units || '';
    const probe = ofddUnits.toSI(1, unit);
    const scale = roleScale(role, catalog);
    if (scale === 'PERCENT') {
      // Damper, valve and fan speed are PERCENT 0-100. A percent unit is already there. A 0-1 fraction unit is ×100.
      const pct = !!probe && probe.quantity === 'percent' && !/rh/i.test(unit);
      if (pct || isBoolKind(p.kind)) { plan.convert[role] = (v) => v; }
      else if (FRACTION_UNIT.test(unit)) { plan.convert[role] = (v) => v * 100; plan.raised.add(role); }
      else { skip(role, p, unit ? `is PERCENT 0-100 but unit "${unit}" is not a percent or fraction` : 'is PERCENT 0-100 but its point has no unit (0-100 or 0-1 cannot be told apart)'); continue; }
      plan.percent.add(role);
      plan.unit[role] = 'PERCENT';
      continue;
    }
    if (scale === 'PERCENT_RH') {
      plan.convert[role] = (v) => v;
      plan.unit[role] = '%';
      continue;
    }
    if (scale === 'fraction' || scale === 'boolean') {
      const pct = !!probe && probe.quantity === 'percent' && !/rh/i.test(unit);
      const bool = isBoolKind(p.kind);
      if (scale === 'fraction') {
        if (bool || FRACTION_UNIT.test(unit)) { plan.convert[role] = (v) => v; }
        else if (pct) { plan.convert[role] = (v) => v / 100; plan.scaled.add(role); }
        else { skip(role, p, unit ? `is a fraction 0-1 but unit "${unit}" is not a percent or fraction` : 'is a fraction 0-1 but its point has no unit (0-100 or 0-1 cannot be told apart)'); continue; }
        plan.unit[role] = 'fraction';
      } else {
        if (probe && !pct && !FRACTION_UNIT.test(unit)) { skip(role, p, `is a 0/1 status but unit "${unit}" is a ${probe.quantity}`); continue; }
        const div = !bool && pct;
        if (div) plan.scaled.add(role);
        plan.bool.add(role);
        plan.convert[role] = (v) => { const x = div ? v / 100 : v; return x >= -1e-9 && x <= 1 + 1e-9 ? Math.min(1, Math.max(0, x)) : null; };
        plan.unit[role] = 'bool';
      }
      continue;
    }
    const want = roleQuantity(role, catalog);
    if (probe) {
      if (want && probe.quantity !== want) { // e.g. a temperature role whose point says kPa: wrong binding, not ours to fix
        skip(role, p, `is a ${want} but unit "${unit}" is a ${probe.quantity}`);
        continue;
      }
      plan.convert[role] = (v) => { const r = ofddUnits.toSI(v, unit); return r ? r.value : v; };
      plan.unit[role] = probe.unit;
    } else if (want && STRICT_QUANTITY.includes(want)) {
      skip(role, p, `(${want}) has ${unit ? `unknown unit "${unit}"` : 'no unit'}`);
    } else {
      plan.unit[role] = unit;
    }
  }
  return plan;
}

module.exports = { STRICT_QUANTITY, roleQuantity, roleScale, siPlan, FRACTION_UNIT, isBoolKind };
