const { tsMs } = require('./fdd-shared.js');

function freshnessAgeMinutes(atMs, sampleMs) {
  if (sampleMs == null || !Number.isFinite(sampleMs)) return null;
  return Math.max(0, Math.round((atMs - sampleMs) / 60e3));
}
const maxOrNull = (list) => list.reduce((a, b) => (b == null ? a : a == null || b > a ? b : a), null);

/** Newest `latest.ts` (ms) over toPoint() records (NF's own latest value of each point); null when none has one. */
function newestLatest(points) {
  return maxOrNull((points || []).map((p) => (p && p.latest && p.latest.ts ? tsMs(p.latest.ts) : null)));
}

/** Newest bucket (ms) over the {uuid: Map(bucketMs -> value)} that fetchHistory returned; null when empty. */
function newestOfHistory(hist) {
  return maxOrNull(Object.values(hist).map((m) => maxOrNull([...m.keys()])));
}

module.exports = { freshnessAgeMinutes, newestLatest, newestOfHistory, maxOrNull };
