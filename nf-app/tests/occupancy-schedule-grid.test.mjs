import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const O = require("../static/occupancy.js");
const G = require("../static/occupancy-schedule-grid.js");

const sameCal = (a, b) => assert.deepEqual(O.normalizeCalendar(a), O.normalizeCalendar(b));

test("round-trip: default calendar survives slots encode/decode on the 15-minute grid", () => {
  const cal = O.defaultCalendar("America/Chicago");
  const slots = G.slotsFromCalendar(cal);
  assert.equal(G.hoursPerWeekFromSlots(slots), O.occupiedHoursPerWeek(cal));
  sameCal(G.calendarFromSlots(slots, cal.timezone), cal);
});

test("round-trip: a midnight wrap (Sun 22:00 -> Mon 06:00) and weekday hours", () => {
  const cal = O.defaultCalendar("America/Chicago");
  cal.days.sun = { occupied: true, start: "22:00", end: "06:00" };
  const slots = G.slotsFromCalendar(cal);
  assert.equal(G.hoursPerWeekFromSlots(slots), O.occupiedHoursPerWeek(cal));
  sameCal(G.calendarFromSlots(slots, cal.timezone), cal);
});

test("15-minute snap on paint", () => {
  let slots = G.emptySlots();
  slots = G.paintRect(slots, 0, G.slotOf(7 * 60), 0, G.slotOf(17 * 60) - 1, 1);
  const cal = G.calendarFromSlots(slots, "America/Chicago");
  assert.equal(cal.days.mon.start, "07:00");
  assert.equal(cal.days.mon.end, "17:00");
});

test("occupiedHoursPerWeek matches occupancy.js after edits", () => {
  let slots = G.slotsFromCalendar(O.defaultCalendar());
  slots = G.paintRect(slots, 4, 28, 4, 60, 0); // erase Friday afternoon block partially
  const cal = G.calendarFromSlots(slots, "America/Chicago");
  assert.equal(G.hoursPerWeekFromSlots(slots), O.occupiedHoursPerWeek(cal));
});

test("invalid midnight wrap is rejected before save (strict normalize)", () => {
  const days = {
    mon: { occupied: true, start: "22:00", end: "10:00" },
    tue: { occupied: true, start: "06:00", end: "18:00" },
    wed: { occupied: false }, thu: { occupied: false }, fri: { occupied: false }, sat: { occupied: false }, sun: { occupied: false },
  };
  assert.throws(() => O.normalizeCalendar({ timezone: "America/Chicago", days }, { strict: true }), /runs into tue/);
});

test("two occupied blocks on one day are rejected before save", () => {
  const slots = G.emptySlots();
  const paintRow = (di, a, b) => { for (let si = a; si <= b; si++) slots[di * G.SLOTS_PER_DAY + si] = 1; };
  paintRow(0, G.slotOf(8 * 60), G.slotOf(12 * 60));
  paintRow(0, G.slotOf(14 * 60), G.slotOf(16 * 60));
  assert.throws(() => G.calendarFromSlots(slots, "America/Chicago"), /only one occupied block/);
});

test("move and delete adjust slots", () => {
  let slots = G.slotsFromCalendar(O.defaultCalendar());
  const monStart = G.slotOf(7 * 60);
  slots = G.moveBlock(slots, 0, monStart, 0, monStart + 4, 0, 4); // +1 h later
  let cal = G.calendarFromSlots(slots, "America/Chicago");
  assert.equal(cal.days.mon.start, "08:00");
  slots = G.deleteAt(slots, 0, G.slotOf(8 * 60));
  cal = G.calendarFromSlots(slots, "America/Chicago");
  assert.equal(G.hoursPerWeekFromSlots(slots), O.occupiedHoursPerWeek(cal));
});