#!/usr/bin/env python3
"""Regenerate the OpenAPI InputName enum and markdown table from openfdd-roles.json (#43).

    python3 scripts/nf/sync_openapi_input_names.py            # update openapi/open-fdd-ui-api.yaml
    python3 scripts/nf/sync_openapi_input_names.py --check  # exit 1 when stale (CI)
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ROLES_PATH = ROOT / "nf-app" / "static" / "roles" / "openfdd-roles.json"
OPENAPI_PATH = ROOT / "openapi" / "open-fdd-ui-api.yaml"
MARKER_START = "    InputName:\n"
MARKER_END = "    Capabilities:\n"


def qudt_wire(unit: str | None) -> str:
    if not unit:
        return "null"
    return unit.removeprefix("unit:")


def legacy_cell(legacy_keys: list[str] | None) -> str:
    if not legacy_keys:
        return "``"
    return f"`{legacy_keys[0]}`"


def input_name_block(roles_path: Path = ROLES_PATH) -> tuple[str, list[str]]:
    data = json.loads(roles_path.read_text(encoding="utf-8"))
    inputs = sorted((r for r in data["roles"] if r.get("rule_input")), key=lambda r: r["role"])
    names = [r["role"] for r in inputs]
    n = len(names)
    lines = [
        "    InputName:",
        "      type: string",
        "      description: |",
        f"        One of the {n} `rule_input` roles in `roles/openfdd-roles.json` ({data.get('version', '')}). "
        "Commands and feedback are",
        "        separate roles. `legacy_keys` still resolve in saved tuning and on existing sites; they are not",
        "        values of this enum. `supply_fan_speed_command` is read by FC1 and is not a rule input in this version.",
        "",
        "        | Role | Unit | Legacy key |",
        "        |---|---|---|",
    ]
    for r in inputs:
        wire = qudt_wire(r.get("unit"))
        unit_cell = "null" if wire == "null" else f"`{wire}`"
        lines.append(f"        | `{r['role']}` | {unit_cell} | {legacy_cell(r.get('legacy_keys'))} |")
    lines.extend(
        [
            "      enum:",
            *[f"        - {name}" for name in names],
            "      example: outdoor_air_intake_temperature",
            "",
        ]
    )
    return "\n".join(lines), names


def patch_openapi(text: str, block: str) -> str:
    start = text.index(MARKER_START)
    end = text.index(MARKER_END, start)
    return text[:start] + block + text[end:]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail when the OpenAPI file is stale")
    parser.add_argument("--roles", type=Path, default=ROLES_PATH)
    parser.add_argument("--openapi", type=Path, default=OPENAPI_PATH)
    args = parser.parse_args(argv)
    block, names = input_name_block(args.roles)
    if len(names) != len(set(names)):
        print("duplicate rule_input role names in roles file", file=sys.stderr)
        return 1
    have = args.openapi.read_text(encoding="utf-8")
    want = patch_openapi(have, block)
    if have == want:
        print(f"InputName OK: {len(names)} rule_input roles")
        return 0
    if args.check:
        print(
            f"{args.openapi.relative_to(ROOT)} is stale (run python3 scripts/nf/sync_openapi_input_names.py)",
            file=sys.stderr,
        )
        return 1
    args.openapi.write_text(want, encoding="utf-8")
    print(f"wrote InputName: {len(names)} roles -> {args.openapi.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())