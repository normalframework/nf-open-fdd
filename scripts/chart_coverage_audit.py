#!/usr/bin/env python3
"""Chart coverage audit: 92 FDD rules + 22 analytics SQL templates -> dashboard charts.

Writes docs/chart-coverage.md (committed). Used by nf-app/tests/chart-coverage.test.mjs.
Plugin UI only; rule SQL lives in the pinned core.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "nf-app" / "static"
OUT = ROOT / "docs" / "chart-coverage.md"

FDD_PLOT = "Fault Detection · rule plot (equipment row)"
CHARTS_TAB = "Charts · point history (when bound)"

DEDICATED: dict[str, list[str]] = defaultdict(list)

# rcx-parity.json fault lanes
parity = json.loads((ROOT / "nf-app" / "rcx-parity.json").read_text())
for view, ids in parity.get("fault_lanes", {}).items():
    if view.startswith("_"):
        continue
    tab = "Fault Detection" if view.startswith("bas-vs-web") else "Analytics"
    for rid in ids:
        DEDICATED[rid].append(f"{tab} · `{view}` fault lane")

def _rcx_views() -> dict:
    raw = subprocess.check_output(["node", "scripts/list_rcx_views.mjs"], cwd=ROOT, text=True)
    return json.loads(raw)


# rcx_presets.json fault_rules for registered views
presets_doc = json.loads((ROOT / "open_fdd" / "data" / "rcx_presets.json").read_text())
_view_doc = _rcx_views()
view_ids = set(_view_doc["ids"])
for p in presets_doc.get("presets", []):
    pid = p.get("id")
    if pid not in view_ids:
        continue
    for rid in p.get("fault_rules") or []:
        DEDICATED[rid].append(f"Analytics · `{pid}` fault lane")

# timeseriesPreset rules= in rcx-presets.js
js = (STATIC / "rcx-presets.js").read_text()
for m in re.finditer(
    r'timeseriesPreset\(\{[^}]*id:\s*"([^"]+)"[^}]*rules:\s*\[([^\]]+)\]', js, re.S
):
    vid, rlist = m.group(1), m.group(2)
    for rid in re.findall(r'"([^"]+)"', rlist):
        DEDICATED[rid].append(f"Analytics · `{vid}` fault lane")

for rid in ["SV-RANGE", "SV-RATE", "SV-SPIKE", "SV-STALE", "SV-FLATLINE"]:
    DEDICATED[rid].append("Analytics · `fdd-sensor-fault`")

UTIL_MAP = {
    "UTIL-INTERVAL": "Analytics · `energy-interval-demand`",
    "UTIL-MONTHLY": "Analytics · `energy-monthly`",
}
for rid, loc in UTIL_MAP.items():
    DEDICATED[rid].append(loc)

SITE_METRICS = {"ZONE-COMFORT-PCT", "AVG-ZONE-TEMP", "FAN-RUNTIME-HOURS", "FAULT-ELAPSED-HOURS"}
for rid in SITE_METRICS:
    DEDICATED[rid].append("(removed) `fdd-site-metrics` chart dropped; metrics stay on FDD result points")

DEDICATED["SCHED-MOTOR-OFFHRS"].append("Analytics hidden views · weekly motor fault lane (tabHidden)")
DEDICATED["PID-HUNT-1"].append("Analytics hidden views · duct_static_ts fault lane (tabHidden)")

# Role overlap: rule required_roles -> views that require/superset those roles
view_roles = {v["id"]: (v["tab"], set(v["roles"])) for v in _view_doc["views"]}

catalog = json.loads((STATIC / "fdd-catalog.json").read_text())
rules = catalog["rules"]
assert len(rules) == 92, f"expected 92 rules, got {len(rules)}"

RELATED: dict[str, list[str]] = defaultdict(list)
for r in rules:
    rid = r["id"]
    need = set(r.get("required_roles") or []) | set(r.get("optional_roles") or [])
    if not need:
        continue
    for vid, (tab, vroles) in view_roles.items():
        if vroles and need & vroles:
            RELATED[rid].append(f"{tab} · `{vid}` (shared roles)")

ANALYTICS_SQL = sorted(p.name.replace(".sql", "") for p in (ROOT / "nf-app" / "rules" / "analytics").glob("*.sql"))
assert len(ANALYTICS_SQL) == 22

SQL_UI = {
    "motor_weekly_runtime": "Overview/Analytics · weekly + daily motor run-hour views",
    "motor_weekly_runtime_skipped": "Overview · motor-weekly skipped legend (hook)",
    "zone_percentile_band": "Overview · `zone_temps`",
    "zone_satisfied_fraction": "FDD hook session only (zone fraction in `fdd.input_sample`; no dashboard series)",
    "box_plot_stats": "Overview · VAV/AHU box plots",
    "box_plot_outliers": "Overview · VAV/AHU box plots",
    "mech_cooling_oat_bins": "Overview · mech-cooling-* views",
    "economizer_metrics": "Overview · economizer views",
    "economizer_points": "Overview · economizer views",
    "bas_vs_web_oat": "Overview · economizer; Fault Detection · bas-vs-web-oat",
    "bas_vs_web_points": "Overview · economizer; Fault Detection · bas-vs-web-oat",
    "meter_daily": "**unused in UI** (energy charts aggregate in browser)",
    "mv_change_point_daily": "Analytics · `energy-mv` (M&V hook path)",
    "zone_comfort": "**unused in UI** (comfort ranking uses in-browser band math)",
    "reset_scatter": "**unused in UI** (scatter presets pair in browser)",
    "diurnal_hourly": "**unused in UI** (no sql_grid kind yet)",
    "pid_hunting_proxy": "**unused in UI** (no sql_grid kind yet)",
    "anomaly_zscore": "**unused in UI** (z-score styling is in-browser on multi-equip charts)",
    "anomaly_series_coverage": "**unused in UI**",
    "role_timeseries": "FDD hook / agent tools only",
    "sensor_stats": "FDD sensor sweep hook only",
    "setpoints_latest": "**unused in UI**",
}

SQL_MISSING = [k for k, v in SQL_UI.items() if v.startswith("**unused")]


def rule_chart_at(rid: str) -> str:
    locs = []
    seen = set()
    for x in DEDICATED.get(rid, []) + RELATED.get(rid, [])[:3]:
        if x not in seen:
            seen.add(x)
            locs.append(x)
    locs.append(FDD_PLOT)
    if rid.startswith("SV-"):
        locs.append(CHARTS_TAB)
    return "; ".join(locs)


def main() -> int:
    lines = [
        "# Chart coverage audit",
        "",
        "Auto-generated by `python3 scripts/chart_coverage_audit.py`. Do not hand-edit.",
        "",
        f"- **Fault rules:** {len(rules)} (pinned `static/fdd-catalog.json`)",
        f"- **Analytics SQL templates:** {len(ANALYTICS_SQL)} (`nf-app/rules/analytics/*.sql`)",
        f"- **Registered RCx views:** {len(view_ids)}",
        "",
        "Every fault rule is charted at minimum via the **Fault Detection rule plot** when the equipment "
        "has the rule's bound roles. Dedicated dashboard views add fault lanes or related signals.",
        "",
        "## Fault rules",
        "",
        "| Rule | Charted at |",
        "|------|------------|",
    ]
    missing_dedicated: list[str] = []
    for r in sorted(rules, key=lambda x: x["id"]):
        rid = r["id"]
        ded = set(DEDICATED.get(rid, [])) | set(RELATED.get(rid, [])[:3])
        if not ded:
            missing_dedicated.append(rid)
        chart = rule_chart_at(rid)
        lines.append(f"| `{rid}` | {chart} |")

    lines.extend(
        [
            "",
            "## Analytics SQL",
            "",
            "| SQL template | Dashboard / hook |",
            "|--------------|------------------|",
        ]
    )
    for name in ANALYTICS_SQL:
        lines.append(f"| `{name}.sql` | {SQL_UI.get(name, '**unmapped**')} |")

    lines.extend(
        [
            "",
            "## SQL runnable on history but not shown in the dashboard",
            "",
        ]
    )
    for name in SQL_MISSING:
        lines.append(f"- `{name}.sql` — {SQL_UI[name]}")

    lines.extend(
        [
            "",
            "## Notes",
            "",
            "- Metric rules (`ZONE-COMFORT-PCT`, `AVG-ZONE-TEMP`, `FAN-RUNTIME-HOURS`) use **Overview · `fdd-site-metrics`**; they do not draw fault lanes.",
            "- `zone_satisfied_fraction` is computed during FDD runs for motor/off-hours rules; it is stored in engine history, not plotted directly.",
            "",
        ]
    )

    OUT.write_text("\n".join(lines), encoding="utf-8")
    print(f"wrote {OUT} ({len(rules)} rules, {len(SQL_MISSING)} unused SQL templates)")
    if missing_dedicated:
        print(f"rules with only generic FDD plot (no dedicated view): {len(missing_dedicated)}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())