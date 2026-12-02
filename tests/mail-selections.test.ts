import { env, exports as workerExports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { issueApiKey, issueDeviceApiKey } from "../src/worker/auth";
import {
  currentBudgetMonth,
  MONTHLY_RESOURCE_CAPS,
  resetBudgetIsolateStateForTests,
} from "../src/worker/budget";
import { runMaintenance } from "../src/worker/maintenance";
import type { Env } from "../src/worker/types";

const workerEnv = env as unknown as Env;

function readyMessage(
  id: string,
  identity: string,
  folder: "inbox" | "archive" | "sent" | "trash",
  options: {
    threadId?: string;
    senderAddress?: string;
    subject?: string;
    preview?: string;
    receivedAt?: string;
  } = {},
) {
  return env.DB.prepare(`INSERT INTO messages
    (id, thread_id, identity_address, direction, folder, status, sender_name, sender_address,
     recipients_json, subject, preview, raw_key, size, received_at, unread, starred, has_attachments,
     attachment_count, stored_attachment_count)
    VALUES (?, ?, ?, 'inbound', ?, 'ready', 'Sender', ?, ?, ?, ?, ?, 128, ?, 1, 0, 0, 0, 0)`)
    .bind(
      id,
      options.threadId ?? id,
      identity,
      folder,
      options.senderAddress ?? "alerts@example.com",
      JSON.stringify([{ address: identity }]),
      options.subject ?? "Weekly Digest",
      options.preview ?? "identical preview content",
      `raw/${id}`,
      options.receivedAt ?? "2026-12-01T10:00:00.000Z",
    );
}

describe("reviewed mail batch selections", () => {
  beforeEach(async () => {
    resetBudgetIsolateStateForTests();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM mail_selection_items"),
      env.DB.prepare("DELETE FROM mail_selections"),
      env.DB.prepare("DELETE FROM messages WHERE id LIKE 'batch-%' OR id LIKE '-batch-%'"),
      env.DB.prepare("DELETE FROM resource_usage_monthly"),
    ]);
  });

  it("enforces auth, scopes, identity allowlists, and key isolation", async () => {
    const unauth = await workerExports.default.fetch(new Request("https://mail.test/v1/mail-selections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identity: "ops@example.com" }),
    }));
    expect(unauth.status).toBe(401);

    const readOnlyKey = await issueDeviceApiKey(
      workerEnv,
      "batch-readonly",
      ["mail:read"],
      ["ops@example.com"],
      "2027-12-01T00:00:00.000Z",
      "test-admin",
    );
    const otherKey = await issueDeviceApiKey(
      workerEnv,
      "batch-other",
      ["mail:read", "mail:write"],
      ["ops@example.com"],
      "2027-12-01T00:00:00.000Z",
      "test-admin",
    );
    await readyMessage("batch-auth-1", "ops@example.com", "inbox").run();

    // Restricted key cannot create a selection for an identity outside its allowlist.
    const forbiddenIdentity = await workerExports.default.fetch(new Request("https://mail.test/v1/mail-selections", {
      method: "POST",
      headers: { Authorization: `Bearer ${readOnlyKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ identity: "billing@example.com", mode: "all" }),
    }));
    expect(forbiddenIdentity.status).toBe(403);

    // Limit > 100 is rejected.
    const overLimit = await workerExports.default.fetch(new Request("https://mail.test/v1/mail-selections", {
      method: "POST",
      headers: { Authorization: `Bearer ${readOnlyKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ identity: "ops@example.com", limit: 101 }),
    }));
    expect(overLimit.status).toBe(400);

    // Read-only key can preview and show, but cannot trash (requires mail:write).
    const previewRes = await workerExports.default.fetch(new Request("https://mail.test/v1/mail-selections", {
      method: "POST",
      headers: { Authorization: `Bearer ${readOnlyKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ identity: "ops@example.com", mode: "all", name: "auth-check" }),
    }));
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json<{ selection: { id: string } }>();

    const trashForbidden = await workerExports.default.fetch(
      new Request(`https://mail.test/v1/mail-selections/${preview.selection.id}/trash`, {
        method: "POST",
        headers: { Authorization: `Bearer ${readOnlyKey.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: preview.selection.id }),
      }),
    );
    expect(trashForbidden.status).toBe(403);

    // Another key with access to the same identity cannot view or execute this key's selection.
    const crossKeyShow = await workerExports.default.fetch(
      new Request(`https://mail.test/v1/mail-selections/${preview.selection.id}`, {
        headers: { Authorization: `Bearer ${otherKey.token}` },
      }),
    );
    expect(crossKeyShow.status).toBe(404);

    const crossKeyTrash = await workerExports.default.fetch(
      new Request(`https://mail.test/v1/mail-selections/${preview.selection.id}/trash`, {
        method: "POST",
        headers: { Authorization: `Bearer ${otherKey.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: preview.selection.id }),
      }),
    );
    expect(crossKeyTrash.status).toBe(404);
  });

  it("snapshots duplicates, retains newest, requires UUID confirm, and scopes strictly to one identity", async () => {
    const adminKey = await issueApiKey(
      workerEnv,
      "batch-unrestricted",
      ["mail:read", "mail:write"],
      null,
      "2027-12-01T00:00:00.000Z",
      "test-admin",
    );
    await env.DB.batch([
      readyMessage("batch-dup-a", "ops@example.com", "inbox", { subject: "Alert Digest", preview: "same body" }),
      readyMessage("batch-dup-b", "ops@example.com", "inbox", { subject: "Alert Digest", preview: "same body" }),
      readyMessage("batch-dup-other", "billing@example.com", "inbox", { subject: "Alert Digest", preview: "same body" }),
    ]);

    const headers = { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" };
    const previewRes = await workerExports.default.fetch(new Request("https://mail.test/v1/mail-selections", {
      method: "POST",
      headers,
      body: JSON.stringify({
        identity: "ops@example.com",
        folder: "inbox",
        query: "Alert Digest",
        mode: "duplicates",
        name: "digest-cleanup",
      }),
    }));
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json<{
      selection: { id: string; name: string; selectedCount: number; retainedCount: number; expiresInHours: number };
      selected: Array<{ id: string; identityAddress: string; contentFingerprint: string }>;
      retained: Array<{ id: string }>;
      dryRun: boolean;
      confirmation: { required: boolean; value: string };
    }>();
    expect(preview.dryRun).toBe(true);
    expect(preview.selection).toMatchObject({
      name: "digest-cleanup",
      selectedCount: 1,
      retainedCount: 1,
      expiresInHours: 24,
    });
    expect(preview.confirmation).toEqual({ required: true, value: preview.selection.id });
    expect(preview.selected).toEqual([
      expect.objectContaining({
        id: "batch-dup-a",
        identityAddress: "ops@example.com",
        contentFingerprint: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      }),
    ]);
    expect(preview.retained).toEqual([expect.objectContaining({ id: "batch-dup-b" })]);

    // Show by stable name returns the immutable snapshot items.
    const showRes = await workerExports.default.fetch(
      new Request("https://mail.test/v1/mail-selections/digest-cleanup", { headers }),
    );
    expect(showRes.status).toBe(200);
    expect(await showRes.json()).toMatchObject({
      selection: { id: preview.selection.id, name: "digest-cleanup", identity: "ops@example.com" },
      items: [
        { id: "batch-dup-a", identity: "ops@example.com", originalFolder: "inbox", retained: false },
        { id: "batch-dup-b", identity: "ops@example.com", originalFolder: "inbox", retained: true },
      ],
    });

    // Non-UUID or mismatched confirm is rejected with 428.
    const badConfirm = await workerExports.default.fetch(
      new Request("https://mail.test/v1/mail-selections/digest-cleanup/trash", {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: "digest-cleanup" }),
      }),
    );
    expect(badConfirm.status).toBe(428);

    const wrongUuid = await workerExports.default.fetch(
      new Request("https://mail.test/v1/mail-selections/digest-cleanup/trash", {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: "00000000-0000-4000-8000-000000000000" }),
      }),
    );
    expect(wrongUuid.status).toBe(428);

    // Matching UUID executes trash and returns structured receipt.
    const trashRes = await workerExports.default.fetch(
      new Request("https://mail.test/v1/mail-selections/digest-cleanup/trash", {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: preview.selection.id }),
      }),
    );
    expect(trashRes.status).toBe(200);
    expect(await trashRes.json()).toMatchObject({
      receipt: {
        selectionId: preview.selection.id,
        identity: "ops@example.com",
        action: "trash",
        moved: 1,
        skipped: 0,
        retained: 1,
        exceptions: [],
      },
    });

    const states = await env.DB.prepare(
      "SELECT id, identity_address, folder FROM messages WHERE id LIKE 'batch-dup-%' ORDER BY id",
    ).all<{ id: string; identity_address: string; folder: string }>();
    expect(states.results).toEqual([
      { id: "batch-dup-a", identity_address: "ops@example.com", folder: "trash" },
      { id: "batch-dup-b", identity_address: "ops@example.com", folder: "inbox" },
      { id: "batch-dup-other", identity_address: "billing@example.com", folder: "inbox" },
    ]);
  });

  it("supports thread-earlier mode, skips drifted items, cleans up expired snapshots, and respects D1 spend caps", async () => {
    const key = await issueDeviceApiKey(
      workerEnv,
      "batch-lifecycle",
      ["mail:read", "mail:write"],
      ["ops@example.com"],
      "2027-12-01T00:00:00.000Z",
      "test-admin",
    );
    const headers = { Authorization: `Bearer ${key.token}`, "Content-Type": "application/json" };

    await env.DB.batch([
      readyMessage("batch-thread-old", "ops@example.com", "inbox", {
        threadId: "thread-shared",
        subject: "Status Thread",
        receivedAt: "2026-12-01T10:00:00.000Z",
      }),
      readyMessage("batch-thread-new", "ops@example.com", "inbox", {
        threadId: "thread-shared",
        subject: "Status Thread",
        receivedAt: "2026-12-01T11:00:00.000Z",
      }),
      readyMessage("-batch-drift", "ops@example.com", "inbox", {
        subject: "Drift Check",
      }),
    ]);

    const threadRes = await workerExports.default.fetch(new Request("https://mail.test/v1/mail-selections", {
      method: "POST",
      headers,
      body: JSON.stringify({
        identity: "ops@example.com",
        query: "Status Thread",
        mode: "thread-earlier",
      }),
    }));
    expect(threadRes.status).toBe(200);
    expect(await threadRes.json()).toMatchObject({
      selection: { selectedCount: 1, retainedCount: 1 },
      selected: [{ id: "batch-thread-old" }],
      retained: [{ id: "batch-thread-new" }],
    });

    // Drift: move message after preview so execution skips it with an exception.
    const driftPreviewRes = await workerExports.default.fetch(new Request("https://mail.test/v1/mail-selections", {
      method: "POST",
      headers,
      body: JSON.stringify({
        identity: "ops@example.com",
        query: "Drift Check",
        mode: "all",
        name: "drift-test",
      }),
    }));
    const driftPreview = await driftPreviewRes.json<{ selection: { id: string } }>();
    await env.DB.prepare("UPDATE messages SET folder = 'archive' WHERE id = '-batch-drift'").run();

    const driftExec = await workerExports.default.fetch(
      new Request("https://mail.test/v1/mail-selections/drift-test/trash", {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: driftPreview.selection.id }),
      }),
    );
    expect(driftExec.status).toBe(200);
    expect(await driftExec.json()).toMatchObject({
      receipt: {
        moved: 0,
        skipped: 1,
        retained: 0,
        exceptions: [{ id: "-batch-drift", reason: expect.stringContaining("state changed") }],
      },
    });

    // Expiry: expired selection returns 404 and maintenance cleanup purges it.
    await env.DB.prepare(
      "UPDATE mail_selections SET expires_at = datetime('now', '-1 hour') WHERE id = ?",
    ).bind(driftPreview.selection.id).run();
    const expiredShow = await workerExports.default.fetch(
      new Request(`https://mail.test/v1/mail-selections/${driftPreview.selection.id}`, { headers }),
    );
    expect(expiredShow.status).toBe(404);

    await runMaintenance(workerEnv, true);
    const remaining = await env.DB.prepare("SELECT COUNT(*) AS count FROM mail_selections WHERE id = ?")
      .bind(driftPreview.selection.id)
      .first<{ count: number }>();
    expect(remaining?.count).toBe(0);

    // Budget hygiene: tripped d1_writes cap fails closed with 429.
    const month = currentBudgetMonth();
    await env.DB.prepare(
      "INSERT OR REPLACE INTO resource_usage_monthly (month, resource, used) VALUES (?, 'd1_writes', ?)",
    ).bind(month, MONTHLY_RESOURCE_CAPS.d1_writes).run();
    const budgetBlocked = await workerExports.default.fetch(new Request("https://mail.test/v1/mail-selections", {
      method: "POST",
      headers,
      body: JSON.stringify({ identity: "ops@example.com", mode: "all" }),
    }));
    expect(budgetBlocked.status).toBe(429);
    expect(await budgetBlocked.json()).toMatchObject({
      details: { code: "resource_budget_exceeded", retryable: false },
    });
  });
});
