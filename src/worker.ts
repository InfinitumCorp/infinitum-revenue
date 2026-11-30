// Cloudflare Workers entry. Each request (and each cron run) boots the app with
// its own short-lived Postgres connection, then closes it after the response.
import { drainAws } from "./aws.js";
import { bootFromEnv } from "./boot.js";
import { runCronJobs } from "./cron.js";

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

  // wrangler.jsonc → triggers.crons ("*/15 * * * *"): usage to Stripe, payout and refund retries (src/cron.ts).
  async scheduled(_controller: unknown, _env: unknown, ctx: ExecutionContext): Promise<void> {
    const { ctx: appCtx } = await bootFromEnv({ worker: true });
    try {
      console.log("[cron]", JSON.stringify(await runCronJobs(appCtx)));
    } finally {
      ctx.waitUntil(appCtx.db.close?.() ?? Promise.resolve());
      if (appCtx.pending?.length) ctx.waitUntil(drainAws(appCtx));
    }
  },
};
