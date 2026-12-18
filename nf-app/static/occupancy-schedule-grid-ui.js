// Interactive 7-day x 24-hour occupancy schedule grid (15-minute snap). CSP-safe; uses occupancy-schedule-grid.js model.
(function (root) {
  "use strict";
  const G = () => root.ofddOccScheduleGrid;
  const O = () => root.ofddOccupancy;

  function mountScheduleGrid(host, { getCalendar, onChange, disabled }) {
    host.replaceChildren();
    host.className = "occ-grid-wrap";
    host.setAttribute("role", "region");
    host.setAttribute("aria-label", "Weekly occupancy schedule grid");
    let slots = G().slotsFromCalendar(getCalendar());
    let drag = null;
    let dragBase = null;
    let focus = { d: 0, s: 0 };
    const cells = [];

    const table = document.createElement("div");
    table.className = "occ-grid";
    table.setAttribute("role", "grid");
    const head = document.createElement("div");
    head.className = "occ-grid-row occ-grid-head";
    head.append(Object.assign(document.createElement("div"), { className: "occ-grid-day", textContent: "" }));
    for (let h = 0; h < 24; h++) {
      const c = document.createElement("div");
      c.className = "occ-grid-hour";
      c.textContent = String(h);
      head.append(c);
    }
    table.append(head);

    O().DAYS.forEach((d, di) => {
      const row = document.createElement("div");
      row.className = "occ-grid-row";
      row.append(Object.assign(document.createElement("div"), { className: "occ-grid-day", textContent: O().DAY_LABELS[d] }));
      const rowCells = [];
      for (let h = 0; h < 24; h++) {
        const hour = document.createElement("div");
        hour.className = "occ-grid-hour-cells";
        for (let q = 0; q < 4; q++) {
          const si = h * 4 + q;
          const b = document.createElement("button");
          b.type = "button";
          b.className = "occ-grid-slot";
          b.setAttribute("data-d", String(di));
          b.setAttribute("data-s", String(si));
          b.setAttribute("role", "gridcell");
          b.setAttribute("aria-label", `${O().DAY_LABELS[d]} ${G().hhmm(si * G().SNAP_MIN)}`);
          hour.append(b);
          rowCells.push(b);
        }
        row.append(hour);
      }
      cells.push(rowCells);
      table.append(row);
    });
    host.append(table);

    const applySlots = (next) => {
      try {
        const cal = G().calendarFromSlots(next, getCalendar().timezone, getCalendar().zone_band);
        slots = new Uint8Array(next);
        onChange(cal, "");
      } catch (e) {
        onChange(null, e.message || String(e));
      }
      draw();
    };

    const draw = () => {
      const dis = !!disabled();
      for (let di = 0; di < 7; di++) {
        for (let si = 0; si < G().SLOTS_PER_DAY; si++) {
          const b = cells[di][si];
          const on = !!slots[di * G().SLOTS_PER_DAY + si];
          b.classList.toggle("on", on);
          b.disabled = dis;
          b.setAttribute("aria-selected", on ? "true" : "false");
          b.tabIndex = di === focus.d && si === focus.s ? 0 : -1;
        }
      }
    };

    const pos = (t) => {
      if (!t || !t.getAttribute) return null;
      const d = Number(t.getAttribute("data-d")), s = Number(t.getAttribute("data-s"));
      return Number.isFinite(d) && Number.isFinite(s) ? { d, s } : null;
    };

    const setFocus = (d, s) => { focus = { d, s }; cells[d][s].focus(); draw(); };

    const paintDrag = () => {
      if (!drag || !dragBase) return;
      slots = G().paintRect(dragBase, drag.d, drag.s, drag.cur.d, drag.cur.s, drag.erase ? 0 : 1);
      applySlots(slots);
    };

    table.addEventListener("pointerdown", (ev) => {
      if (disabled() || ev.button !== 0) return;
      const p = pos(ev.target);
      if (!p) return;
      dragBase = new Uint8Array(slots);
      drag = { ...p, cur: p, erase: ev.shiftKey };
      paintDrag();
    });
    table.addEventListener("pointermove", (ev) => {
      if (!drag) return;
      const p = pos(ev.target);
      if (p) { drag.cur = p; paintDrag(); }
    });
    table.addEventListener("pointerup", () => { drag = null; dragBase = null; });
    table.addEventListener("dblclick", (ev) => {
      const p = pos(ev.target);
      if (!p || disabled()) return;
      slots = G().deleteAt(slots, p.d, p.s);
      applySlots(slots);
    });
    table.addEventListener("keydown", (ev) => {
      if (disabled()) return;
      const step = (dd, ds) => setFocus(
        Math.max(0, Math.min(6, focus.d + dd)),
        Math.max(0, Math.min(G().SLOTS_PER_DAY - 1, focus.s + ds)),
      );
      if (ev.key === "ArrowRight") { step(0, 1); ev.preventDefault(); }
      else if (ev.key === "ArrowLeft") { step(0, -1); ev.preventDefault(); }
      else if (ev.key === "ArrowDown") { step(1, 0); ev.preventDefault(); }
      else if (ev.key === "ArrowUp") { step(-1, 0); ev.preventDefault(); }
      else if (ev.key === " " || ev.key === "Enter") {
        ev.preventDefault();
        const i = focus.d * G().SLOTS_PER_DAY + focus.s;
        slots = G().paintRect(slots, focus.d, focus.s, focus.d, focus.s, slots[i] ? 0 : 1);
        applySlots(slots);
      } else if (ev.key === "Delete" || ev.key === "Backspace") {
        ev.preventDefault();
        slots = G().deleteAt(slots, focus.d, focus.s);
        applySlots(slots);
      }
    });

    draw();
    return { setCalendar(cal) { slots = G().slotsFromCalendar(cal); draw(); }, getSlots: () => new Uint8Array(slots) };
  }

  root.ofddOccScheduleGridUi = { mountScheduleGrid };
})(typeof globalThis !== "undefined" ? globalThis : this);