// The Overview's occupancy settings of one site: the weekly occupancy calendar (seven rows: occupied, start, end) and the
// occupied zone temperature range. Both are one document (OCC-CALENDAR), stored by the tuning hook on both engines
// (TimescaleDB: fdd.rule_config; DuckDB: a file next to the history), with a revision check. No NF schedules, app options or
// BACnet writes. A failed read leaves editing disabled, so a saved calendar is never overwritten unseen. Every edit redraws the
// charts at once; Save stores the document. A viewer with no login sees the same rows and can change nothing.
(function (root) {
  "use strict";
  const states = new Map();
  let generation = 0;
  root.ofddOccCalendars = root.ofddOccCalendars || {};
  const O = () => root.ofddOccupancy;
  const ZB = () => root.ofddZoneBand;
  // the slider follows the header units button (units.js, localStorage "openfdd-units"); imperial is display only
  const system = () => (root.ofddUnits ? root.ofddUnits.displaySystem() : "si");
  const SVG = "http://www.w3.org/2000/svg";
  const node = (tag, text, attrs = {}) => {
    const e = document.createElement(tag);
    if (text != null) e.textContent = text;
    for (const [k, v] of Object.entries(attrs)) e[k] = v;
    return e;
  };
  const button = (text, id, more = "") => node("button", text, { type: "button", id, className: `btn${more}` });
  const readOnlyView = () => typeof viewerReadOnly !== "undefined" && viewerReadOnly;
  const refusedLogin = (e) => /HTTP 40[13]\b/.test(String((e && e.message) || e));    // a login that may read but not start hooks
  const copy = (days) => Object.fromEntries(O().DAYS.map((d) => [d, { ...days[d] }]));
  const hoursText = (h) => `${+h.toFixed(2)} h`;

  /** { calendar, source: "saved" | "option" | "default", revision }. The hook answers a login; without one the schema hook's settings do. */
  async function load(site, timezone) {
    const tz = { tz: timezone };
    let answer = null;
    if (!readOnlyView()) {
      try { answer = await root.ofddTuning.callHook({ action: "get", site, scope: "site", rule_id: O().RULE_ID }); } catch (e) { if (!refusedLogin(e)) throw e; }
    }
    if (answer) {
      if (!answer.ok) throw new Error(answer.error || "calendar unavailable");
      const source = answer.source === "saved" || answer.source === "option" ? answer.source : "default";
      return { source, revision: answer.active?.site?.revision || 0,
        // an unsaved default starts in the site's own zone; a stored calendar keeps the zone it was stored with
        calendar: source === "default" ? O().defaultCalendar(timezone) : O().normalizeCalendar(answer.calendar, tz) };
    }
    const shown = await root.ofddPublicSettings;
    if (!shown) throw new Error(readOnlyView() ? "the calendar is not available without a login" : "this login cannot read the calendar");
    const saved = (shown.calendars || {})[site];
    if (saved) return { viewOnly: true, source: "saved", revision: 0, calendar: O().normalizeCalendar(saved, tz) };
    if (shown.schedule) return { viewOnly: true, source: "option", revision: 0, calendar: O().normalizeCalendar(JSON.parse(shown.schedule), tz) };
    return { viewOnly: true, source: "default", revision: 0, calendar: O().defaultCalendar(timezone) };
  }

  /** A day as a bar from 00:00 to 24:00. The evening before can run into it. Times are in the inputs, so it is hidden from readers. */
  function dayBar() {
    const svg = document.createElementNS(SVG, "svg");
    for (const [k, v] of [["class", "occ-bar"], ["viewBox", "0 0 1440 10"], ["preserveAspectRatio", "none"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
    const rect = (cls, x, width) => {
      const r = document.createElementNS(SVG, "rect");
      for (const [k, v] of [["class", cls], ["x", x], ["y", 0], ["width", width], ["height", 10]]) r.setAttribute(k, String(v));
      return r;
    };
    const draw = (ranges) => {
      const on = ranges.map(([from, to]) => rect("occ-on", from, to - from));
      svg.replaceChildren(rect("occ-off", 0, 1440), ...on, ...[360, 720, 1080].map((min) => rect("occ-tick", min, 2)));
    };
    return { svg, draw };
  }

  /** Occupied minutes of day i as [from, to]: the end of the evening before, then its own hours. A day with a missing time has none. */
  function dayRanges(days, i) {
    const list = O().DAYS, hoursOf = (d) => (d.occupied ? [O().minutesOf(d.start), O().minutesOf(d.end)] : [null, null]);
    const [s, e] = hoursOf(days[list[i]]), [before, spill] = hoursOf(days[list[(i + 6) % 7]]), out = [];
    if (before != null && spill && spill <= before) out.push([0, spill]);
    if (s != null && e != null) out.push([s, e > s ? e : 1440]);
    return out;
  }

  async function render({ site, timezone, onChange }) {
    const host = document.getElementById("configOccupancy") || document.getElementById("overviewOccupancy");
    if (!host || !O()) return;
    const gen = ++generation;
    host.hidden = !site;
    if (!site) return;
    if (!states.has(site)) {
      host.textContent = "Loading occupancy calendar…";
      try {
        const got = await load(site, timezone);
        // a newer render (the user left and came back) owns the shared state: drop this older answer
        if (gen !== generation || states.has(site)) return;
        const { calendar, source, revision, viewOnly = false } = got;
        states.set(site, { calendar, draft: { timezone: calendar.timezone, days: copy(calendar.days) }, source, revision, viewOnly,
          saved: source === "saved" ? JSON.stringify(calendar) : "", touched: false, error: "", saveError: "", stale: false, busy: false, view: null });
        // only a stored calendar drives the charts; until then they keep the site's NF schedule (or the default)
        if (source === "default") delete root.ofddOccCalendars[site];
        else root.ofddOccCalendars[site] = calendar;
      } catch (e) {
        if (gen !== generation) return;
        const retry = button("Retry", "occRetry");
        retry.addEventListener("click", () => render({ site, timezone, onChange }));
        host.replaceChildren(node("h2", "Weekly occupancy"), node("p", `Read only: ${e.message || e}`, { className: "hint", role: "status" }), retry);
        return;
      }
    }
    if (gen !== generation) return;
    const st = states.get(site), viewOnly = readOnlyView() || st.viewOnly, DAYS = O().DAYS;
    const redraw = () => { if (onChange) Promise.resolve(onChange()).catch(() => {}); };

    // ---- the week ----
    const title = node("h2", "Weekly occupancy");
    const badge = node("span", "", { className: "pill", id: "occSource" });
    const hours = node("span", "", { className: "hint", id: "occHours" });
    title.append(badge, hours);
    const note = node("p", viewOnly ? "Hours the building is occupied, in the site's own time." : "Hours the building is occupied, in the site's own time. An end at or before the start runs into the next day. The charts follow while you edit.", { className: "hint" });
    const table = node("div", null, { className: "occ-week" });
    const head = node("div", null, { className: "occ-row occ-head" });
    for (const text of ["Day", "Occupied", "Start", "End", "Hours", "00:00 – 24:00"]) head.append(node("span", text));
    table.append(head);
    const rows = Object.fromEntries(DAYS.map((d) => {
      const label = O().DAY_LABELS[d], row = node("div", null, { className: "occ-row" });
      const on = node("input", null, { type: "checkbox", id: `occOn-${d}` });
      const start = node("input", null, { type: "time", id: `occStart-${d}` });
      const end = node("input", null, { type: "time", id: `occEnd-${d}` });
      on.setAttribute("aria-label", `${label} occupied`);
      start.setAttribute("aria-label", `${label} start`);
      end.setAttribute("aria-label", `${label} end`);
      const sum = node("span", "", { id: `occDay-${d}` }), bar = dayBar();
      row.append(node("strong", label), on, start, end, sum, bar.svg);
      table.append(row);
      const edit = () => { st.draft.days[d] = { occupied: !!on.checked, start: start.value, end: end.value }; apply(); };
      on.addEventListener("change", edit);
      for (const i of [start, end]) i.addEventListener("change", edit);
      return [d, { row, on, start, end, sum, bar }];
    }));
    const zoneLabel = node("label", "Site timezone ", { className: "occ-zone" });
    const zone = node("input", null, { type: "text", id: "occTimezone", required: true });
    zoneLabel.append(zone);
    zone.addEventListener("change", () => { st.draft.timezone = String(zone.value).trim(); apply(); });
    const copyMonday = button("Copy Monday to weekdays", "occCopy");
    copyMonday.addEventListener("click", () => { for (const d of ["tue", "wed", "thu", "fri"]) st.draft.days[d] = { ...st.draft.days.mon }; apply(); });
    const reset = button("Reset to default", "occDefault");
    reset.addEventListener("click", () => { st.draft.days = copy(O().defaultCalendar().days); apply(); });
    const tools = node("div", null, { className: "occ-tools" });
    tools.append(copyMonday, reset, zoneLabel);

    /** The draft becomes the calendar when it is valid. When it is not, the last valid one stays in the charts and every row stays editable. */
    const apply = () => {
      st.touched = true; if (!st.stale) st.saveError = "";
      try {
        for (const d of DAYS) {
          const day = st.draft.days[d];
          if (day.occupied && (O().minutesOf(day.start) == null || O().minutesOf(day.end) == null)) throw new Error(`${O().DAY_LABELS[d]} needs a start and an end time`);
        }
        const next = O().normalizeCalendar({ timezone: st.draft.timezone, days: st.draft.days, zone_band: st.calendar.zone_band });
        st.error = "";
        st.calendar = next;
        root.ofddOccCalendars[site] = next;
        redraw();
      } catch (e) { st.error = e.message || String(e); }
      drawState();
    };

    // ---- occupied zone temperature range (5.0.22): a low / high slider saved with the calendar, stored in degC ----
    const sys = system(), spec = ZB().sliderSpec(sys);
    const zbPanel = node("section", null, { className: "zone-band", id: "zoneBand" });
    const zbReadout = node("strong", "", { id: "zbReadout", role: "status" });
    const mkRange = (id, label) => {
      const i = node("input", null, { type: "range", id, className: "zb-range" });
      i.min = String(spec.min); i.max = String(spec.max); i.step = String(spec.step);
      i.setAttribute("aria-label", label);
      return i;
    };
    const zbLo = mkRange("zbLo", `Zone temperature low (${spec.unit})`), zbHi = mkRange("zbHi", `Zone temperature high (${spec.unit})`);
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "zb-track"); svg.setAttribute("viewBox", "0 0 100 6"); svg.setAttribute("preserveAspectRatio", "none"); svg.setAttribute("aria-hidden", "true");
    const rail = document.createElementNS(SVG, "rect"), fill = document.createElementNS(SVG, "rect");
    rail.setAttribute("class", "zb-rail"); fill.setAttribute("class", "zb-fill");
    for (const r of [rail, fill]) { r.setAttribute("y", "2"); r.setAttribute("height", "2"); r.setAttribute("rx", "1"); }
    rail.setAttribute("x", "0"); rail.setAttribute("width", "100");
    svg.append(rail, fill);
    const zbScale = node("div", null, { className: "zb-scale" });
    zbScale.append(node("span", `${spec.min.toFixed(spec.decimals)} ${spec.unit}`), node("span", `${spec.max.toFixed(spec.decimals)} ${spec.unit}`));
    const zbDefault = node("button", `Use default (${ZB().describe(ZB().defaultBand(), sys)})`, { type: "button", className: "btn", id: "zbDefault" });
    const slider = node("div", null, { className: "zb-slider" });
    slider.append(svg, zbLo, zbHi);
    zbPanel.append(node("h3", "Occupied zone temperature range"),
      node("p", `The comfort band for the zone comfort analytics and the zone comfort FDD rules (VAV-1 comfort, SCHED-1) while the building is occupied. Limits ${ZB().describe({ lo_c: ZB().LIMIT_LO_C, hi_c: ZB().LIMIT_HI_C }, sys)}; the handles stay at least ${spec.gapLabel} apart. A rule tuned on its own keeps its own values. Stored in °C; the units button changes only what you see.`, { className: "hint" }),
      zbReadout, slider, zbScale, zbDefault);
    const bandNow = () => ZB().resolveBand(st.calendar.zone_band);
    const pct = (c) => Math.max(0, Math.min(100, ((ZB().toDisplay(c, sys) - spec.min) / (spec.max - spec.min)) * 100));
    const shown = (c) => String(+ZB().toDisplay(c, sys).toFixed(spec.decimals));
    const drawBand = () => {
      const b = bandNow();
      zbLo.value = shown(b.lo_c); zbHi.value = shown(b.hi_c);
      fill.setAttribute("x", pct(b.lo_c).toFixed(2)); fill.setAttribute("width", Math.max(0, pct(b.hi_c) - pct(b.lo_c)).toFixed(2));
      zbReadout.textContent = `Low ${shown(b.lo_c)} ${spec.unit} · High ${shown(b.hi_c)} ${spec.unit} · ${b.source === "saved" ? "custom" : "default"}`;
    };
    const moveBand = (which, input, commit) => {
      const next = ZB().moveHandle(bandNow(), which, ZB().fromDisplay(Number(input.value), sys));
      st.calendar = { ...st.calendar, zone_band: { lo_c: next.lo_c, hi_c: next.hi_c } };
      st.touched = true; if (!st.stale) st.saveError = "";
      root.ofddOccCalendars[site] = st.calendar;
      drawBand(); drawState();
      if (commit) redraw();            // the charts preview the band when the handle is released
    };
    zbLo.addEventListener("input", () => moveBand("lo", zbLo, false));
    zbHi.addEventListener("input", () => moveBand("hi", zbHi, false));
    zbLo.addEventListener("change", () => moveBand("lo", zbLo, true));
    zbHi.addEventListener("change", () => moveBand("hi", zbHi, true));
    zbDefault.addEventListener("click", () => {
      const d = ZB().defaultBand();
      st.calendar = { ...st.calendar, zone_band: { lo_c: d.lo_c, hi_c: d.hi_c } };
      st.touched = true; root.ofddOccCalendars[site] = st.calendar; drawBand(); drawState(); redraw();
    });

    // ---- one Save for the whole document ----
    const save = button("Save", "occSave", " primary");
    const status = node("span", "", { className: "hint", role: "status", id: "occStatus" });
    const saveBar = node("div", null, { className: "occ-save" });
    saveBar.append(save, status);
    const defHours = hoursText(O().occupiedHoursPerWeek(O().defaultCalendar()));
    const unsaved = { option: "From the `schedule` app option. Save to give this site its own calendar.",
      default: `Not saved yet. The site's NF schedule applies when it has one, else this default (${defHours} a week).` };
    const drawState = () => {
      if (!save.isConnected) return;
      const dirty = JSON.stringify(st.calendar) !== st.saved, changed = st.source === "saved" ? dirty : st.touched;
      const isDefault = JSON.stringify(st.calendar.days) === JSON.stringify(O().defaultCalendar().days);
      badge.textContent = isDefault ? "Default schedule" : "Custom schedule";
      // the rows and bars show the draft; an invalid one has no weekly total
      hours.textContent = st.error ? "– a week" : `${hoursText(O().occupiedHoursPerWeek(st.calendar))} a week`;
      DAYS.forEach((d, i) => {
        const day = st.draft.days[d], r = rows[d], bad = day.occupied && (O().minutesOf(day.start) == null || O().minutesOf(day.end) == null);
        r.on.checked = day.occupied;
        // a half-typed time reads as "": writing it back would wipe what the user has typed so far
        for (const f of ["start", "end"]) if (r[f].value !== day[f]) r[f].value = day[f];
        r.on.disabled = viewOnly || st.busy;
        r.start.disabled = r.end.disabled = viewOnly || st.busy || !day.occupied;
        const next = !bad && day.occupied && O().minutesOf(day.end) > 0 && O().minutesOf(day.end) <= O().minutesOf(day.start);
        r.sum.textContent = !day.occupied ? "Closed" : bad ? "–" : hoursText(O().dayHours(day)) + (next ? ", ends next day" : "");
        r.bar.draw(dayRanges(st.draft.days, i));
      });
      zone.value = st.draft.timezone;
      status.className = st.error || (st.saveError && !st.busy) ? "bad" : "hint";
      if (viewOnly) {
        status.textContent = st.source === "default" ? `Read-only view. No calendar is saved: the site's NF schedule applies when it has one, else this default (${defHours} a week).` : "Read-only view";
        for (const b of [save, reset, copyMonday, zbDefault]) b.hidden = true;
        for (const i of [zone, zbLo, zbHi]) i.disabled = true;
        return;
      }
      status.textContent = st.error ? `Not saved: ${st.error}` : (st.busy ? "Saving…" : st.saveError || (changed ? "Unsaved changes" : st.source === "saved" ? `Saved (revision ${st.revision})` : unsaved[st.source]));
      // a failed Save keeps the draft and leaves Save enabled to retry; only an invalid draft disables it
      save.disabled = st.busy || st.stale || !!st.error || (!dirty && !st.saveError);
      for (const i of [zone, reset, copyMonday, zbDefault, zbLo, zbHi]) i.disabled = st.busy;
    };
    save.addEventListener("click", async () => {
      st.busy = true; drawState();
      try {
        const ans = await root.ofddTuning.callHook({ action: "save", site, scope: "site", rule_id: O().RULE_ID,
          expected_revision: st.revision, overrides: { version: 1, calendar: st.calendar } });
        if (!ans.ok) throw Object.assign(new Error(ans.error || "Save failed"), { code: ans.code, revision: ans.active_revision });
        st.calendar = O().normalizeCalendar(ans.calendar);
        st.draft = { timezone: st.calendar.timezone, days: copy(st.calendar.days) };
        st.saved = JSON.stringify(st.calendar); st.revision = ans.revision; st.saveError = ""; st.source = "saved"; st.touched = false;
        root.ofddOccCalendars[site] = st.calendar;
        if (root.ofddSqlAnalyticsWire && root.ofddSqlAnalyticsWire.clearMemo) root.ofddSqlAnalyticsWire.clearMemo();
        redraw();
      } catch (e) {
        // the same Save would be refused again: this page edits an older revision
        st.stale = e.code === "revision_conflict";
        st.saveError = st.stale ? `Not saved: someone else saved this calendar${e.revision ? ` (revision ${e.revision})` : ""}. Reload the page to see it, then make your change again.`
          : refusedLogin(e) ? "Not saved: this login can view but not change the calendar (your changes are kept)"
          : `Not saved: ${e.message || e} (your changes are kept; Save to retry)`;
      }
      // the editor on screen may be a newer render of this site (a theme change during Save): refresh that one
      finally { st.busy = false; if (st.view) st.view(); }
    });
    st.view = () => { drawBand(); drawState(); };
    host.className = "panel occ-editor";
    host.replaceChildren(title, note, table, tools, zbPanel, saveBar); drawBand(); drawState();
  }
  root.ofddOccupancyEditor = { render };
})(typeof globalThis !== "undefined" ? globalThis : this);
