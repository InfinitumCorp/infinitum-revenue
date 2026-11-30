/**
 * Scheduled jobs, shared by the Worker's cron trigger and the `GET /cron/run` route (for hosts
 * without a scheduler of their own, such as the Node server behind an external cron).
 */
import type { Ctx } from "./context.js";
import { flushUnreportedUsage } from "./services/billing.js";
import { retryPendingBankPayouts } from "./services/marketplace.js";
import { sendAutomaticRefunds } from "./services/refunds.js";

export const CRON_JOBS: readonly (readonly [string, (ctx: Ctx) => Promise<unknown>])[] = [
  ["flush-usage", flushUnreportedUsage],
  ["retry-payouts", retryPendingBankPayouts],
  ["automatic-refunds", (ctx) => sendAutomaticRefunds(ctx)],
];

/** Runs every job. They are independent: one failing doesn't stop the others. */
export async function runCronJobs(ctx: Ctx) {
  const out: Record<string, unknown> = {};
  for (const [name, job] of CRON_JOBS) {
    try { out[name] = await job(ctx); }
    catch (err) {
      console.error(`[cron] ${name} failed`, err);
      out[name] = { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return out;
}
