// Hard software-enforced monthly spend & rate caps across every Cloudflare
// resource (R2, Queues, Workers AI, Email Service, Worker requests, D1 writes).
// Every ceiling is calibrated to stay strictly <= $10/month (most well inside
// Cloudflare's included free tier) even under a retry loop or abuse spike.

import { priceRun } from "./usage";
import type { Env, MailQueueJob } from "./types";

export const MONTHLY_AI_HARD_CAP_USD = 5.0;

export const MONTHLY_RESOURCE_CAPS = {
  // R2 Class A (put/list/multipart): 1M/mo free, $4.50/M over -> 500k = $0/mo (6.4x below $10/mo).
  r2_class_a: 500_000,
  // R2 Class B (get/head): 10M/mo free, $0.36/M over -> 2M = $0/mo (>15x below $10/mo).
  r2_class_b: 2_000_000,
  // R2 bytes written: 10 GB/mo free, $0.015/GB-mo over -> 10 GiB/mo = $0/mo.
  r2_bytes_written: 10 * 1024 * 1024 * 1024,
  // Queues: 1M ops/mo included, $0.40/M over (3 ops/msg) -> 250k msgs = ~750k ops ($0/mo).
  queue_ops: 250_000,
  // Outbound Email Service sends: 5,000/mo hard ceiling.
  email_sends: 5_000,
  // Workers AI requests & hard monthly spend ($5.00/mo = 5,000,000 micro-USD, <= $10/mo).
  ai_requests: 50_000,
  ai_micro_usd: Math.round(MONTHLY_AI_HARD_CAP_USD * 1_000_000),
  // Worker HTTP requests: 10M/mo included -> 2M/mo hard ceiling ($0/mo).
  worker_requests: 2_000_000,
  // Tracked D1 heavy write operations: 50M rows written included -> 500k ops/mo ($0/mo).
  d1_writes: 500_000,
} as const;

export type BudgetResource = keyof typeof MONTHLY_RESOURCE_CAPS;
export type BudgetResourceUnit = "ops" | "bytes" | "emails" | "requests" | "micro_usd" | "writes";

export const BUDGET_RESOURCE_UNITS: Record<BudgetResource, BudgetResourceUnit> = {
  r2_class_a: "ops",
  r2_class_b: "ops",
  r2_bytes_written: "bytes",
  queue_ops: "ops",
  email_sends: "emails",
  ai_requests: "requests",
  ai_micro_usd: "micro_usd",
  worker_requests: "requests",
  d1_writes: "writes",
};

export const BUDGET_RESOURCES = Object.keys(MONTHLY_RESOURCE_CAPS) as BudgetResource[];
export const BUDGET_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface BudgetResourceUsage {
  used: number;
  limit: number;
  remaining: number;
  percent_used: number;
  unit: BudgetResourceUnit;
}

export interface MonthlyBudgetReport {
  month: string;
  checkedAt: string;
  resources: Record<BudgetResource, BudgetResourceUsage>;
}

export function isValidBudgetMonth(month: string): boolean {
  return BUDGET_MONTH_PATTERN.test(month);
}

export class ResourceBudgetExceededError extends Error {
  readonly resource: BudgetResource;
  readonly month: string;
  readonly cap: number;

  constructor(resource: BudgetResource, month: string, cap: number) {
    super(`Monthly resource budget cap reached for ${resource} (${month}, cap=${cap})`);
    this.name = "ResourceBudgetExceededError";
    this.resource = resource;
    this.month = month;
    this.cap = cap;
  }
}

const GUARDED_ENV = Symbol("lmail.budgetGuarded");
const CIRCUIT_BREAKER_TTL_MS = 60_000;
const REQUEST_FLUSH_BATCH = 25;

// Per-isolate circuit breaker so a tripped cap fails closed immediately without
// hammering D1 on every subsequent retry or flood request.
const trippedUntil = new Map<string, number>();
let pendingWorkerRequests = 0;
let pendingWorkerRequestMonth = "";

export function currentBudgetMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function resetBudgetIsolateStateForTests(): void {
  trippedUntil.clear();
  pendingWorkerRequests = 0;
  pendingWorkerRequestMonth = "";
}

function breakerKey(month: string, resource: BudgetResource): string {
  return `${month}:${resource}`;
}

function isTripped(month: string, resource: BudgetResource, nowMs = Date.now()): boolean {
  const until = trippedUntil.get(breakerKey(month, resource));
  if (until === undefined) return false;
  if (nowMs < until) return true;
  trippedUntil.delete(breakerKey(month, resource));
  return false;
}

function trip(month: string, resource: BudgetResource, nowMs = Date.now()): void {
  trippedUntil.set(breakerKey(month, resource), nowMs + CIRCUIT_BREAKER_TTL_MS);
  console.error(JSON.stringify({
    event: "resource-budget-exceeded",
    resource,
    month,
    cap: MONTHLY_RESOURCE_CAPS[resource],
  }));
}

