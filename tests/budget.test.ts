import { env, exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { issueApiKey } from "../src/worker/auth";
import {
  assertMonthlyBudgetAvailable,
  BUDGET_RESOURCE_UNITS,
  BUDGET_RESOURCES,
  consumeMonthlyBudget,
  currentBudgetMonth,
  MONTHLY_RESOURCE_CAPS,
  resetBudgetIsolateStateForTests,
  ResourceBudgetExceededError,
  withBudgetGuards,
  type MonthlyBudgetReport,
} from "../src/worker/budget";
import worker from "../src/worker/index";
import { runMaintenance } from "../src/worker/maintenance";
import type { Env, MailQueueJob } from "../src/worker/types";

describe("hard monthly resource spend caps", () => {
  beforeEach(async () => {
    resetBudgetIsolateStateForTests();
    await env.DB.prepare("DELETE FROM resource_usage_monthly").run();
  });

  it("reserves the final AI allowance once across simultaneous calls and retains uncertain charges", async () => {
    const run = vi.fn().mockResolvedValue({});
    const guarded = withBudgetGuards({ ...env, AI: { run } } as unknown as Env);
    const month = currentBudgetMonth();
    const limit = MONTHLY_RESOURCE_CAPS.ai_micro_usd;
    await env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'ai_micro_usd', ?)")
      .bind(month, limit - 247).run();
    const calls = await Promise.allSettled(Array.from({ length: 8 }, () =>
      guarded.AI.run("@cf/cloudflare/clef" as Parameters<Ai["run"]>[0], {} as never)));
    expect(calls.filter(c => c.status === "fulfilled")).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare("SELECT used FROM resource_usage_monthly WHERE resource = 'ai_micro_usd'")
      .first("used")).toBe(limit);
  });

  it("settles known usage and retains the full estimate for an ambiguous failure", async () => {
    const run = vi.fn().mockResolvedValueOnce({ usage: { input_tokens: 100 } }).mockRejectedValueOnce(new Error("timeout"));
    const guarded = withBudgetGuards({ ...env, AI: { run } } as unknown as Env);
    const invoke = () => guarded.AI.run("@cf/cloudflare/clef" as Parameters<Ai["run"]>[0], {} as never);
    await invoke();
    await expect(invoke()).rejects.toThrow("timeout");
    expect(await env.DB.prepare("SELECT used FROM resource_usage_monthly WHERE resource = 'ai_micro_usd'")
      .first("used")).toBe(24 + 247);
  });

  it("blocks R2 put/list/get/head once Class A, Class B, or bytes caps are reached", async () => {
    const month = currentBudgetMonth();
    const putSpy = vi.fn().mockResolvedValue(null);
    const getSpy = vi.fn().mockResolvedValue(null);
    const listSpy = vi.fn().mockResolvedValue({ objects: [], truncated: false });
    const fakeEnv = withBudgetGuards({
      ...(env as unknown as Env),
      MAIL: { put: putSpy, get: getSpy, list: listSpy, head: getSpy } as unknown as R2Bucket,
    });

    // Put at cap - 1 succeeds once, second put trips Class A cap before touching R2.
    await env.DB.prepare(
      "INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'r2_class_a', ?)",
    ).bind(month, MONTHLY_RESOURCE_CAPS.r2_class_a - 1).run();
    await fakeEnv.MAIL.put("ok-key", "hi");
    expect(putSpy).toHaveBeenCalledTimes(1);

    await expect(fakeEnv.MAIL.put("blocked-key", "hi")).rejects.toBeInstanceOf(ResourceBudgetExceededError);
    await expect(fakeEnv.MAIL.list({ limit: 1 })).rejects.toBeInstanceOf(ResourceBudgetExceededError);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledTimes(0);

    // Class B cap blocks get/head before touching R2.
    await env.DB.prepare(
      "INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'r2_class_b', ?)",
    ).bind(month, MONTHLY_RESOURCE_CAPS.r2_class_b).run();
    await expect(fakeEnv.MAIL.get("any-key")).rejects.toBeInstanceOf(ResourceBudgetExceededError);
    expect(getSpy).toHaveBeenCalledTimes(0);
  });

  it("blocks Queue send, Email send, and Workers AI run once their monthly caps are reached", async () => {
    const month = currentBudgetMonth();
    const queueSpy = vi.fn().mockResolvedValue(undefined);
    const emailSpy = vi.fn().mockResolvedValue(undefined);
    const aiSpy = vi.fn().mockResolvedValue({});
    const fakeEnv = withBudgetGuards({
      ...(env as unknown as Env),
      MAIL_QUEUE: { send: queueSpy, sendBatch: queueSpy } as unknown as Queue<MailQueueJob>,
      EMAIL: { send: emailSpy } as unknown as SendEmail,
      AI: { run: aiSpy } as unknown as Ai,
    });

    await env.DB.batch([
      env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'queue_ops', ?)")
        .bind(month, MONTHLY_RESOURCE_CAPS.queue_ops),
      env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'email_sends', ?)")
        .bind(month, MONTHLY_RESOURCE_CAPS.email_sends),
      env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'ai_micro_usd', ?)")
        .bind(month, MONTHLY_RESOURCE_CAPS.ai_micro_usd),
    ]);

    await expect(fakeEnv.MAIL_QUEUE.send({ kind: "push", messageId: "m1" })).rejects.toBeInstanceOf(ResourceBudgetExceededError);
    await expect(fakeEnv.EMAIL.send({} as EmailMessage)).rejects.toBeInstanceOf(ResourceBudgetExceededError);
    await expect(fakeEnv.AI.run("@cf/cloudflare/clef" as Parameters<Ai["run"]>[0], {} as never))
      .rejects.toBeInstanceOf(ResourceBudgetExceededError);

    expect(queueSpy).toHaveBeenCalledTimes(0);
    expect(emailSpy).toHaveBeenCalledTimes(0);
    expect(aiSpy).toHaveBeenCalledTimes(0);
  });

  it("acks (never retries) queue jobs when a monthly spend cap is tripped", async () => {
    const month = currentBudgetMonth();
    const msgId = `budget-q-${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO messages (id, thread_id, identity_address, direction, folder, status, sender_address, recipients_json, subject, preview, raw_key, size, received_at)
       VALUES (?, ?, 'owner@example.com', 'inbound', 'inbox', 'pending', 'a@b.test', '["owner@example.com"]', 's', 'p', ?, 100, datetime('now'))`,
    ).bind(msgId, msgId, `raw/${msgId}`).run();
    await env.DB.prepare(
      "INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'r2_class_b', ?)",
    ).bind(month, MONTHLY_RESOURCE_CAPS.r2_class_b).run();

    const ack = vi.fn();
    const retry = vi.fn();
    const batch = {
      queue: "lmail-inbound",
      messages: [{
        id: "q1",
        timestamp: new Date(),
        attempts: 1,
        body: { id: msgId, rawKey: `raw/${msgId}`, envelopeFrom: "a@b.test", envelopeTo: "owner@example.com", receivedAt: new Date().toISOString(), size: 100 },
        ack,
        retry,
      }],
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    } as unknown as MessageBatch<MailQueueJob>;

    await worker.queue(batch, env as unknown as Env);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(0);
    await env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(msgId).run();
  });

  it("returns 429 resource_budget_exceeded when worker request budget is tripped", async () => {
    const month = currentBudgetMonth();
    await env.DB.prepare(
      "INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'worker_requests', ?)",
    ).bind(month, MONTHLY_RESOURCE_CAPS.worker_requests).run();

    await expect(consumeMonthlyBudget(env as unknown as Env, "worker_requests", 1))
      .rejects.toBeInstanceOf(ResourceBudgetExceededError);
    await expect(assertMonthlyBudgetAvailable(env as unknown as Env, "worker_requests"))
      .rejects.toBeInstanceOf(ResourceBudgetExceededError);

    const res = await worker.fetch(new Request("https://mail.example.com/health"), env as unknown as Env, {} as ExecutionContext);
    expect(res.status).toBe(429);
    const body = await res.json<{ code: string }>();
    expect(body.code).toBe("resource_budget_exceeded");
  });

  it("fails pending inbound messages older than 2 hours instead of re-enqueueing forever", async () => {
    const oldId = `old-pending-${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO messages (id, thread_id, identity_address, direction, folder, status, sender_address, recipients_json, subject, preview, raw_key, size, received_at, created_at, updated_at)
       VALUES (?, ?, 'owner@example.com', 'inbound', 'inbox', 'pending', 'a@b.test', '["owner@example.com"]', 's', 'p', 'raw/old', 10, datetime('now', '-3 hours'), datetime('now', '-3 hours'), datetime('now', '-3 hours'))`,
    ).bind(oldId, oldId).run();

    const result = await runMaintenance(withBudgetGuards(env as unknown as Env), false);
    expect(result.recoveredInbound).toBe(0);
    const row = await env.DB.prepare("SELECT status FROM messages WHERE id = ?").bind(oldId).first<{ status: string }>();
    expect(row?.status).toBe("failed");
    await env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(oldId).run();
  });
});

