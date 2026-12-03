// The pinned core checkout (python scripts/fetch_core.py -> .core/, or the directory in OPENFDD_CORE).
// A few tests compare the hooks with core sources (sql/fdd, scripts, the Python renderers); they are skipped, with this
// message, when the checkout is absent. Python subprocesses import the core package from CORE.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const CORE = path.resolve(process.env.OPENFDD_CORE || path.join(repo, ".core"));
export const HAVE_CORE = existsSync(path.join(CORE, "sql", "fdd"));
export const coreSkip = HAVE_CORE ? false : "needs the pinned core checkout (python scripts/fetch_core.py)";
export const coreUrl = (rel) => pathToFileURL(path.join(CORE, rel));
