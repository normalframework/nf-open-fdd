#!/usr/bin/env python3
"""Zip a standalone Open-FDD UI static bundle for embedding (#43).

Produces build/dist/open-fdd-ui-<version>.zip and a sibling .sha256 file. Contents are vendored
nf-app/static assets only (no hooks, no Clerk CDN — embed hosts supply API auth per docs/embed-open-fdd-ui.md).

    python3 scripts/nf/build_ui_bundle.py [--out build/dist]
    python3 scripts/nf/build_ui_bundle.py --check
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import re
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
STATIC = ROOT / "nf-app" / "static"
VERSION = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
MAX_GZIP_BYTES = int(1.5 * 1024 * 1024)
FIXED_ZIP_TIME = (2026, 1, 1, 0, 0, 0)
HTML_FILES = ("index.html", "chart.html", "tree.html")


def embed_nf_js(src: str) -> str:
    """Drop Clerk remote load; embed mode uses same-origin API tokens (see docs/embed-open-fdd-ui.md)."""
    return re.sub(
        r"  if \(info\.provider !== \"IAM_NF_CLERK\"[\s\S]*?  return info;\n\}",
        "  if (info.provider !== \"IAM_NF_CLERK\" || !info.clientid) return info;\n"
        "  throw new Error(\"standalone UI bundle: Clerk sign-in is not bundled; use LAN auth or an API token (see docs/embed-open-fdd-ui.md)\");\n}",
        src,
        count=1,
    )


def collect_files(stage: Path) -> list[str]:
    rels: list[str] = []
    for html in HTML_FILES:
        shutil.copy2(STATIC / html, stage / html)
        rels.append(html)
    for path in sorted(STATIC.rglob("*")):
        if not path.is_file():
            continue
        if path.name in HTML_FILES:
            continue
        dest = stage / path.relative_to(STATIC)
        dest.parent.mkdir(parents=True, exist_ok=True)
        data = path.read_bytes()
        if path.name == "nf.js":
            data = embed_nf_js(data.decode("utf-8")).encode("utf-8")
        dest.write_bytes(data)
        rels.append(dest.relative_to(stage).as_posix())
    meta = (
        f'{{"bundle":"open-fdd-ui","version":"{VERSION}",'
        '"clerk":"excluded","note":"Serve this tree behind a reverse proxy to your Open-FDD UI API host."}\n'
    )
    (stage / "embed-bundle.json").write_text(meta, encoding="utf-8")
    rels.append("embed-bundle.json")
    return sorted(set(rels))


def write_zip(stage: Path, files: list[str], dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as z:
        for rel in files:
            zi = zipfile.ZipInfo(rel, FIXED_ZIP_TIME)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            z.writestr(zi, (stage / rel).read_bytes())


def gzip_size(data: bytes) -> int:
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0) as gz:
        gz.write(data)
    return buf.tell()


def check_html_scripts(stage: Path) -> list[str]:
    bad = []
    for html in HTML_FILES:
        text = (stage / html).read_text(encoding="utf-8")
        for m in re.finditer(r'<script[^>]+src="([^"]+)"', text):
            src = m.group(1)
            if src.startswith("https://"):
                bad.append(f"{html}: remote script {src}")
    return bad


def build(out_dir: Path) -> tuple[Path, Path]:
    with tempfile.TemporaryDirectory(prefix="open-fdd-ui-") as tmp:
        stage = Path(tmp)
        files = collect_files(stage)
        bad = check_html_scripts(stage)
        if bad:
            raise SystemExit("bundle HTML must not load remote scripts:\n  " + "\n  ".join(bad))
        out_dir.mkdir(parents=True, exist_ok=True)
        zip_path = out_dir / f"open-fdd-ui-{VERSION}.zip"
        write_zip(stage, files, zip_path)
        raw = zip_path.read_bytes()
        gz = gzip_size(raw)
        if gz > MAX_GZIP_BYTES:
            raise SystemExit(f"bundle gzip size {gz} exceeds {MAX_GZIP_BYTES} bytes")
        digest = hashlib.sha256(raw).hexdigest()
        sha_path = zip_path.with_name(f"{zip_path.name}.sha256")
        sha_path.write_text(f"{digest}  {zip_path.name}\n", encoding="utf-8")
        return zip_path, sha_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "build" / "dist")
    parser.add_argument("--check", action="store_true", help="rebuild in a temp dir and verify size and HTML scripts")
    args = parser.parse_args(argv)
    if args.check:
        with tempfile.TemporaryDirectory() as tmp:
            build(Path(tmp) / "out")
        print("UI bundle check OK")
        return 0
    z, s = build(args.out)
    print(f"wrote {z} and {s}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())