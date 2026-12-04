"use strict";
/**
 * Phase timer for the fdd hook run (diagnostics only; it never changes what a run does).
 *
 * Every phase logs `phase start: <name>` before it runs and `phase end: <name> <ms> ms` after it. A phase that stalls
 * never logs its end, so the LAST `phase start:` line in NF's run log names the stuck phase. A phase that throws logs
 * `phase failed: <name> after <ms> ms: <error>` and the error is rethrown unchanged. finish() logs one line,
 * `phase timings: a=12ms, b=340ms(x24), ...; slowest: b=340ms`, in run order (repeated phases are summed, x<count>).
 *
 * Phases that repeat (per equipment, per rule) log their start and end lines for the first DETAIL_LIMIT runs of that
 * name only, then only a `phase slow:` line when one takes SLOW_MS or more; they still count in the summary. Pass
 * `{ always: true }` for a phase that must always name itself (the per-equipment one).
 */

const DETAIL_LIMIT = 3;
const SLOW_MS = 2000;

const clock = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
const errMsg = (e) => (e && e.message) || String(e);

/**
 * @param {(line: string) => void} log
 * @param {{ now?: () => number, detailLimit?: number, slowMs?: number }} [opts]
 */
function createPhaseTimer(log, opts = {}) {
  const now = opts.now || clock;
  const detailLimit = opts.detailLimit == null ? DETAIL_LIMIT : opts.detailLimit;
  const slowMs = opts.slowMs == null ? SLOW_MS : opts.slowMs;
  /** @type {Map<string, { ms: number, count: number }>} */
  const totals = new Map();
  /** @type {Set<{ end: () => void, fail: (e: any) => void }>} */
  const open = new Set();
  const say = (line) => { try { log(line); } catch (e) { /* timing must never break a run */ } };

  /**
   * Start a phase by hand (for a stretch of code that cannot be wrapped in a function).
   * @param {string} name
   * @param {{ detail?: string, always?: boolean }} [o]
   */
  function begin(name, o = {}) {
    const total = totals.get(name) || { ms: 0, count: 0 };
    totals.set(name, total);              // first-seen order = run order
    total.count++;
    const label = o.detail ? `${name} [${o.detail}]` : name;
    const loud = !!o.always || total.count <= detailLimit;
    const t0 = now();
    if (loud) say(`phase start: ${label}`);
    let done = false;
    const close = (line) => {
      if (done) return 0;
      done = true;
      open.delete(handle);
      const ms = Math.round(now() - t0);
      total.ms += ms;
      return { ms, line };
    };
    const handle = {
      end() {
        const r = close();
        if (!r) return;
        if (loud) say(`phase end: ${label} ${r.ms} ms`);
        else if (r.ms >= slowMs) say(`phase slow: ${label} ${r.ms} ms`);
      },
      fail(e) {
        const r = close();
        if (r) say(`phase failed: ${label} after ${r.ms} ms: ${errMsg(e)}`);
      },
    };
    open.add(handle);
    return handle;
  }

  /**
   * Run fn (sync or async) as a phase and return its result; a throw is logged with the elapsed time and rethrown.
   * @template T
   * @param {string} name
   * @param {() => T} fn
   * @param {{ detail?: string, always?: boolean }} [o]
   * @returns {T}
   */
  function run(name, fn, o) {
    const p = begin(name, o);
    let result;
    try { result = fn(); } catch (e) { p.fail(e); throw e; }
    if (result && typeof /** @type {any} */ (result).then === "function") {
      return /** @type {any} */ (result).then((v) => { p.end(); return v; }, (e) => { p.fail(e); throw e; });
    }
    p.end();
    return result;
  }

  /** Close phases left open (a throw skipped their end) as failed. */
  function failOpen(e) { for (const p of [...open]) p.fail(e); }

  let finished = false;
  /** The summary line; one per run (a second call does nothing). Closes anything still open first. */
  function finish() {
    if (finished) return;
    finished = true;
    for (const p of [...open]) p.fail("run ended inside this phase");
    let slow = null;
    const parts = [];
    for (const [name, t] of totals) {
      parts.push(`${name}=${t.ms}ms${t.count > 1 ? `(x${t.count})` : ""}`);
      if (!slow || t.ms > slow.ms) slow = { name, ms: t.ms };
    }
    say(`phase timings: ${parts.join(", ") || "none"}${slow ? `; slowest: ${slow.name}=${slow.ms}ms` : ""}`);
  }

  return { begin, run, failOpen, finish, log: say };
}

/** A timer that does nothing, for code (the engines) called without one. @type {ReturnType<typeof createPhaseTimer>} */
const NO_TIMER = {
  begin: () => ({ end() {}, fail() {} }),
  run: (name, fn) => fn(),
  failOpen() {}, finish() {}, log() {},
};

module.exports = { createPhaseTimer, NO_TIMER, DETAIL_LIMIT, SLOW_MS };
