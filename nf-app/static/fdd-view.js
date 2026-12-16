// FDD tab view model: which rules the selected equipment has, their result status, the summary strip, the
// faults-first order, and the view state kept in the page URL. Pure functions (no DOM), so node tests run them in a vm
// like the other static scripts; app.js renders what they return. Layout only: no rule math lives here.
//
// Statuses (one per rule row):
//   fault         the hook's latest result is a confirmed fault (fault hours > 0)
//   metric        a statistic rule (AVG-ZONE-TEMP, ...; markers fdd + metric) wrote a value: shown with its unit, never a
//                 fault and never insufficient (#1775)
//   pass          assessed, no fault
//   skipped       the rule did not run here: no run proof, missing inputs, a rule that reads meter data, ...
//   insufficient  ran without enough data: no covered time (equipment off the whole window), stale or missing input data,
//                 or no result written yet
// Needs: model.js (has), fdd.js (equipRules rows passed in).

/** @typedef {{ ruleId: string, equipId: string, rule: any, row: any, result: any, status: string, faultHours: number|null, reason: string, correlation: any, value: number|null, unit: string }} FddEntry */

const FDD_STATUSES = Object.freeze(["fault", "insufficient", "metric", "pass", "skipped"]);
const FDD_STATUS_LABELS = Object.freeze({ fault: "Faults", metric: "Metrics", pass: "Pass", skipped: "Skipped", insufficient: "Insufficient" });

/** True for a metric rule's result point (markers fdd + metric; the hook never gives it the fault marker). */
function fddIsMetricResult(result) {
  if (!result) return false;
  const tags = Array.isArray(result.tags) ? result.tags
    : String(((result.rec && result.rec.attrs) || {}).markers || "").split(",").map((m) => m.trim());
  return tags.includes("metric") && !tags.includes("fault");
}

/** A plain-language reason for a result that is not a fault / pass, from the hook's attrs (fddStatus, fddReason). */
function fddPlainReason(attrs = {}, row = null) {
  const reason = String(attrs.fddReason || "");
  if (/^no_run_proof/.test(reason)) return "no run proof: no fan / pump status or command on this equipment or the one feeding it";
  if (attrs.fddStatus === "stale") return "input data is stale (no recent samples)";
  if (/not running|no covered|covered time/i.test(reason)) return "equipment off the whole window (nothing to assess)";
  if (/sensor not assessed/i.test(reason)) return "sensor not assessed (no covered time)";
  if (reason) return reason.replace(/_/g, " ");
  if (row && row.pointInputs === false) return "uses utility / meter data, not points";
  if (row && !row.runnable && row.missing && row.missing.length) return `missing inputs: ${row.missing.join(", ")}`;
  return "";
}

/** Status + fault hours of one rule row on one equipment. `result` = the hook's summary result point (or null). */
function fddEntryOf(row, result) {
  const attrs = (result && result.rec && result.rec.attrs) || {};
  const latest = result ? (result.latest ? (result.latest.double ?? result.latest.real) : null) : null;
  const metric = fddIsMetricResult(result);
  const hoursOut = attrs.fddOutput === "fault_hours" || (result && (result.units === "h" || attrs.unit === "h"));
  const faultHours = latest == null || !Number.isFinite(Number(latest)) ? null
    : hoursOut ? Number(latest) : attrs.fddWindowHours ? Number(latest) * Number(attrs.fddWindowHours) / 100 : null;
  let status;
  if (!row.runnable) status = "skipped";
  else if (!result) status = "insufficient";
  else if (attrs.fddStatus === "not-assessed") status = /^no_run_proof/.test(String(attrs.fddReason || "")) ? "skipped" : "insufficient";
  else if (attrs.fddStatus === "stale") status = "insufficient";
  else if (metric) status = latest == null || !Number.isFinite(Number(latest)) ? "insufficient" : "metric";
  else if (attrs.fddStatus === "fault" || (latest != null && Number(latest) > 0)) status = "fault";
  else if (latest == null) status = "insufficient";
  else status = "pass";
  const reason = status === "fault" || status === "pass" || status === "metric" ? ""
    : (fddPlainReason(attrs, row) || (result ? (metric ? "no value written yet" : "") : "no result written yet"));
  const correlation = status === "fault" ? fddCorrelationOf(attrs) : null;
  // a metric's unit: the point's SI unit, else (5.0.21 points were written without one) the output column's unit
  const metricUnits = typeof FDD_METRIC_UNITS === "undefined" ? {} : FDD_METRIC_UNITS;
  const unit = metric ? String(attrs.unit || (result && result.units) || metricUnits[attrs.fddOutput] || "") : "";
  return { ruleId: row.rule.id, equipId: idOf(row.equip), rule: row.rule, row, result, status,
    faultHours: status === "skipped" || metric ? null : faultHours, reason, correlation,
    value: status === "metric" ? Number(latest) : null, unit };
}

