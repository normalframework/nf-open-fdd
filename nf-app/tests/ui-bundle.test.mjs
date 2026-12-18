// node --test nf-app/tests/ui-bundle.test.mjs — standalone UI zip size and CSP (#43).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILD = path.join(ROOT, "scripts/nf/build_ui_bundle.py");
const PYTHON = process.env.OPENFDD_PYTHON || (process.platform === "win32" ? "python" : "python3");
const MAX_GZIP = Math.floor(1.5 * 1024 * 1024);

test("build_ui_bundle.py --check passes", () => {
  const r = spawnSync(PYTHON, [BUILD, "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
});

test("UI bundle gzip is under 1.5 MB and HTML has no https script src", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ofdd-ui-bundle-"));
  const r = spawnSync(PYTHON, [BUILD, "--out", out], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const zipName = fs.readdirSync(out).find((f) => f.endsWith(".zip") && !f.endsWith(".sha256"));
  assert.ok(zipName);
  const zipPath = path.join(out, zipName);
  const raw = fs.readFileSync(zipPath);
  assert.ok(zlib.gzipSync(raw, { level: 9 }).length <= MAX_GZIP);
  for (const html of ["index.html", "chart.html", "tree.html"]) {
    const extract = spawnSync(PYTHON, ["-c", "import sys, zipfile; print(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]).decode('utf-8'))", zipPath, html], { encoding: "utf8" });
    assert.equal(extract.status, 0, extract.stderr);
    const remote = [...extract.stdout.matchAll(/<script[^>]+src="(https:\/\/[^"]+)"/g)];
    assert.deepEqual(remote, [], `${html} must not reference remote script src`);
  }
});