export async function consumeMonthlyBudget(
  env: Pick<Env, "DB">,
  resource: BudgetResource,
  delta: number,
  now = new Date(),
): Promise<void> {
  const amount = Math.floor(delta);
  if (!Number.isFinite(amount) || amount <= 0) return;
  const month = currentBudgetMonth(now);
  const cap = MONTHLY_RESOURCE_CAPS[resource];
  if (amount > cap || isTripped(month, resource, now.getTime())) {
    trip(month, resource, now.getTime());
    throw new ResourceBudgetExceededError(resource, month, cap);
  }
  if (!env.DB) return;

  const result = await env.DB.prepare(
    `INSERT INTO resource_usage_monthly (month, resource, used, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(month, resource) DO UPDATE SET
       used = used + excluded.used,
       updated_at = CURRENT_TIMESTAMP
     WHERE used + excluded.used <= ?`,
  ).bind(month, resource, amount, cap).run();

  if ((result.meta?.changes ?? 0) === 0) {
    trip(month, resource, now.getTime());
    throw new ResourceBudgetExceededError(resource, month, cap);
  }
}

export async function assertMonthlyBudgetAvailable(
  env: Pick<Env, "DB">,
  resource: BudgetResource,
  now = new Date(),
): Promise<void> {
  const month = currentBudgetMonth(now);
  const cap = MONTHLY_RESOURCE_CAPS[resource];
  if (isTripped(month, resource, now.getTime())) {
    throw new ResourceBudgetExceededError(resource, month, cap);
  }
  if (!env.DB) return;
  const row = await env.DB.prepare(
    "SELECT used FROM resource_usage_monthly WHERE month = ? AND resource = ?",
  ).bind(month, resource).first<{ used: number }>();
  if ((row?.used ?? 0) >= cap) {
    trip(month, resource, now.getTime());
    throw new ResourceBudgetExceededError(resource, month, cap);
  }
}

export async function checkWorkerRequestBudget(env: Pick<Env, "DB">, now = new Date()): Promise<void> {
  const month = currentBudgetMonth(now);
  if (isTripped(month, "worker_requests", now.getTime())) {
    throw new ResourceBudgetExceededError("worker_requests", month, MONTHLY_RESOURCE_CAPS.worker_requests);
  }
  if (pendingWorkerRequestMonth !== month) {
    pendingWorkerRequestMonth = month;
    pendingWorkerRequests = 0;
  }
  pendingWorkerRequests += 1;
  if (pendingWorkerRequests >= REQUEST_FLUSH_BATCH) {
    const batch = pendingWorkerRequests;
    pendingWorkerRequests = 0;
    await consumeMonthlyBudget(env, "worker_requests", batch, now);
  }
}

function estimateR2BodyBytes(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof Blob !== "undefined" && value instanceof Blob) return value.size;
  return 0;
}