/** Parsed fddCorrelation, or null. A secondary symptom stays a fault; this only names the sensor fault it overlaps. */
function fddCorrelationOf(attrs = {}) {
  const raw = attrs.fddCorrelation;
  if (!raw) return null;
  let parsed = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { return null; }
  }
  if (!parsed || parsed.kind !== "secondary_symptom" || !Array.isArray(parsed.causes) || !parsed.causes.length) return null;
  return parsed;
}

/** One line for the fault list. Empty when this fault is not a secondary symptom. */
function fddSymptomText(correlation) {
  if (!correlation || !correlation.causes || !correlation.causes.length) return "";
  return "Secondary symptom of " + correlation.causes.map((c) => `${c.rule_id} on ${c.role}`).join("; ");
}

/** A metric entry's value for display: SI unit -> the display system ("imperial" | "si") via ofddUnits, e.g. "69.2 °F". */
function fddMetricText(entry, system) {
  if (!entry || entry.status !== "metric" || entry.value == null) return "";
  const shown = typeof ofddUnits === "undefined" ? { value: entry.value, unit: entry.unit } : ofddUnits.display(entry.value, entry.unit, system);
  const v = Number(shown.value);
  return `${Number.isFinite(v) ? String(Number(v.toFixed(2))) : "–"}${shown.unit ? ` ${shown.unit}` : ""}`;
}

/** Faults first. Among faults, a secondary symptom sorts after faults that are not symptoms, then by fault hours. @param {FddEntry[]} entries */
function fddSortEntries(entries) {
  const rank = (s) => FDD_STATUSES.indexOf(s);
  const symptom = (e) => (e.correlation ? 1 : 0);
  return [...entries].sort((a, b) => rank(a.status) - rank(b.status)
    || (a.status === "fault" ? symptom(a) - symptom(b) || (b.faultHours ?? 0) - (a.faultHours ?? 0) : 0)
    || a.ruleId.localeCompare(b.ruleId));
}

/** Counts and fault hours per status for the summary strip. @param {FddEntry[]} entries */
function fddSummary(entries) {
  const out = Object.fromEntries(FDD_STATUSES.map((s) => [s, { count: 0, hours: 0 }]));
  for (const e of entries) {
    out[e.status].count++;
    if (e.faultHours != null && Number.isFinite(e.faultHours)) out[e.status].hours += e.faultHours;
  }
  return out;
}

/**
 * Rows on screen: a chip filter shows that status only; otherwise faults and insufficient rows, with metric, pass and
 * skipped behind "show all". Returns { shown, hidden } (hidden = how many rows "show all" would add).
 * @param {FddEntry[]} entries @param {{ filter?: string, showAll?: boolean }} [o]
 */
function fddVisibleEntries(entries, { filter = "", showAll = false } = {}) {
  const sorted = fddSortEntries(entries);
  if (filter && FDD_STATUSES.includes(filter)) return { shown: sorted.filter((e) => e.status === filter), hidden: 0 };
  const collapsed = (e) => e.status === "metric" || e.status === "pass" || e.status === "skipped";
  return { shown: showAll ? sorted : sorted.filter((e) => !collapsed(e)), hidden: showAll ? 0 : sorted.filter(collapsed).length };
}

/** View state in the page URL (with the range keys charts.js keeps there): ?fdd.equip=&fdd.rule=&fdd.filter= */
function fddUrlState(search = typeof location === "undefined" ? "" : location.search) {
  const q = new URLSearchParams(search);
  const filter = q.get("fdd.filter") || "";
  return { equip: q.get("fdd.equip") || "", rule: q.get("fdd.rule") || "", filter: FDD_STATUSES.includes(filter) ? filter : "" };
}
/** The URL with this view state written (empty values removed). */
function fddUrlWith(href, { equip = "", rule = "", filter = "" } = {}) {
  const url = new URL(href);
  for (const [k, v] of [["fdd.equip", equip], ["fdd.rule", rule], ["fdd.filter", filter]]) {
    if (v) url.searchParams.set(k, v); else url.searchParams.delete(k);
  }
  return url.toString();
}

/**
 * The rule's shipped SI thresholds for the expanded row (the tuner drawer shows and edits this site's values): one entry per
 * tuning control (label, SI value, SI unit) from the plot-spec rule_tuning templates, else the catalog's raw parameters.
 * @param {any} rule catalog rule @param {Record<string, any>|null} [controls] plot-spec rule_tuning.rules[id].controls
 */
function fddSiParameters(rule, controls = null) {
  const units = {
    degC: "°C", DEG_C: "°C", "degC/h": "°C/h", "K-PER-HR": "K/h", delta_degC: "K", K: "K",
    frac: "(fraction 0-1)", pct: "%", PERCENT: "%", L_per_s: "L/s", "L-PER-SEC": "L/s",
    Pa: "Pa", PA: "Pa", min: "min", MIN: "min", s: "s", h: "h", HR: "h", PPM: "ppm", "KiloW-HR": "kWh",
  };
  if (controls && Object.keys(controls).length) {
    return Object.values(controls).filter((c) => typeof c.default === "number")
      .map((c) => ({ name: c.label || c.key, key: c.key, value: Number(c.default.toFixed(4)), unit: units[c.unit] ?? (c.unit || "") }));
  }
  const p = (rule && rule.parameters) || {};
  return Object.entries(p).filter(([, v]) => typeof v === "number").map(([k, v]) => ({ name: k, key: k, value: Number(v.toFixed(4)), unit: "" }));
}

