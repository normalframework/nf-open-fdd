// GENERATED COPY of shared/static/version.js by scripts/nf/sync_shared.py: edit the source, then re-run the script.
// App version in the header: "v5.0.0 · abc1234", linked to that exact commit on GitHub.
// version.json is generated at deploy time by scripts/nf/hooks/nf_app_sync.py from the repo's
// VERSION file + `git rev-parse HEAD` (never committed, never edited by hand), so what a box
// shows always maps to the open-fdd revision that was pushed to it. Dev mock serves the same.
(function () {
  const REPO = "https://github.com/bbartling/open-fdd";
  async function mount() {
    const h1 = document.querySelector("header h1");
    if (!h1) return;
    let v;
    try {
      const r = await fetch("version.json", { cache: "no-store", credentials: "same-origin" });
      if (!r.ok) return;
      v = await r.json();
    } catch (e) {
      return;
    }
    if (!v || !v.version) return;
    const a = document.createElement("a");
    a.className = "app-version";
    const sha = (v.commit || "").slice(0, 7);
    a.textContent = `v${v.version}${sha ? ` · ${sha}` : ""}${v.dirty ? "+" : ""}`;
    a.href = v.commit ? `${REPO}/tree/${v.commit}` : `${REPO}/releases`;
    a.target = "_blank";
    a.rel = "noopener";
    a.title = `Open-FDD ${v.version}${v.commit ? `, commit ${v.commit}` : ""}${v.dirty ? " (local changes)" : ""}`
      + (v.deployed ? `, deployed ${v.deployed}` : "");
    h1.insertAdjacentElement("afterend", a);
  }
  const BACKEND_LABEL = { duckdb: "DuckDB backend", timescale: "Timescale backend" };
  // nf#28: the backend the schema probe resolved, as a promise other scripts can await (globalThis.ofddEngineReady):
  // "duckdb" | "timescale", or "" when the probe gave no engine (unknown: callers keep their old behavior). Set up when
  // this script runs, so a caller that asks before the probe answers waits for it instead of guessing from the static
  // badge (the source tree's index.html always says DuckDB).
  let settleEngine = (/** @type {string} */ id) => { void id; };
  const engineReady = new Promise((ok) => {
    let done = false;
    settleEngine = (id) => { if (!done) { done = true; ok(id === "duckdb" || id === "timescale" ? id : ""); } };
  });
  if (typeof globalThis !== "undefined") globalThis.ofddEngineReady = engineReady;
  // The schema hook's `settings` (time zone, weather switch, occupancy calendars: display settings, never a connection).
  // A viewer with no login cannot read the app list that holds them. null when the hook gave none.
  let settleSettings = (/** @type {any} */ v) => { void v; };
  if (typeof globalThis !== "undefined") {
    /** @type {any} */ (globalThis).ofddPublicSettings = new Promise((ok) => { settleSettings = ok; });
  }
  function showEngineError(text) {
    const err = document.getElementById("err");
    if (!document.getElementById("engineBuild") || !text || !err) return;
    err.textContent = text;
    err.classList.add("show");
  }
  function applyBackendLabel(id, label) {
    const badge = document.getElementById("engineBuild");
    if (!badge) return;
    const text = label || BACKEND_LABEL[id] || "";
    if (!text) return;
    badge.textContent = text;
    if (id === "duckdb" || id === "timescale") badge.dataset.ofddEngine = id;
  }
  function payloadFrom(blob) {
    const out = { id: "", label: "", error: "", settings: /** @type {any} */ (null) };
    const take = (b) => {
      if (!b) return;
      if (typeof b === "string") {
        if (b.startsWith("DuckDB engine failed to load:")) out.error = out.error || b;
        try { b = JSON.parse(b); } catch (e) { return; }
      }
      if (!b || typeof b !== "object") return;
      if (b.engine === "duckdb" || b.engine === "timescale") out.id = b.engine;
      if (b.engine_label) out.label = String(b.engine_label);
      if (b.engine_error) out.error = String(b.engine_error);
      if (b.settings && typeof b.settings === "object") {
        out.settings = b.settings;
        if (!out.id && (b.settings.engine === "duckdb" || b.settings.engine === "timescale")) {
          out.id = b.settings.engine;
          out.label = out.label || BACKEND_LABEL[b.settings.engine];
        }
      }
    };
    take(blob);
    return out;
  }
  function payloadFromRun(run) {
    const found = { id: "", label: "", error: "", settings: /** @type {any} */ (null) };
    const blobs = [];
    const results = (run && run.results) || {};
    for (const g of Object.values(results)) {
      if (!g || typeof g !== "object") continue;
      if (g.result) blobs.push(g.result);
      for (const e of g.events || []) if (e && e.message) blobs.push(e.message);
    }
    for (const b of blobs) {
      const one = payloadFrom(b);
      if (one.id) found.id = one.id;
      if (one.label) found.label = one.label;
      if (one.error) found.error = one.error;
      if (one.settings) found.settings = one.settings;
    }
    return found;
  }
  async function engineHealth() {
    try { await probeEngine(); } finally { settleEngine(""); settleSettings(null); }   // no answer: unknown (never blocks a caller)
  }
  async function probeEngine() {
    if (typeof api !== "function") return;
    if (!document.getElementById("engineBuild")) {     // chart.html has no badge, but a read-only viewer needs the settings
      if (typeof loadSiteTimeZoneSources !== "function" || typeof whenAuthReady !== "function") return;
      try { await whenAuthReady(); } catch { return; }
      if (!viewerReadOnly) return;
    }
    const app = (location.pathname.match(/\/apps\/static\/([^/]+)/) || [])[1] || "open-fdd";
    try {
      if (typeof whenAuthReady === "function") await whenAuthReady();
      const started = await api(`/api/v1/apps/${app}/hooks/schema`, {}, { method: "POST" });
      const first = payloadFrom(started);
      applyBackendLabel(first.id, first.label);
      if (first.id) settleEngine(first.id);
      if (first.error) { showEngineError(first.error); return; }
      const pid = started && started.pid;
      if (!pid) return;
      const deadline = Date.now() + 20000;
      let waitMs = 1000;
      while (Date.now() < deadline) {
        const runs = await api(`/api/v1/apps/${app}/hooks/schema/runs?page_size=5&include_results=true&include_logs=true`);
        const hit = ((runs && runs.runs) || []).find((r) => String(r.pid) === String(pid));
        const got = hit && payloadFromRun(hit);
        if (got && (got.id || got.label)) applyBackendLabel(got.id, got.label);
        if (got && got.id) settleEngine(got.id);
        if (got && got.settings) settleSettings(got.settings);
        if (got && got.error) { showEngineError(got.error); return; }
        const state = String((hit && (hit.state || hit.status)) || "");
        if (hit && /SUCCESS|FAIL|ERROR|CANCEL/.test(state)) return;
        await new Promise((ok) => setTimeout(ok, waitMs));
        waitMs = Math.min(waitMs * 1.5, 5000);
      }
    } catch (e) { /* the badge stays on the last label that resolved */ }
  }
  function start() { mount(); engineHealth(); }
  if (document.readyState === "complete") start();
  else document.addEventListener("DOMContentLoaded", start);
})();
