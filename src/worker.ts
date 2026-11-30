// Cloudflare Workers entry. Each request (and each cron run) boots the app with
// its own short-lived Postgres connection, then closes it after the response.
import { drainAws } from "./aws.js";
import { bootFromEnv } from "./boot.js";
import { flushUnreportedUsage } from "./services/billing.js";
import { retryPendingBankPayouts } from "./services/marketplace.js";
import { sendAutomaticRefunds } from "./services/refunds.js";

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
      // Independent jobs: one failing must not stop the other.
      const jobs = [["flush-usage", flushUnreportedUsage], ["retry-payouts", retryPendingBankPayouts],
        ["automatic-refunds", (c: typeof appCtx) => sendAutomaticRefunds(c)]] as const;
      for (const [name, job] of jobs) {
        try { console.log(`[cron] ${name}`, JSON.stringify(await job(appCtx))); }
        catch (err) { console.error(`[cron] ${name} failed`, err); }
      }
    } finally {
      ctx.waitUntil(appCtx.db.close?.() ?? Promise.resolve());
      if (appCtx.pending?.length) ctx.waitUntil(drainAws(appCtx));
    }
  },
};