function wrapR2Bucket(bucket: R2Bucket, env: Pick<Env, "DB">): R2Bucket {
  return new Proxy(bucket, {
    get(target, prop, receiver) {
      if (prop === "put") {
        return async (key: string, value: Parameters<R2Bucket["put"]>[1], options?: R2PutOptions) => {
          await consumeMonthlyBudget(env, "r2_class_a", 1);
          const bytes = estimateR2BodyBytes(value);
          if (bytes > 0) await consumeMonthlyBudget(env, "r2_bytes_written", bytes);
          return target.put(key, value, options);
        };
      }
      if (prop === "list") {
        return async (options?: R2ListOptions) => {
          await consumeMonthlyBudget(env, "r2_class_a", 1);
          return target.list(options);
        };
      }
      if (prop === "createMultipartUpload") {
        return async (key: string, options?: R2MultipartOptions) => {
          await consumeMonthlyBudget(env, "r2_class_a", 1);
          return target.createMultipartUpload(key, options);
        };
      }
      if (prop === "get") {
        return async (key: string, options?: R2GetOptions) => {
          await consumeMonthlyBudget(env, "r2_class_b", 1);
          return target.get(key, options);
        };
      }
      if (prop === "head") {
        return async (key: string) => {
          await consumeMonthlyBudget(env, "r2_class_b", 1);
          return target.head(key);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function wrapQueue(queue: Queue<MailQueueJob>, env: Pick<Env, "DB">): Queue<MailQueueJob> {
  return new Proxy(queue, {
    get(target, prop, receiver) {
      if (prop === "send") {
        return async (body: MailQueueJob, options?: QueueSendOptions) => {
          await consumeMonthlyBudget(env, "queue_ops", 1);
          return target.send(body, options);
        };
      }
      if (prop === "sendBatch") {
        return async (messages: Iterable<MessageSendRequest<MailQueueJob>>, options?: QueueSendBatchOptions) => {
          const batch = Array.from(messages);
          if (batch.length > 0) await consumeMonthlyBudget(env, "queue_ops", batch.length);
          return target.sendBatch(batch, options);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function wrapEmail(email: SendEmail, env: Pick<Env, "DB">): SendEmail {
  return new Proxy(email, {
    get(target, prop, receiver) {
      if (prop === "send") {
        return async (message: EmailMessage) => {
          await consumeMonthlyBudget(env, "email_sends", 1);
          return target.send(message);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function microUsd(model: string, inputTokens: number, outputTokens: number): number {
  const { costUsd } = priceRun(model, { inputTokens, cachedInputTokens: 0, outputTokens });
  return Math.max(1, Math.ceil(costUsd * 1_000_000));
}

async function guardedInference(env: Pick<Env, "DB">, model: string, input: unknown, run: () => Promise<unknown>) {
  const now = new Date();
  const cap = MONTHLY_RESOURCE_CAPS.ai_micro_usd;
  const decision = model === "@cf/cloudflare/clef" || model === "@cf/cloudflare/clef-flash";
  const output = decision ? 0 : (input as { max_tokens?: number })?.max_tokens;
  if (!env.DB || output === undefined || !Number.isSafeInteger(output) || output < (decision ? 0 : 1) || output > 700) {
    throw new ResourceBudgetExceededError("ai_micro_usd", currentBudgetMonth(now), cap);
  }

  // Reserve for serialized UTF-8 bytes plus template overhead. A failed
  // request or missing usage keeps its reservation, including across retries.
  const bytes = new TextEncoder().encode(JSON.stringify(input)).length;
  const reserved = microUsd(model, bytes + 1024, output);
  await consumeMonthlyBudget(env, "ai_requests", 1, now);
  await consumeMonthlyBudget(env, "ai_micro_usd", reserved, now);
  const result = await run();
  const usage = (result as { usage?: Record<string, number> } | null)?.usage;
  const prompt = usage?.input_tokens ?? usage?.prompt_tokens;
  const generated = decision ? 0 : usage?.output_tokens ?? usage?.completion_tokens;
  if (prompt && Number.isSafeInteger(prompt) && prompt > 0 &&
      generated !== undefined && Number.isSafeInteger(generated) && generated >= 0) {
    const actual = microUsd(model, prompt, generated);
    if (actual !== reserved) {
      // Use the original month even if the request crossed midnight.
      await env.DB.prepare(
        "UPDATE resource_usage_monthly SET used = MIN(?, used + ?), updated_at = CURRENT_TIMESTAMP " +
        "WHERE month = ? AND resource = 'ai_micro_usd' AND used >= ?",
      ).bind(cap, actual - reserved, currentBudgetMonth(now), reserved).run();
    }
  }
  return result;
}

function wrapAi(ai: Ai, env: Pick<Env, "DB">): Ai {
  return new Proxy(ai, {
    get(target, prop, receiver) {
      if (prop === "run") {
        return async (...args: Parameters<Ai["run"]>) => {
          return guardedInference(env, String(args[0]), args[1], () => target.run(...args));
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function getMonthlyBudgetReport(
  env: Pick<Env, "DB">,
  month?: string,
  now = new Date(),
): Promise<MonthlyBudgetReport> {
  const targetMonth = month ?? currentBudgetMonth(now);
  const usedByResource = new Map<string, number>();
  if (env.DB) {
    const rows = await env.DB.prepare(
      "SELECT resource, used FROM resource_usage_monthly WHERE month = ?",
    ).bind(targetMonth).all<{ resource: string; used: number }>();
    for (const row of rows.results) {
      usedByResource.set(row.resource, Math.max(0, Math.floor(Number(row.used) || 0)));
    }
  }
  const resources = {} as Record<BudgetResource, BudgetResourceUsage>;
  for (const resource of BUDGET_RESOURCES) {
    const limit = MONTHLY_RESOURCE_CAPS[resource];
    const used = usedByResource.get(resource) ?? 0;
    const remaining = Math.max(0, limit - used);
    const percent_used = limit > 0 ? Math.round((used / limit) * 10_000) / 100 : 0;
    resources[resource] = {
      used,
      limit,
      remaining,
      percent_used,
      unit: BUDGET_RESOURCE_UNITS[resource],
    };
  }
  return {
    month: targetMonth,
    checkedAt: now.toISOString(),
    resources,
  };
}

export function withBudgetGuards(env: Env): Env {
  if ((env as unknown as Record<symbol, unknown>)[GUARDED_ENV]) return env;
  const wrapped = Object.create(Object.getPrototypeOf(env) ?? Object.prototype) as Env;
  Object.assign(wrapped, env);
  if (env.MAIL) wrapped.MAIL = wrapR2Bucket(env.MAIL, env);
  if (env.MAIL_QUEUE) wrapped.MAIL_QUEUE = wrapQueue(env.MAIL_QUEUE, env);
  if (env.EMAIL) wrapped.EMAIL = wrapEmail(env.EMAIL, env);
  if (env.AI) wrapped.AI = wrapAi(env.AI, env);
  Object.defineProperty(wrapped, GUARDED_ENV, { value: true, enumerable: false });
  return wrapped;
}
