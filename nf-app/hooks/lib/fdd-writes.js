const { errText } = require('./fdd-shared.js');
const { OFDD_RESULT_ATTRS } = require('./fdd-results.js');

function staleRecord(rec, reason, runIso) {
  const attrs = { ...Object.fromEntries(OFDD_RESULT_ATTRS.map((k) => [k, ''])), ...(rec.attrs || {}) };
  attrs.fddCoverageHours = '';
  attrs.fddSensorFaultHours = '';
  attrs.fddStatus = 'stale'; attrs.fddReason = reason; attrs.fddLastRun = runIso;
  return { uuid: rec.uuid, name: rec.name, layer: 'model', attrs };
}
const WRITE_MAX_RECORDS = 500;          // records (metadata) or points (values) per call
const WRITE_MAX_BYTES = 512 * 1024;     // JSON payload cap per call
const RETRY_ATTEMPTS = 3;               // 429/503 only
const RETRY_BASE_MS = 500;
const httpStatus = (e) => Number((e && ((e.response && e.response.status) || e.status || e.statusCode)) || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Split items into chunks of at most maxCount items and about maxBytes of JSON (a single big item stands alone). */
function chunkBySize(items, maxCount = WRITE_MAX_RECORDS, maxBytes = WRITE_MAX_BYTES) {
  const chunks = [];
  let cur = [];
  let bytes = 0;
  for (const it of items) {
    const n = JSON.stringify(it).length + 1;
    if (cur.length && (cur.length >= maxCount || bytes + n > maxBytes)) { chunks.push(cur); cur = []; bytes = 0; }
    cur.push(it);
    bytes += n;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/**
 * One POST with retry: only 429/503 are retried (at most RETRY_ATTEMPTS attempts, exponential backoff);
 * any other error (400, 500, network) fails at once. counter.n counts every request actually sent.
 */
async function postRetry(http, url, body, counter, baseMs) {
  for (let attempt = 1; ; attempt++) {
    counter.n++;
    try {
      return await http.post(url, body);
    } catch (e) {
      const st = httpStatus(e);
      if ((st !== 429 && st !== 503) || attempt >= RETRY_ATTEMPTS) throw e;
      await sleep(baseMs * 2 ** (attempt - 1));
    }
  }
}

/** Flush the queued metadata + values; fills summary.written / errors / requests. Never throws. */
async function flushWrites(http, queue, summary, log, baseMs) {
  const counters = { metadata: { n: 0 }, data: { n: 0 } };
  const failedMeta = new Set();     // uuids whose metadata could not be written
  for (const chunk of chunkBySize(queue.meta)) {
    try {
      const res = await postRetry(http, '/api/v1/point/points', { points: chunk }, counters.metadata, baseMs); const data = res && res.data;
      for (const r of (data && data.results) || []) if (r && r.success === false && r.uuid) failedMeta.add(r.uuid);
    } catch (e) {
      for (const r of chunk) failedMeta.add(r.uuid);
      log(`result metadata: ${chunk.length} records failed: ${errText(e)}`);
    }
  }
  if (failedMeta.size) log(`result metadata: ${failedMeta.size} points not written`);
  let failedData = 0;
  // a point whose metadata failed is not written to (it may not exist); it is already counted as an error
  const pending = queue.values.filter((v) => !failedMeta.has(v.uuid))
    .map((v) => ({ uuid: v.uuid, values: [{ ts: v.ts, real: v.value }] }));
  // fault timelines: one entry per point with all its new samples, in the same batched AddData calls
  const seriesByUuid = new Map((queue.series || []).filter((s) => !failedMeta.has(s.uuid)).map((s) => [s.uuid, s]));
  for (const s of seriesByUuid.values()) pending.push({ uuid: s.uuid, values: s.values });
  const wrote = new Set();            // timeline uuids whose samples reached NF
  for (const chunk of chunkBySize(pending)) {
    try {
      const res = await postRetry(http, '/api/v1/points/data', { points: chunk }, counters.data, baseMs); const data = res && res.data;
      if (data && data.success === false) throw new Error('AddData success=false');
      for (const x of chunk) { if (seriesByUuid.has(x.uuid)) wrote.add(x.uuid); else summary.written++; }
    } catch (e) {
      failedData += chunk.length;
      log(`result values: ${chunk.length} points failed: ${errText(e)}`);
    }
  }
  // advance each timeline's fddTimelineThrough only now that its samples are in NF (a failed AddData is retried next run)
  const advance = [...seriesByUuid.values()].filter((s) => wrote.has(s.uuid));
  for (const chunk of chunkBySize(advance.map((s) => s.record))) {
    try { await postRetry(http, '/api/v1/point/points', { points: chunk }, counters.metadata, baseMs); }
    catch (e) { failedData += chunk.length; log(`timeline watermark: ${chunk.length} records failed (those samples are written again next run): ${errText(e)}`); }
  }
  summary.timeline = { points: advance.length, samples: advance.reduce((a, s) => a + s.values.length, 0) };
  summary.errors += failedMeta.size + failedData;
  summary.requests = { metadata: counters.metadata.n, data: counters.data.n };
}

module.exports = {
  staleRecord, chunkBySize, postRetry, flushWrites, WRITE_MAX_RECORDS, WRITE_MAX_BYTES, RETRY_ATTEMPTS, RETRY_BASE_MS,
};
