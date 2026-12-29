// Timescale-only on-request hook: replay fault_timeline samples over stored input history.
//
//   POST /api/v1/apps/open-fdd/hooks/fdd-backfill
//        {"dryRun": "true", "cursor": "2026-11-02T00:00:00Z", "chunkHours": "24"}
//        or {"args": {"dryRun": "true", ...}} (same fields; NF StartHook is usually flat)
//   GET  /api/v1/apps/open-fdd/hooks/fdd-backfill/runs?include_results=true
//
// Authenticated only (Caddy @quietPost): not available on the anonymous wall-TV URL.
// Each invocation processes one time chunk (default 24 h). The answer includes nextCursor until done.
// Idempotent: chunks that already have fault_timeline samples spanning the window are skipped.
// dryRun reports planned sample counts without writing.
const startArgs = require('./lib/start-hook-args.js');
const settings = require('./lib/settings.js');
const { runTimelineBackfill } = require('./lib/fdd-backfill.js');

const argsOf = (ctx) => startArgs.startHookArgs(ctx);
const normalizeArgs = (args) => startArgs.normalizeStartHookArgs(args, {
  jsonFields: ['equips'],
  numberFields: ['chunkHours'],
  booleanFields: ['dryRun'],
});

async function handle({ sdk, args = {}, config: rawConfig = {} }) {
  args = normalizeArgs(args);
  const log = (m) => (sdk && sdk.logEvent ? sdk.logEvent(m) : console.log(m));
  const config = settings.normalizeConfig(rawConfig);
  const result = await runTimelineBackfill({ sdk, config, args });
  log(JSON.stringify(result));
  return result;
}

const hook = async (ctx) => handle({ sdk: ctx.sdk, args: argsOf(ctx), config: ctx.config || {} });
module.exports = Object.assign(hook, { handle, argsOf, normalizeArgs, runTimelineBackfill });