describe("GET /v1/budget", () => {
  beforeEach(async () => {
    resetBudgetIsolateStateForTests();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM resource_usage_monthly"),
      env.DB.prepare("DELETE FROM audit_logs"),
      env.DB.prepare("DELETE FROM api_keys"),
    ]);
  });

  function callBudget(path: string, token?: string): Promise<Response> {
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    return workerExports.default.fetch(new Request(`https://mail.example.com${path}`, { headers }));
  }

  it("enforces authentication, account:read scope, unrestricted key access, and month validation", async () => {
    expect((await callBudget("/v1/budget")).status).toBe(401);

    const noScope = await issueApiKey(env as unknown as Env, "mail-only", ["mail:read"], null, null, "test");
    expect((await callBudget("/v1/budget", noScope.token)).status).toBe(403);

    const restricted = await issueApiKey(env as unknown as Env, "restricted", ["account:read"], ["owner@example.com"], null, "test");
    expect((await callBudget("/v1/budget", restricted.token)).status).toBe(403);

    const unrestricted = await issueApiKey(env as unknown as Env, "admin-read", ["account:read"], null, null, "test");
    for (const invalid of ["2026-00", "2026-13", "2026-1", "26-12", "2026-12-01", "not-a-month"]) {
      const res = await callBudget(`/v1/budget?month=${encodeURIComponent(invalid)}`, unrestricted.token);
      expect(res.status, `month=${invalid}`).toBe(400);
      expect(await res.json()).toMatchObject({ code: "invalid_request", retryable: false });
    }
  });

  it("returns all tracked resources for current UTC month and explicit ?month=YYYY-MM", async () => {
    const currentMonth = currentBudgetMonth();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'email_sends', 250)").bind(currentMonth),
      env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'ai_micro_usd', 1250000)").bind(currentMonth),
      env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES (?, 'unknown_legacy_counter', 999)").bind(currentMonth),
      env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES ('2025-06', 'r2_class_a', 50000)").bind(),
      env.DB.prepare("INSERT INTO resource_usage_monthly (month, resource, used) VALUES ('2025-06', 'd1_writes', 500000)").bind(),
    ]);

    const unrestricted = await issueApiKey(env as unknown as Env, "budget-reader", ["account:read"], null, null, "test");

    const currentRes = await callBudget("/v1/budget", unrestricted.token);
    expect(currentRes.status).toBe(200);
    expect(currentRes.headers.get("cache-control")).toBe("no-store");
    const currentBody = await currentRes.json<MonthlyBudgetReport>();
    expect(currentBody.month).toBe(currentMonth);
    expect(Object.keys(currentBody.resources).sort()).toEqual([...BUDGET_RESOURCES].sort());
    expect(currentBody.resources.email_sends).toEqual({
      used: 250,
      limit: MONTHLY_RESOURCE_CAPS.email_sends,
      remaining: MONTHLY_RESOURCE_CAPS.email_sends - 250,
      percent_used: 5,
      unit: BUDGET_RESOURCE_UNITS.email_sends,
    });
    expect(currentBody.resources.ai_micro_usd).toEqual({
      used: 1_250_000,
      limit: MONTHLY_RESOURCE_CAPS.ai_micro_usd,
      remaining: MONTHLY_RESOURCE_CAPS.ai_micro_usd - 1_250_000,
      percent_used: 25,
      unit: "micro_usd",
    });
    expect(currentBody.resources.r2_class_a).toEqual({
      used: 0,
      limit: MONTHLY_RESOURCE_CAPS.r2_class_a,
      remaining: MONTHLY_RESOURCE_CAPS.r2_class_a,
      percent_used: 0,
      unit: "ops",
    });

    const pastRes = await callBudget("/v1/budget?month=2025-06", unrestricted.token);
    expect(pastRes.status).toBe(200);
    const pastBody = await pastRes.json<MonthlyBudgetReport>();
    expect(pastBody.month).toBe("2025-06");
    expect(pastBody.resources.r2_class_a).toEqual({
      used: 50_000,
      limit: MONTHLY_RESOURCE_CAPS.r2_class_a,
      remaining: MONTHLY_RESOURCE_CAPS.r2_class_a - 50_000,
      percent_used: 10,
      unit: "ops",
    });
    expect(pastBody.resources.d1_writes).toEqual({
      used: 500_000,
      limit: MONTHLY_RESOURCE_CAPS.d1_writes,
      remaining: 0,
      percent_used: 100,
      unit: "writes",
    });
    expect(pastBody.resources.email_sends.used).toBe(0);
  });
});
