// Emit Turtle for shared/fixtures/rdf-export-model.json (stdout). Used by RDF parity tests (#43).
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const fixture = JSON.parse(readFileSync(`${ROOT}/shared/fixtures/rdf-export-model.json`, "utf8"));
const staticDir = new URL("../../static/", import.meta.url);
const ctx = vm.createContext({ console, URLSearchParams, TextDecoder, atob, btoa });
vm.runInContext(readFileSync(new URL("model.js", staticDir), "utf8"), ctx, { filename: "model.js" });
const { turtle } = vm.runInContext(`
  const records = ${JSON.stringify(fixture.records)};
  const of = (t) => records.filter((r) => r.pointType === t);
  const model = {
    sites: of("SITE"),
    equips: of("EQUIPMENT"),
    devices: of("DEVICE"),
    points: records.filter((r) => !ENTITY_TYPES.includes(r.pointType)).map(toPoint),
  };
  modelToTurtle(model, "urn:nf:", { nfBase: "http://nf.example.test/" });
`, ctx);
process.stdout.write(turtle);