/** Hours in human form: 18.08 -> "18 h 05 min", 0.25 -> "15 min", 30 -> "30 h 00 min"; "–" when unknown. */
function fddFormatHours(hours) {
  const h = Number(hours);
  if (hours == null || !Number.isFinite(h) || h < 0) return "–";
  const total = Math.round(h * 60);
  const whole = Math.floor(total / 60), min = total % 60;
  return whole ? `${whole} h ${String(min).padStart(2, "0")} min` : `${min} min`;
}

/**
 * Fault episodes from a fault lane [[ms, 1 | 0 | null]]: runs of 1 samples. An episode ends at the first non-1 sample, and the
 * last one lasts one sample step. Longest first; `shown` is capped at `max`, `more` is how many were left out.
 * @param {Array<[number, number|null]>} lane @param {number} [max]
 */
function fddEpisodes(lane, max = 5) {
  const pts = (lane || []).filter((s) => s && Number.isFinite(Number(s[0]))).map((s) => [Number(s[0]), s[1]]).sort((a, b) => a[0] - b[0]);
  const gaps = pts.slice(1).map((s, i) => s[0] - pts[i][0]).filter((g) => g > 0).sort((a, b) => a - b);
  const step = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  const all = [];
  let start = null;
  pts.forEach(([t, v], i) => {
    if (v === 1 && start == null) start = t;
    if (start != null && (v !== 1 || i === pts.length - 1)) {
      const end = v === 1 ? t + step : t;
      all.push({ startMs: start, durationMs: Math.max(0, end - start), hours: Math.max(0, end - start) / 3600e3 });
      start = null;
    }
  });
  all.sort((a, b) => b.durationMs - a.durationMs || a.startMs - b.startMs);
  const cap = Math.max(0, max);
  return { total: all.length, shown: all.slice(0, cap), more: Math.max(0, all.length - cap), totalHours: all.reduce((s, e) => s + e.hours, 0) };
}

// catalog control unit -> label shown for the SI value
const FDD_THRESHOLD_UNITS = Object.freeze({ MIN: "min", SEC: "s", HR: "h", PA: "Pa", DEG_C: "°C", K: "K", PERCENT: "%",
  "L-PER-SEC": "L/s", "KiloW-HR": "kWh", PPM: "ppm", "K-PER-HR": "K/h", NUM: "", unit: "", x: "" });

function fddRound(v) { return Number(Number(v).toFixed(4)); }

/**
 * Read-only threshold rows for the detail panel: one per tuning control of the rule (plot-spec rule_tuning), the SI value with the
 * unit, the display-system value in parentheses (ofddUnits), whether it is the shipped default and where it came from.
 * `effective` = the tuning hook's { params, sources } for this site / equipment, or null (shipped values).
 * Rules without controls give no rows; the caller says "fixed in the SQL".
 * @param {Record<string, any>|null} controls @param {{ params?: Record<string, number>, sources?: Record<string, string> }|null} [effective]
 * @param {string} [system] "imperial" | "si"
 */
function fddThresholdRows(controls, effective = null, system = "si") {
  const params = (effective && effective.params) || {}, sources = (effective && effective.sources) || {};
  const ou = typeof ofddUnits === "undefined" ? null : ofddUnits;
  return Object.values(controls || {}).map((c) => {
    const si = Number.isFinite(Number(params[c.key])) ? Number(params[c.key]) : c.default;
    const unit = FDD_THRESHOLD_UNITS[c.unit] ?? "";
    const isDefault = Math.abs(Number(si) - Number(c.default)) < 1e-9 * Math.max(1, Math.abs(Number(c.default)));
    const row = { key: c.key, name: c.label || c.key, si, unit, isDefault, source: sources[c.key] || (isDefault ? "shipped" : "site") };
    if (c.kind === "boolean") return { ...row, text: Number(si) ? "on" : "off", unit: "" };
    let text = `${fddRound(si)}${unit ? ` ${unit}` : ""}`;
    if (system === "imperial" && ou) {
      let shown = null;
      if (c.kind === "absolute_temperature") shown = ou.fromSI(si, "°C", "imperial");
      else if (c.kind === "temperature_difference" || c.kind === "temperature_rate") {
        const d = ou.deltaFromSI(si, "°C", "imperial");
        shown = { value: d.value, unit: c.kind === "temperature_rate" ? "°F/h" : "°F" };
      } else if (c.kind === "air_pressure" || c.kind === "hydronic_pressure") shown = ou.fromSI(si, "Pa", "imperial");
      else if (c.kind === "volumetric_flow") shown = ou.fromSI(si, "L/s", "imperial");
      if (shown && shown.value != null && shown.unit && shown.unit !== unit) text += ` (${fddRound(shown.value)} ${shown.unit})`;
    }
    return { ...row, text };
  });
}
