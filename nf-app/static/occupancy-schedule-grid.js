// Weekly occupancy schedule grid model (7 x 96 slots, 15-minute snap). Converts between the OCC-CALENDAR
// day rows (one start/end per day, midnight wrap on the starting day) and a paintable bitmask. Classic script
// (ofddOccScheduleGrid) and CommonJS for tests.
(function (root) {
  "use strict";

  const SNAP_MIN = 15;
  const SLOTS_PER_DAY = (24 * 60) / SNAP_MIN;
  const SLOTS_WEEK = 7 * SLOTS_PER_DAY;
  const O = () => root.ofddOccupancy || (typeof require !== "undefined" ? require("./occupancy.js") : null);

  const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  const snapMin = (min) => Math.max(0, Math.min(24 * 60, Math.round(min / SNAP_MIN) * SNAP_MIN));
  const slotOf = (min) => Math.floor(snapMin(min) / SNAP_MIN);

  function emptySlots() {
    return new Uint8Array(SLOTS_WEEK);
  }

  /** calendar -> 15-minute occupancy slots (includes midnight spill on the next day's row). */
  function slotsFromCalendar(cal) {
    const c = O().normalizeCalendar(cal);
    const masks = O().DAYS.map(() => new Uint8Array(1440));
    O().DAYS.forEach((d, di) => {
      const row = c.days[d];
      if (!row.occupied) return;
      const s = O().minutesOf(row.start);
      const e = O().minutesOf(row.end);
      if (s == null || e == null) return;
      if (e > s) masks[di].fill(1, s, e);
      else {
        masks[di].fill(1, s, 1440);
        masks[(di + 1) % 7].fill(1, 0, e);
      }
    });
    const out = emptySlots();
    for (let di = 0; di < 7; di++) {
      for (let si = 0; si < SLOTS_PER_DAY; si++) {
        const a = si * SNAP_MIN;
        for (let m = a; m < a + SNAP_MIN && m < 1440; m++) {
          if (masks[di][m]) { out[di * SLOTS_PER_DAY + si] = 1; break; }
        }
      }
    }
    return out;
  }

  /** Slots at the start of day `di` that belong to day (di+6)%7's wrap, not to day `di`. */
  function spillCountForDay(di, dayRows) {
    const prev = dayRows[(di + 6) % 7];
    if (!prev || !prev.occupied) return 0;
    const s = O().minutesOf(prev.start);
    const e = O().minutesOf(prev.end);
    if (s == null || e == null || e > s) return 0;
    return slotOf(e);
  }

  function rowOwnedSpan(row, skip) {
    const owned = [];
    for (let si = skip; si < SLOTS_PER_DAY; si++) if (row[si]) owned.push(si);
    if (!owned.length) return null;
    for (let i = 1; i < owned.length; i++) {
      if (owned[i] !== owned[i - 1] + 1) return null;
    }
    return { start: owned[0] * SNAP_MIN, endEx: (owned[owned.length - 1] + 1) * SNAP_MIN };
  }

  function contiguousOwned(row, skip) {
    const owned = [];
    for (let si = skip; si < SLOTS_PER_DAY; si++) if (row[si]) owned.push(si);
    if (!owned.length) return null;
    for (let i = 1; i < owned.length; i++) {
      if (owned[i] !== owned[i - 1] + 1) throw new Error("Each day can have only one occupied block on the 15-minute grid");
    }
    const start = owned[0] * SNAP_MIN;
    const endEx = (owned[owned.length - 1] + 1) * SNAP_MIN;
    return { start, endEx };
  }

  function intervalToRow(startMin, endExMin) {
    if (endExMin > startMin) return { occupied: true, start: hhmm(startMin), end: hhmm(endExMin) };
    return { occupied: true, start: hhmm(startMin), end: hhmm(endExMin === 24 * 60 ? 0 : endExMin) };
  }

  /** Detect a wrap block that ends at row tail and continues at the next day's head. */
  function extractWrap(di, row, spillAtNext) {
    if (!row[SLOTS_PER_DAY - 1]) return null;
    let tailStart = SLOTS_PER_DAY - 1;
    while (tailStart > 0 && row[tailStart - 1]) tailStart--;
    const nextRow = spillAtNext;
    if (!nextRow) return null;
    let headEnd = 0;
    while (headEnd < SLOTS_PER_DAY && nextRow[headEnd]) headEnd++;
    if (!headEnd) return null;
    const start = tailStart * SNAP_MIN;
    const end = headEnd * SNAP_MIN;
    return { occupied: true, start: hhmm(start), end: hhmm(end) };
  }

  /** Bitmask -> calendar document (validates midnight overlaps via normalizeCalendar strict). */
  function calendarFromSlots(slots, timezone, zone_band) {
    if (!(slots instanceof Uint8Array) || slots.length !== SLOTS_WEEK) throw new Error("schedule grid: expected 7x96 slots");
    const rows = O().DAYS.map((_, di) => slots.subarray(di * SLOTS_PER_DAY, (di + 1) * SLOTS_PER_DAY));
    const draft = O().DAYS.map(() => ({ occupied: false, start: "07:00", end: "17:00" }));
    const wrapDay = new Set();
    for (let di = 0; di < 7; di++) {
      const wrap = extractWrap(di, rows[di], rows[(di + 1) % 7]);
      if (wrap) { draft[di] = wrap; wrapDay.add(di); }
    }
    for (let di = 0; di < 7; di++) {
      if (wrapDay.has(di)) continue;
      const skip = spillCountForDay(di, draft);
      if (skip > 0) {
        for (let si = 0; si < skip; si++) {
          if (rows[di][si]) {
            const ownedEarly = rowOwnedSpan(rows[di], 0);
            if (ownedEarly && ownedEarly.endEx > skip * SNAP_MIN) {
              throw new Error(`${O().DAYS[di]} ${hhmm(ownedEarly.start)}-${hhmm(ownedEarly.endEx)} runs into ${O().DAYS[(di + 6) % 7]} overnight hours: end ${O().DAYS[di]} by ${hhmm(skip * SNAP_MIN)} or move ${O().DAYS[di]}'s start`);
            }
          }
        }
      }
      const owned = contiguousOwned(rows[di], skip);
      if (owned) draft[di] = intervalToRow(owned.start, owned.endEx);
    }
    const days = {};
    O().DAYS.forEach((d, i) => {
      days[d] = draft[i].occupied ? { occupied: true, start: draft[i].start, end: draft[i].end } : { occupied: false, start: "07:00", end: "17:00" };
    });
    return O().normalizeCalendar({ timezone, days, zone_band }, { strict: true });
  }

  function hoursPerWeekFromSlots(slots) {
    return Math.round([...slots].reduce((t, on) => t + (on ? SNAP_MIN / 60 : 0), 0) * 100) / 100;
  }

  function paintRect(slots, d0, s0, d1, s1, value) {
    const out = new Uint8Array(slots);
    const dLo = Math.min(d0, d1);
    const dHi = Math.max(d0, d1);
    const tLo = Math.min(s0, s1);
    const tHi = Math.max(s0, s1);
    for (let d = dLo; d <= dHi; d++) {
      const row = out.subarray(d * SLOTS_PER_DAY, (d + 1) * SLOTS_PER_DAY);
      const a = d === dLo ? tLo : 0;
      const b = d === dHi ? tHi : SLOTS_PER_DAY - 1;
      for (let si = a; si <= b; si++) row[si] = value ? 1 : 0;
    }
    return out;
  }

  function moveBlock(slots, d0, s0, d1, s1, dd, ds) {
    let cleared = new Uint8Array(slots);
    const loD = Math.min(d0, d1);
    const hiD = Math.max(d0, d1);
    const loS = Math.min(s0, s1);
    const hiS = Math.max(s0, s1);
    for (let d = loD; d <= hiD; d++) {
      const row = cleared.subarray(d * SLOTS_PER_DAY, (d + 1) * SLOTS_PER_DAY);
      const a = d === loD ? loS : 0;
      const b = d === hiD ? hiS : SLOTS_PER_DAY - 1;
      for (let si = a; si <= b; si++) row[si] = 0;
    }
    return paintRect(cleared, loD + dd, loS + ds, hiD + dd, hiS + ds, 1);
  }

  function deleteAt(slots, d, s) {
    const out = new Uint8Array(slots);
    out[d * SLOTS_PER_DAY + s] = 0;
    return out;
  }

  const api = {
    SNAP_MIN, SLOTS_PER_DAY, SLOTS_WEEK, snapMin, slotOf, hhmm, emptySlots, slotsFromCalendar, calendarFromSlots,
    hoursPerWeekFromSlots, paintRect, moveBlock, deleteAt, spillCountForDay,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.ofddOccScheduleGrid = api;
})(typeof globalThis !== "undefined" ? globalThis : this);