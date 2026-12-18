// Mock NF 3.10 fidelity (#37): cache headers, run lifecycle, execute mode, 401 retry, static shapes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MOCK = fileURLToPath(new URL("../dev/mock-nf.mjs", import.meta.url));
const PYTHON = process.env.OPENFDD_PYTHON || (process.platform === "win32" ? "python" : "python3");
const REPO = fileURLToPath(new URL("../..", import.meta.url));

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function startMock(env = {}, args = []) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [MOCK, String(port), ...args], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, MOCK_NOW: "2026-11-18T20:00:00Z", ...env },
  });
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (c) => reject(new Error("mock exited " + c)));
    child.stdout.on("data", (d) => { if (String(d).includes("mock NF:")) resolve(); });
  });
  return { base, stop: () => { child.removeAllListeners("exit"); child.kill(); } };
}

/** One retry after a mock 401, like a portal client refreshing its bearer token. */
async function fetchWithAuthRetry(base, path, tokenRef) {
  const headers = tokenRef.value ? { Authorization: `Bearer ${tokenRef.value}` } : {};
  let r = await fetch(base + path, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" });
  if (r.status === 401) {
    tokenRef.value = "fresh-token";
    r = await fetch(base + path, { method: "POST", headers: { Authorization: "Bearer fresh-token", "Content-Type": "application/json" }, body: "{}" });
  }
  return r;
}

let plain;
before(async () => { plain = await startMock(); });
after(() => plain.stop());

test("static assets: NF cache headers, ETag and 304", async () => {
  const r = await fetch(plain.base + "/api/v1/apps/static/open-fdd/nf.js");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "max-age=3600, must-revalidate");
  const etag = r.headers.get("etag");
  assert.ok(etag);
  const again = await fetch(plain.base + "/api/v1/apps/static/open-fdd/nf.js", { headers: { "If-None-Match": etag } });
  assert.equal(again.status, 304);
  const html = await fetch(plain.base + "/api/v1/apps/static/open-fdd/index.html");
  assert.equal(html.headers.get("cache-control"), "max-age=300");
});

test("deployed HTML stamps ?v= on every local js/css reference", () => {
  const py = `
import json, re, sys
sys.path.insert(0, ${JSON.stringify(REPO + "/scripts/nf/hooks")})
import nf_app_sync as sync
m = sync.manifest(__import__("pathlib").Path(${JSON.stringify(REPO + "/nf-app/app.json")}))
ref = re.compile(r'(?<![\\w-])(src|href)="(?![a-z][a-z0-9+.-]*:|/|#)([^"?#]+\\.(?:js|mjs|css))"')
stamp = re.compile(r'\\.(?:js|mjs|css)\\?v=[0-9a-f]{10}"')
for rel in ("static/index.html", "static/chart.html", "static/tree.html"):
    text = sync.deploy_bytes(m, rel).decode("utf-8")
    for mo in ref.finditer(text):
        assert stamp.search(mo.group(0)), f"{rel}: {mo.group(2)} missing ?v= stamp"
print("ok")
`;
  assert.equal(execFileSync(PYTHON, ["-c", py], { encoding: "utf8" }).trim(), "ok");
});

test("static redirect is 301; static 404 is text/plain; point/updates/data is 200 []", async () => {
  const redir = await fetch(plain.base + "/", { redirect: "manual" });
  assert.equal(redir.status, 301);
  assert.equal(new URL(redir.headers.get("location"), plain.base).pathname, "/api/v1/apps/static/open-fdd/");
  const miss = await fetch(plain.base + "/api/v1/apps/static/open-fdd/missing-asset.js");
  assert.equal(miss.status, 404);
  assert.match(await miss.text(), /^Not Found/);
  const upd = await fetch(plain.base + "/api/v1/point/updates/data?uuids=00000000-0000-0000-0000-000000000000");
  assert.equal(upd.status, 200);
  assert.deepEqual(await upd.json(), []);
});

test("hook runs: RUNNING then SUCCESS or ABORTED", async () => {
  const slow = await startMock({ MOCK_RUN_DELAY_MS: "80", MOCK_RUN_OUTCOME: "SUCCESS" });
  try {
    const started = await fetch(slow.base + "/api/v1/apps/open-fdd/hooks/schema", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const { pid } = await started.json();
    const running = await (await fetch(slow.base + `/api/v1/apps/open-fdd/hooks/schema/runs?page_size=1&include_results=true`)).json();
    assert.equal(running.runs[0].pid, pid);
    assert.equal(running.runs[0].state, "STATE_RUNNING");
    await new Promise((ok) => setTimeout(ok, 120));
    const done = await (await fetch(slow.base + `/api/v1/apps/open-fdd/hooks/schema/runs?page_size=1&include_results=true`)).json();
    assert.equal(done.runs[0].state, "STATE_SUCCESS");
  } finally {
    slow.stop();
  }
  const abort = await startMock({ MOCK_RUN_DELAY_MS: "30", MOCK_RUN_OUTCOME: "ABORTED" });
  try {
    await fetch(abort.base + "/api/v1/apps/open-fdd/hooks/schema", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    await new Promise((ok) => setTimeout(ok, 60));
    const done = await (await fetch(abort.base + "/api/v1/apps/open-fdd/hooks/schema/runs?page_size=1&include_results=true")).json();
    assert.equal(done.runs[0].state, "STATE_ABORTED");
    assert.match(done.runs[0].message || "", /timeout exceeded/i);
  } finally {
    abort.stop();
  }
});

test("execute mode runs the real schema hook handle()", async () => {
  const ex = await startMock({ MOCK_RUN_DELAY_MS: "50" }, ["--execute"]);
  try {
    const started = await fetch(ex.base + "/api/v1/apps/open-fdd/hooks/schema", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const { pid } = await started.json();
    await new Promise((ok) => setTimeout(ok, 200));
    const runs = await (await fetch(ex.base + `/api/v1/apps/open-fdd/hooks/schema/runs?page_size=1&include_results=true`)).json();
    assert.equal(runs.runs[0].pid, pid);
    assert.equal(runs.runs[0].state, "STATE_SUCCESS");
    const blob = JSON.stringify(runs.runs[0].results?.[""]?.events || []);
    assert.match(blob, /\\"ok\\":true|\\"skipped\\":true|execute: hook finished/);
  } finally {
    ex.stop();
  }
});

test("configurable 401 path retries once with Authorization", async () => {
  const auth = await startMock({ MOCK_401_PATH: "/api/v1/point/query", MOCK_401_ONCE: "1" });
  try {
    const token = { value: "" };
    const r = await fetchWithAuthRetry(auth.base, "/api/v1/point/query", token);
    assert.equal(r.status, 200);
    assert.equal(token.value, "fresh-token");
  } finally {
    auth.stop();
  }
});