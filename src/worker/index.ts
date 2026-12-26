import { Hono } from "hono";
import openApiSpec from "../../openapi/openapi.json";
import { api } from "./api";
import { runAutopilotSweep } from "./autopilot";
import { securityHeaders } from "./auth";
import { checkWorkerRequestBudget, ResourceBudgetExceededError, withBudgetGuards } from "./budget";
import { maybeWriteDailyBrief } from "./brief";
import { runExternalSync } from "./external";
import { acceptInbound, processInbound } from "./inbound";
import { runMaintenance } from "./maintenance";
import { deliverPushJob, enqueuePendingPushNotifications } from "./push";
import { isolateMtaStsHosts } from "./mta-sts";
import { passkeys } from "./passkeys";
import { draftReply } from "./reply-drafts";
import { isDraftJob, isPushJob, type Env, type MailQueueJob } from "./types";

export const app = new Hono<{ Bindings: Env; Variables: { cspNonce?: string } }>();
app.use("*", securityHeaders);
app.use("*", isolateMtaStsHosts);
app.get("/health", (c) => c.json({ ok: true, service: c.env.APP_NAME, mode: "mail-client", version: 2 }));
app.get("/openapi.json", (c) => c.json(openApiSpec, 200, { "Cache-Control": "public, max-age=3600" }));
app.route("/auth", passkeys);
app.route("/v1", api);
app.get("/", (c) =>
  c.json({
    service: c.env.APP_NAME,
    mode: "mail-client",
    version: 2,
    description: "Private mail API.",
  }));
app.all("*", (c) => c.json({ error: "Not found" }, 404));
// /v1 has its own handler; this one covers /auth and everything else, so an
// unexpected failure is logged and answered as JSON without any detail.
app.onError((error, c) => {
  if (error instanceof ResourceBudgetExceededError) {
    return c.json({ error: "Monthly resource budget cap reached", code: "resource_budget_exceeded", retryable: false },
      429, { "Cache-Control": "no-store" });
  }
  console.error("Request failed", { path: c.req.path, error: String(error).slice(0, 500) });
  return c.json({ error: "Internal server error", code: "internal_error", retryable: true }, 500, { "Cache-Control": "no-store" });
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const guarded = withBudgetGuards(env);
    try {
      await checkWorkerRequestBudget(guarded);
    } catch (error) {
      if (error instanceof ResourceBudgetExceededError) {
        return new Response(
          JSON.stringify({ error: "Monthly resource budget cap reached", code: "resource_budget_exceeded", retryable: false }),
          { status: 429, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
        );
      }
      throw error;
    }
    return app.fetch(request, guarded, ctx);
  },
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await acceptInbound(message, withBudgetGuards(env));
  },
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const guarded = withBudgetGuards(env);
    const scheduledAt = new Date(controller.scheduledTime);
    await Promise.all([
      runMaintenance(guarded, scheduledAt.getUTCHours() === 3 && scheduledAt.getUTCMinutes() === 15),
      maybeWriteDailyBrief(guarded, scheduledAt)
        .then((result) => { if (result.written) console.log(JSON.stringify({ event: "autopilot-brief", ...result })); })
        .catch((error) => console.error(JSON.stringify({ event: "autopilot-brief-failed", error: String(error).slice(0, 500) }))),
      enqueuePendingPushNotifications(guarded),
      runExternalSync(guarded, { maxMessages: 40, deadlineMs: 90_000 })
        .then((report) => console.log(JSON.stringify({ event: "external-sync",
          done: report.done, synced: report.syncedMessages,
          errors: report.accounts.filter((account) => !account.ok).map((account) => account.error ?? account.identity) })))
        .catch((error) => console.error(JSON.stringify({ event: "external-sync-failed", error: String(error).slice(0, 500) })))
        // Triage what the sync left untriaged (backfill, outages).
        .then(() => runAutopilotSweep(guarded, { maxMessages: 25, deadlineMs: 60_000 }))
        .then((report) => console.log(JSON.stringify({ event: "autopilot-sweep", ...report })))
        .catch((error) => console.error(JSON.stringify({ event: "autopilot-sweep-failed", error: String(error).slice(0, 500) }))),
    ]);
  },
  async queue(batch: MessageBatch<MailQueueJob>, env: Env): Promise<void> {
    const guarded = withBudgetGuards(env);
    const dlqStatements: D1PreparedStatement[] = [];
    const dlqAckMessages: Message<MailQueueJob>[] = [];
    for (const message of batch.messages) {
      const job = message.body;
      try {
        if (isPushJob(job)) await deliverPushJob(guarded, job);
        else if (isDraftJob(job)) await draftReply(guarded, job.messageId);
        else await processInbound(job, guarded);
        message.ack();
      } catch (error) {
        if (error instanceof ResourceBudgetExceededError) {
          console.error(JSON.stringify({
            event: "queue-halted-budget-exceeded",
            resource: error.resource,
            queue: batch.queue,
          }));
          // Never retry when a monthly spend cap is tripped: retrying would
          // create a queue/D1 spin loop.
          message.ack();
          continue;
        }
        console.error(JSON.stringify({
          event: isPushJob(job) ? "push-delivery-failed" : isDraftJob(job) ? "draft-failed" : "inbound-processing-failed",
          id: isPushJob(job) || isDraftJob(job) ? job.messageId : job.id,
          queue: batch.queue, error: String(error).slice(0, 1_000) }));
        if (batch.queue.endsWith("-dlq")) {
          // A reply draft or push delivery that failed five times is dropped:
          // the brief still lists the mail, and live mailbox sync still shows it.
          if (isPushJob(job)) {
            dlqStatements.push(guarded.DB.prepare("DELETE FROM push_notification_outbox WHERE message_id = ?").bind(job.messageId));
          } else if (!isDraftJob(job)) {
            dlqStatements.push(
              guarded.DB.prepare("UPDATE messages SET status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
                .bind(job.id),
            );
          }
          dlqAckMessages.push(message);
        } else {
          message.retry();
        }
      }
    }
    if (dlqStatements.length > 0) {
      await guarded.DB.batch(dlqStatements);
    }
    for (const message of dlqAckMessages) {
      message.ack();
    }
  },
} satisfies ExportedHandler<Env, MailQueueJob>;
