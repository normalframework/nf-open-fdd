// node --test nf-app/tests/chart-history-anonymous.test.mjs
// Wall-TV (read-only Caddy): Timescale history hook fills ranges NF point/data would truncate.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const scheduleSource = readFileSync(new URL("../static/schedule.js", import.meta.url), "utf8");
const chartsSource = readFileSync(new URL("../static/charts.js", import.meta.url), "utf8");

function chartsCtx() {
  const ctx = vm.createContext({ URL, URLSearchParams, Intl, Date, Math, Object, Number, String, Map, Set,
    location: { href: "https://nf.example.test/app/", search: "" },
    history: { pushState() {}, replaceState() {} } });
  ctx.globalThis = ctx;
  vm.runInContext(scheduleSource, ctx, { filename: "schedule.js" });
  vm.runInContext(chartsSource, ctx, { filename: "charts.js" });
  ctx.get = (name) => vm.runInContext(name, ctx);
  return ctx;
}

test("30 d preset resolves to 720 hours", () => {
  const c = chartsCtx();
  const now = Date.UTC(2026, 11, 27, 12);
  const r = c.get("resolveChartRange")({ preset: "30d" }, { nowMs: now });
  assert.equal(r.toMs - r.fromMs, 720 * 3600e3);
});

test("30 d range widens NF buckets so the 10 000-sample cap does not trim to about a week", async () => {
  const c = chartsCtx();
  const toMs = Date.parse("2026-12-29T00:00:00Z");
  const fromMs = toMs - 720 * 3600e3;
  let seenWindow = null;
  c.api = async (path) => {
    const q = new URL(path, "https://nf.example.test").searchParams;
    seenWindow = q.get("window");
    return { data: q.getAll("uuids").map((uuid) => ({ uuid, values: [{ ts: new Date(toMs - 86400e3).toISOString(), double: 1 }] })) };
  };
  const out = await c.get("fetchRange")([{ uuid: "p1", kind: "Number" }], { preset: "30d", resolvedBounds: { fromMs, toMs } }, { nowMs: toMs });
  assert.equal(Number.parseInt(seenWindow, 10), out.windowSec);
  assert.ok(out.windowSec >= 200, "bucket width grows with span (here ≥ ~4 min, usually 1 day)");
  assert.ok(out.windowSec * 10000 >= (toMs - fromMs) / 1000, "at most ~10k buckets cover the span");
});

test("read-only dashboard uses Timescale history before NF oldest sample (upgrade window)", async () => {
  const c = chartsCtx();
  const upgradeAt = Date.parse("2026-12-27T00:00:00Z");
  const fullFrom = Date.parse("2026-11-02T00:00:00Z");
  const toMs = Date.parse("2026-12-29T00:00:00Z");
  c.api = async (path) => {
    const q = new URL(path, "https://nf.example.test").searchParams;
    if (q.get("count") === "1") {
      return { data: q.getAll("uuids").map((uuid) => ({ uuid, values: [{ ts: new Date(upgradeAt).toISOString(), double: 1 }] })) };
    }
    const from = Date.parse(q.get("from"));
    return { data: q.getAll("uuids").map((uuid) => ({
      uuid,
      values: from >= upgradeAt ? [{ ts: new Date(upgradeAt).toISOString(), double: 2 }] : [],
    })) };
  };
  c.globalThis.ofddTimescaleOldest = async () => ({
    ok: true, complete: true, oldest: { "sensor-1": new Date(fullFrom).toISOString() },
  });
  let tsCalls = 0;
  c.globalThis.ofddTimescaleHistory = async ({ uuids, fromMs, toMs }) => {
    tsCalls += 1;
    assert.deepEqual(uuids, ["sensor-1"]);
    assert.equal(fromMs, fullFrom);
    assert.ok(toMs >= upgradeAt);
    return {
      ok: true, bucket: "1 day",
      rows: [{ point_uuid: "sensor-1", bucket: new Date(fullFrom).toISOString(), avg: 55, max: 55, n: 24 }],
    };
  };
  const range = await c.get("resolveChartSelection")([{ uuid: "sensor-1" }], { preset: "all" }, { nowMs: toMs });
  assert.equal(range.resolvedBounds.fromMs, fullFrom);
  const out = await c.get("fetchRange")([{ uuid: "sensor-1", kind: "Number" }], range, { nowMs: toMs });
  assert.equal(tsCalls, 1);
  assert.equal(out.timescaleFallback.used, true);
  assert.equal(out.series.get("sensor-1")[0][0], fullFrom);
  assert.equal(out.series.get("sensor-1")[0][1], 55);
});