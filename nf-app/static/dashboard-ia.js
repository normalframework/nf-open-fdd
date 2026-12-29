// Dashboard information architecture (plugin UI): which RCx views appear on Analytics vs FDD vs hidden.
// Loaded after rcx-*.js / energy.js / fdd-plots.js and before app.js.
(function () {
  "use strict";
  const views = typeof RCX_VIEWS !== "undefined" ? RCX_VIEWS : [];
  const ANALYTICS = new Set([
    "zone_comfort_rank",
    "zone_temps",
    "ahu-runtime-daily",
    "mech-cooling-hours",
    "fdd-sensor-fault",
    "energy-stacked-meters",
    "energy-demand-heatmap",
    "energy-demand-heatmap-electric_energy",
    "energy-monthly",
    "energy-monthly-electric_energy",
  ]);
  const FDD_FLEET = new Set(["fdd-rogue-zones"]);
  const DROP = new Set(["fdd-site-metrics"]);
  for (const v of views) {
    if (DROP.has(v.id)) {
      v.tabHidden = true;
      continue;
    }
    if (FDD_FLEET.has(v.id)) {
      v.tab = "fdd";
      v.tabHidden = false;
      v.fleet = true;
      continue;
    }
    if (v.tab === "fdd" && !v.tabHidden && v.id !== "fdd-sensor-fault") continue;
    if (ANALYTICS.has(v.id)) {
      v.tab = "analytics";
      v.tabHidden = false;
      v.headline = false;
      continue;
    }
    if (v.tab !== "fdd") v.tabHidden = true;
  }
})();