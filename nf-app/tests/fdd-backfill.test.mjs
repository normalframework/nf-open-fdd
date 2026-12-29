// node --test nf-app/tests/fdd-backfill.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { planBackfillChunk, isWindowCovered } from "../hooks/lib/fdd-backfill.js";
import { backfillAfter, clipBackfillSamples, backfillThrough } from "../hooks/lib/fdd-run.js";

const step = 300;
const t0 = Date.parse("2026-11-02T00:00:00Z");
const t1 = Date.parse("2026-12-29T00:00:00Z");

function align(ms) {
  return Math.floor(ms / (step * 1000)) * step * 1000;
}

test("planBackfillChunk walks the range in 24 h steps and finishes with done", () => {
  let cursor = t0;
  let chunks = 0;
  for (;;) {
    const p = planBackfillChunk({ cursorMs: cursor, fromMs: t0, toMs: t1, chunkHours: 24, stepSec: step });
    assert.ok(p.chunkToMs > p.chunkFromMs || p.done);
    chunks += 1;
    if (p.done) {
      assert.equal(p.nextCursorMs, align(t1));
      break;
    }
    cursor = p.nextCursorMs;
    assert.ok(chunks < 90, "expected about 58 chunks, not unbounded");
  }
  assert.ok(chunks >= 57 && chunks <= 59, `got ${chunks} day chunks`);
});

test("isWindowCovered skips only when samples span the chunk", () => {
  const from = t0;
  const to = t0 + 86400e3;
  assert.equal(isWindowCovered(null, from, to, step), false);
  assert.equal(isWindowCovered({ n: 5, tmin: new Date(from + 600e3), tmax: new Date(to - step * 1000) }, from, to, step), true);
  assert.equal(isWindowCovered({ n: 3, tmin: new Date(to - 3600e3), tmax: new Date(to - 60e3) }, from, to, step), false);
});

test("backfill clip keeps samples inside the chunk and preserves watermark max", () => {
  const bf = { timelinesOnly: true, chunkFromMs: t0, chunkToMs: t0 + 86400e3 };
  const prev = Date.parse("2026-12-27T00:00:00Z");
  const samples = [
    { ms: t0 + 300e3, value: 1 },
    { ms: t0 + 86400e3, value: 0 },
    { ms: t0 + 90000e3, value: 1 },
  ];
  const clipped = clipBackfillSamples(samples, bf);
  assert.deepEqual(clipped.map((s) => s.ms), [t0 + 300e3]);
  assert.equal(backfillThrough(prev, clipped), prev);
  assert.equal(backfillAfter(bf, prev, step), t0 - step * 1000);
});
