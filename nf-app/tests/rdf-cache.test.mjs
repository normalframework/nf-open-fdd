// node --test nf-app/tests/rdf-cache.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const rdf = require("../hooks/rdf.js");

const model = () => ({
  sites: [{ uuid: "s1", name: "S", pointType: "SITE", attrs: { id: "s" } }],
  equips: [],
  devices: [],
  points: [{ uuid: "p1", name: "T", dis: "T", tags: ["temp"], equipRef: "", siteRef: "s", unit: "°C", kind: "Number", cls: "" }],
});

test("RDF cache returns the same turtle without regenerating when model tags unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-rdf-cache-"));
  try {
    const m = model();
    const base = "urn:nf:";
    const tag = rdf.modelTagHash(m, base, "");
    const turtle = "@prefix local: <urn:nf:> .\n";
    rdf.writeCachedTurtle(dir, tag, { base, nfBase: "", turtle, built_at: new Date().toISOString() });
    const hit = rdf.readCachedTurtle(dir, tag, base, "");
    assert.ok(hit);
    assert.equal(hit.turtle, turtle);
    assert.equal(hit.fromCache, true);
    const miss = rdf.readCachedTurtle(dir, tag, "urn:other:", "");
    assert.equal(miss, null);
    const manifest = rdf.readCacheManifest(dir);
    assert.equal(manifest.model_tag, tag);
    assert.equal(manifest.base, base);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildTurtle returns fromCache on second call with same model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-rdf-build-"));
  const recs = [
    { uuid: "s1", name: "S", pointType: "SITE", attrs: { id: "s", markers: "site" } },
    { uuid: "p1", name: "T", pointType: "POINT", attrs: { siteRef: "s", markers: "point,sensor,temp,his", kind: "Number", unit: "degC" } },
  ];
  const http = {
    post: async (_url, body) => {
      const site = body.structuredQuery?.field?.text;
      const out = body.layer === "model"
        ? recs.filter((r) => r.pointType !== "POINT")
        : recs.filter((r) => r.pointType === "POINT" && (!site || r.attrs.siteRef === site));
      return { data: { points: out, totalCount: out.length } };
    },
  };
  const sdk = { http, config: {} };
  try {
    const a = await rdf.buildTurtle(sdk, { rdfCacheDir: dir, nfBase: "" }, {});
    assert.ok(a.turtle.includes("@prefix"));
    assert.equal(a.fromCache, false);
    const b = await rdf.buildTurtle(sdk, { rdfCacheDir: dir, nfBase: "" }, {});
    assert.equal(b.fromCache, true);
    assert.equal(b.turtle, a.turtle);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cacheDirOf resolves hook arg and env", () => {
  const a = rdf.cacheDirOf({ rdfCacheDir: "/tmp/rdf-test" }, {});
  assert.match(a, /rdf-test$/);
  const prev = process.env.OPENFDD_RDF_CACHE_DIR;
  process.env.OPENFDD_RDF_CACHE_DIR = "/tmp/from-env";
  try {
    assert.match(rdf.cacheDirOf({}, {}), /from-env$/);
  } finally {
    if (prev === undefined) delete process.env.OPENFDD_RDF_CACHE_DIR;
    else process.env.OPENFDD_RDF_CACHE_DIR = prev;
  }
});