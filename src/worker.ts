// Cloudflare Workers entry. Each request (and each cron run) boots the app with
// its own short-lived Postgres connection, then closes it after the response.
import { drainAws } from "./aws.js";
import { bootFromEnv } from "./boot.js";
import { flushUnreportedUsage, pruneSignupIps } from "./services/billing.js";

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    const { app, ctx: appCtx } = await bootFromEnv({ worker: true });
    try {
      return await app.fetch(request);
    } finally {
      ctx.waitUntil(appCtx.db.close?.() ?? Promise.resolve());
      if (appCtx.pending?.length) ctx.waitUntil(drainAws(appCtx));
    }
  },

  // wrangler.jsonc → triggers.crons ("*/15 * * * *"): report metered usage to Stripe.
  async scheduled(_controller: unknown, _env: unknown, ctx: ExecutionContext): Promise<void> {
    const { ctx: appCtx } = await bootFromEnv({ worker: true });
    try {
      const result = await flushUnreportedUsage(appCtx);
      console.log("[cron] flush-usage", JSON.stringify(result));
      // Separate step so a pruning failure never hides the usage flush result.
      try {
        console.log("[cron] prune-signup-ips", await pruneSignupIps(appCtx.db));
      } catch (err) {
        console.error("[cron] prune-signup-ips failed", err);
      }
    } finally {
      ctx.waitUntil(appCtx.db.close?.() ?? Promise.resolve());
      if (appCtx.pending?.length) ctx.waitUntil(drainAws(appCtx));
    }
  },
};
