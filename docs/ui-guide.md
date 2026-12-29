---
title: UI guide
parent: DuckDB vs Timescale
nav_order: 2
---

# UI guide

The UI is plain JavaScript in the NF plugin (`nf-app/static/`, the same for both backends). Charts use Apache ECharts 6.1.0, vendored in the app (`nf-app/static/vendor/echarts.esm.min.js`).

Developers: UI API contract 1.0.0 ([#1807](https://github.com/bbartling/open-fdd/issues/1807), [OpenAPI](https://github.com/bbartling/open-fdd/blob/master/openapi/open-fdd-ui-api.yaml)). The reference mock and the contract suite are in [`contract/`](https://github.com/bbartling/open-fdd/tree/master/contract).

## Pages

| Page | What it shows |
|---|---|
| `index.html` | The dashboard. The top bar is the site, the live clock, theme, and the display-unit toggle. |
| `chart.html` | One catalog chart in its own window (`?c=`, site, optional equip, hours, point). |
| `tree.html` | Read-only BACnet object list beside the Haystack tree (ECharts graph). |

## Tabs

Both backends show every tab.

| Tab | Shows | Charts |
|---|---|---|
| Fault detection | Default landing tab (including wall TV). Rule list, fault-history heat map (expanded), rogue zones list, per-equipment fault charts, optional rule-input table. | Open rule: time-series lines, fault lane, heat map. Rogue zones are clickable KPI tiles. |
| Analytics | Fleet comfort ranking, zone percentile band, daily AHU runtime, mechanical cooling hours, energy totals and demand heat maps, sensor-validation summary. One full-width panel per chart. | See `docs/chart-coverage.md` for the current whitelist. |
| Charts | Equipment trend gallery plus per-device points: live cards, status, point table, multi-point history. | Catalog charts (temperatures, runtime, heatmap, psychrometric, other signals). |
| Config | Signed-in only. Weekly occupancy calendar, occupied zone temperature band, site filters (AHU-on gate, fault heat-map row scope). | None (saves through authenticated tuning / settings hooks). |
| Backend server | Local BACnet objects, present value versus the Haystack point, property cards. | None. |
| Export | One CSV of one equipment's I/O and fault columns. | None. See [Charts and export](charts.html#export). |
| Model | Haystack tree, model checks (markers Haystack does not define, points without a class or unit, refs that point at nothing) and model JSON download. Fault and timeline points stay out of the tree. | The tree is an ECharts graph. |

## Chart catalog

Defined in `charts.js`.

| Id | Title | ECharts series |
|---|---|---|
| `temps` | Temperatures | line, time axis |
| `heatmap` | Hour-of-day heatmap | heatmap |
| `runtime` | Equipment runtime | bar (hours on) |
| `psy` | Outdoor air: temp vs humidity | scatter |
| `other` | All signals | line per unit, step line for on/off |

## RCx and FDD views

Registered with `rcxView` in `nf-app/static/`. A panel is omitted when the model has no equipment for it. `tabHidden` views stay in the registry and are not drawn on the tab. Faults, when the view has them, are a 0/1 step line at the bottom (`rcxWithFaultLane`).

| Id | Title | Series | Where |
|---|---|---|---|
| `motor-weekly` | Weekly run hours: every motor | line | Overview |
| `weekly-fan`, `weekly-fan-cmd` | Weekly runtime: AHU supply fans | bar | Overview |
| `weekly-pump` | Weekly runtime: Pumps | bar | Overview |
| `weekly-chw-pump`, `weekly-chw-pump-cmd` | Weekly runtime: Chilled-water pumps | bar | Overview |
| `weekly-cw-pump` | Weekly runtime: Condenser-water pumps | bar | Overview |
| `weekly-compressor` | Weekly runtime: Compressors | bar | Overview |
| `weekly-chiller`, `weekly-chiller-cmd` | Weekly runtime: Chillers | bar | Overview |
| `weekly-tower-fan` | Weekly runtime: Cooling-tower fans | bar | Overview |
| `ahu-runtime-daily` | AHU supply fans: run hours per day | bar | hidden |
| `runtime-daily-pump`, `runtime-daily-chw-pump`, `runtime-daily-cw-pump`, `runtime-daily-compressor`, `runtime-daily-chiller`, `runtime-daily-tower-fan` | That motor: run hours per day | bar | hidden |
| `mech-cooling-hours` | Mechanical cooling hours by outdoor air | stacked bar | Overview |
| `mech-cooling-compressor-status`, `mech-cooling-chiller-status`, `mech-cooling-chiller-cmd` | Mechanical cooling hours by outdoor air (one signal) | stacked bar | hidden |
| `economizer-delta` | Economizer: free-cooling delta scatter | scatter | Overview |
| `economizer-mat-residual` | Economizer: MAT residual | line, fault lane | Overview |
| `economizer-temps` | Economizer: temperatures and OA damper | line, fault lane | Overview |
| `ahu_dats`, `fan_speeds`, `duct_static_ts` | AHU timeseries (DAT with setpoint and AHU-SATDEV lane, fan, duct static) | line | Overview |
| `ahu_dats_box`, `ahu_mats`, `ahu_rats`, `ahu_dampers` | AHU DAT, MAT, RAT and OA damper: one box per AHU, its own fan is the run proof (SQL `box_plot_stats.sql`) | boxplot | Overview |
| `duct_static_box` | AHU — duct static, fan on | boxplot | Overview |
| `chw_temps_ts`, `cw_temps_ts` | CHW and condenser-water temperatures | line | Overview |
| `zone_comfort_rank` | Zones — comfort ranking | bar and pie | Overview |
| `zone_temps` | Zones — space temps, 10th–90th band and median (SQL `zone_percentile_band.sql`; searchable legend beside the plot highlights and filters zones) | line | Overview |
| `vav_health` | VAV — health | bar and pie | Overview |
| `vav_damper_box`, `vav_reheat_valve_box`, `vav_reheat_dats` | VAV damper, reheat valve, discharge temp: one box per VAV, fan-running filter (SQL `box_plot_stats.sql`) | boxplot | Overview |
| `meter_elec_cdd`, `meter_gas_hdd` | Monthly energy vs degree days | scatter and bar | Overview |
| `energy-demand-heatmap` | Interval demand heatmap | heatmap | Overview, per meter |
| `energy-interval-demand` | Interval demand | line | Overview |
| `energy-monthly` | Monthly energy | line | Overview |
| `energy-weather-scatter` | Energy vs degree days | scatter and bar | Overview |
| `energy-demand-peak` | Monthly peak kW vs kWh | bar and line | Overview |
| `energy-peak-cooling` | Peak demand, cooling days vs other days | bar | Overview |
| `energy-mv` | M&V baseline vs reporting | scatter and line | Overview |
| `energy-peer-bullet`, `energy-peer-bars`, `energy-ranked-eui` | Site EUI vs peers | bar | Overview |
| `energy-rolling12` | Rolling 12-month EUI | line | Overview |
| `energy-intensity-heatmap` | Intensity heatmap (site × month) | heatmap | Overview |
| `energy-stacked-meters` | Stacked monthly energy by meter | stacked bar | Overview |
| `bas-vs-web-oat` | BAS vs web outdoor-air temperature | line, band, fault lane | Fault detection |
| `bas-vs-web-oat-hist` | BAS vs web outdoor-air deviation | bar | hidden |
| `fdd-sensor-fault` | Sensor sweep faults (equipment and sensor picker; worst-on-site when FDD hook results exist) | heatmap | Fault detection |

Overview uses **full-width** RCx cards (one column). Analytics **Energy** / **Metering** panels can be shown or hidden; the choice is saved in the browser (`localStorage` key `ofdd-energy-panels`). Electric metering is generic Haystack (`meter` equips, `electric_power` / `electric_energy`); there is no eGauge-specific code. Rollup heuristics (`pickMeterSources` in `rcx-presets.js`) prefer names/tags suggesting **total, RTU, solar, or building** and drop per-phase or leg registers when possible. **Site EUI / peer charts** still use the **largest** meter per site (`loadSites` in `energy.js`). If several full-building meters are modeled separately (main distribution panel plus RTU or solar submeters), monthly metering views can still **add** them—bind one net total per logical meter equip in NF to avoid double counting.

The header **engine badge** comes from the schema probe (`engine` / `engine_label` in the hook result), not from `engine-build.json` (install recipe). The HTML shows “Engine…” until the probe answers.

Chart coverage for all **92** fault rules and **22** analytics SQL templates is documented in [chart-coverage.md](chart-coverage.md) (`python3 scripts/chart_coverage_audit.py` regenerates it).

kWh twins of the meter views use the same id with `-kwh`. Backends and export limits are on [DuckDB vs Timescale](editions.html).

## Occupancy schedule

The weekly runtime charts and VAV-1 / SCHED-1 use one weekly calendar, in the site time zone. The first source that is set wins:

| # | Source | Notes |
|---|---|---|
| 1 | Calendar saved from the Overview | Per site, on both engines: `fdd.rule_config` rule `OCC-CALENDAR` on Timescale, `<parquetDir>/calendars.json` on DuckDB |
| 2 | `schedule` app option | The same document as JSON: `{"timezone", "days": {"mon": {"occupied", "start", "end"}, ...}, "zone_band": {"lo_c", "hi_c"}}`. One per app. A missing day or field takes the default; an invalid document is logged and ignored. Optional since the Overview can save on both engines. |
| 3 | NF schedule bound to the site's occupancy point | Read only |
| 4 | Default | Mon-Fri 07:00-17:00, Sat-Sun 09:00-13:00 (58 h/week) |

The Overview's **Weekly occupancy** shows the calendar as seven rows: occupied or closed, start, end and the hours of the day, with the week's total.
**Copy Monday to weekdays** and **Reset to default** change the rows; nothing is stored until **Save**. An end at or before the start runs into
the next day. A row that is not valid blocks Save and says why; the other rows stay editable. Saving needs a login. Two people saving at once
cannot overwrite each other: the second is asked to reload. The hourly run uses a saved calendar from its next run.

## Occupied zone temperature range

The Overview's two-handle slider, beside the occupancy calendar, sets the band occupied zones should hold.

| | |
|---|---|
| Limits | 65-80 F (18.333-26.667 C). Values are clamped; never negative. |
| Default | 69-75 F (20.556-23.889 C), used when nothing valid is saved. |
| Minimum gap | 2 F (1.111 K). The handles stop that far apart, and the server enforces the same gap. |
| Units | Stored in degC. Shown in the unit system of the SI/imperial button; imperial is display only and never stored. |
| Saved where | In the site's occupancy calendar document (`OCC-CALENDAR`, field `zone_band: {lo_c, hi_c}`), so it is per site, revisioned, and rolled back or reset with the calendar. It is saved with the calendar, by the same **Save**. |
| Rejected | A saved or posted band that is missing, non-numeric, NaN or inverted (low above high) is refused and nothing is stored. An unusable stored band reads as the 69-75 F default. |

It feeds, on both backends:

| Consumer | Parameters |
|---|---|
| Zone comfort analytics and charts | `{lo}` / `{hi}` of `sql/analytics/zone_comfort.sql`; a zone's own setpoint band still wins on the chart |
| Zone comfort FDD rules | VAV-1 `ZONE_T_LO` / `ZONE_T_HI`, SCHED-1 `comfort_low` / `comfort_high`; the run records the band in `parameters.zone_band` |

Precedence, lowest to highest: shipped rule thresholds (69-75 F) < saved band (site calendar, else `schedule` option) < site rule tuning < equipment rule tuning. If only one end of a pair is tuned, the band supplies the other end while the gap stays at least 2 F.
