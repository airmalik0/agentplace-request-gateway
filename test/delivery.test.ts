import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../gateway/src/index";
import { attempts, crmApi, crmLeads, gateway, ops, row, setFault, submit, validBody } from "./helpers";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const outcomes = async (id: string) => (await attempts(id)).map((a) => `${a.kind}:${a.outcome}`);

async function runCron() {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ cron: "* * * * *" }), env, ctx);
  await waitOnExecutionContext(ctx);
}

/** A request stored while the CRM is down: pending in the outbox, not yet in the CRM. */
async function queuedRequest(body = validBody()) {
  await setFault("down");
  const res = await submit(body);
  expect(res.status).toBe(202);
  // The CRM recovers and the breaker cool-down has passed.
  await setFault("ok");
  await env.DB.prepare("UPDATE breaker SET consecutive_failures = 0, open_until = 0 WHERE id = 1").run();
  return res.body.request_id as string;
}

describe("delivery to the CRM", () => {
  it("CRM ok: 201 created, delivered, lead mapped to the CRM's own shape", async () => {
    const body = validBody({ service_id: "deep_cleaning", preferred_time: "09:00" });
    const res = await submit(body);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      ok: true,
      status: "created",
      delivery: "delivered",
      service: { id: "deep_cleaning", name: "Deep home cleaning" },
      slot: {
        date: body.preferred_date,
        time: "09:00",
        timezone: "Asia/Dubai",
        iso: `${body.preferred_date}T09:00:00+04:00`,
      },
    });
    expect(res.body.message_for_customer).toMatch(/registered under PL-\w{6} for .+ at 09:00 \(Dubai time\)/);

    const stored = await row(res.body.request_id);
    expect(stored).toMatchObject({ delivery_status: "delivered", needs_lookup: 0, attempts: 1 });
    const lead = await env.CRM_DB.prepare("SELECT * FROM leads WHERE external_ref = ?")
      .bind(res.body.request_id)
      .first();
    expect(lead).toMatchObject({
      id: stored.crm_lead_id,
      service_code: "CLN-DEEP",
      contact_name: body.customer_name,
      contact_phone: body.phone,
      contact_email: body.email,
      requested_start: `${body.preferred_date}T09:00:00+04:00`,
      area: body.area,
      source: "agentplace",
    });
    expect(lead?.notes).toContain(`Agentplace conversation: ${body.conversation_id}`);
  });

  it("CRM down: 202 queued; when the CRM is back, a drain delivers it exactly once", async () => {
    await setFault("down");
    const res = await submit(validBody());
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ ok: true, status: "queued", delivery: "queued" });
    expect(res.body.message_for_customer).toBe(
      `Your request is saved under ${res.body.request_id}, but it is not confirmed in our system yet. It will sync automatically and our team will call you to confirm the visit.`,
    );
    const id = res.body.request_id;
    const queued = await row(id);
    expect(queued).toMatchObject({
      delivery_status: "pending",
      needs_lookup: 1,
      retry_round: 1,
      lease_owner: null,
    });
    expect(queued.next_attempt_at - Date.now()).toBeGreaterThan(50_000); // ~1 minute backoff
    expect(await outcomes(id)).toEqual(["create:ambiguous", "lookup:ambiguous"]);
    expect(await crmLeads(id)).toHaveLength(0);

    await setFault("ok");
    const drain = await ops("/outbox/drain", { method: "POST" });
    expect(drain.body).toMatchObject({ picked: 1, delivered: 1 });
    expect(await crmLeads(id)).toHaveLength(1);
    // The lost 503 was ambiguous, so the drain looked the lead up first, then created it.
    expect(await outcomes(id)).toEqual([
      "create:ambiguous",
      "lookup:ambiguous",
      "lookup:not_found",
      "create:created",
    ]);

    const again = await ops("/outbox/drain", { method: "POST" });
    expect(again.body.picked).toBe(0);
    expect(await crmLeads(id)).toHaveLength(1);
    const status = await gateway(`/v1/service-requests/${id}`);
    expect(status.body.delivery).toBe("delivered");
  });

  it("slow CRM (answer lost after the lead was written): the lookup finds it, no second lead", async () => {
    await setFault("slow", { delay_ms: 1_500 }); // longer than the 700 ms test timeout
    const res = await submit(validBody());
    expect(res.status).toBe(201);
    expect(res.body.delivery).toBe("delivered");
    const id = res.body.request_id;
    expect(await outcomes(id)).toEqual(["create:ambiguous", "lookup:found"]);
    expect((await attempts(id))[0]?.error).toBe("timeout");
    await sleep(1_600);
    const leads = await crmLeads(id);
    expect(leads).toHaveLength(1);
    expect((await row(id)).crm_lead_id).toBe(leads[0]?.id);
  });

  it("recovers after a crash mid-delivery: a row marked in flight is looked up, never posted twice", async () => {
    const id = await queuedRequest();
    // The earlier create actually landed in the CRM, but the gateway never learned the lead id.
    const landed = await crmApi("/api/leads", {
      method: "POST",
      body: JSON.stringify({
        external_ref: id,
        service_code: "AC-REPAIR",
        contact: { name: "Aisha Khan", phone: "+971500000001" },
        requested_start: "2026-12-24T10:00:00+04:00",
      }),
    });
    expect(landed.status).toBe(201);
    const drain = await ops("/outbox/drain", { method: "POST" });
    expect(drain.body.delivered).toBe(1);
    expect(await crmLeads(id)).toHaveLength(1);
    expect((await row(id)).crm_lead_id).toBe(landed.body.id);
    expect((await outcomes(id)).at(-1)).toBe("lookup:found");
  });

  it("429 honours Retry-After: no inline retry, next attempt not before Retry-After", async () => {
    await setFault("rate_limited", { retry_after_seconds: 600 });
    const before = Date.now();
    const res = await submit(validBody());
    expect(res.status).toBe(202);
    const id = res.body.request_id;
    expect(await outcomes(id)).toEqual(["create:rate_limited"]);
    const r = await row(id);
    expect(r.needs_lookup).toBe(0); // a 429 is a clear "not processed"
    expect(r.next_attempt_at).toBeGreaterThanOrEqual(before + 600_000);
    await setFault("ok");
    await runCron(); // not due yet: the cron leaves it alone
    expect(await crmLeads(id)).toHaveLength(0);
    expect((await row(id)).delivery_status).toBe("pending");
  });

  it("CRM 422 (contract bug): dead letter immediately, no retry; ops can requeue it after the fix", async () => {
    const id = await queuedRequest();
    // Simulate a mapping bug: a phone the CRM's validation rejects.
    await env.DB.prepare("UPDATE requests SET phone_e164 = '0501234567' WHERE id = ?").bind(id).run();
    const drain = await ops("/outbox/drain", { method: "POST" });
    expect(drain.body).toMatchObject({ picked: 1, dead_lettered: 1 });
    const dead = await row(id);
    expect(dead.delivery_status).toBe("dead_letter");
    expect(dead.last_error).toContain("HTTP 422");
    expect(dead.last_error).toContain("contact.phone");
    expect((await outcomes(id)).at(-1)).toBe("create:rejected");

    expect((await ops("/outbox/drain", { method: "POST" })).body.picked).toBe(0);
    expect(await crmLeads(id)).toHaveLength(0);
    expect((await gateway(`/v1/service-requests/${id}`)).body.delivery).toBe("needs_attention");

    const list = await ops("/requests?status=dead_letter");
    expect(list.body.requests.map((r: { request_id: string }) => r.request_id)).toContain(id);
    expect(JSON.stringify(list.body)).not.toContain("0501234567"); // phones are masked for ops

    await env.DB.prepare("UPDATE requests SET phone_e164 = '+971501234567' WHERE id = ?").bind(id).run();
    const retry = await ops(`/requests/${id}/retry`, { method: "POST" });
    expect(retry.body).toMatchObject({ ok: true, result: "delivered" });
    expect(await crmLeads(id)).toHaveLength(1);
    expect((await ops(`/requests/${id}/retry`, { method: "POST" })).status).toBe(409);
  });

  it("gives up after 24 h of retries: dead letter", async () => {
    const id = await queuedRequest();
    await env.DB.prepare("UPDATE requests SET outbox_since = ? WHERE id = ?")
      .bind(Date.now() - 24 * 60 * 60 * 1000 + 30_000, id)
      .run();
    await setFault("down");
    const drain = await ops("/outbox/drain", { method: "POST" });
    expect(drain.body.dead_lettered).toBe(1);
    expect((await row(id)).last_error).toMatch(/^gave up after 24 h/);
  });

  it("circuit breaker: opens after 3 consecutive failures, skips inline calls, half-opens after the cool-down", async () => {
    await setFault("down");
    const a = await submit(validBody()); // 2 failed calls
    const b = await submit(validBody()); // 1 failed call -> breaker opens, second inline attempt skipped
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(await outcomes(b.body.request_id)).toEqual(["create:ambiguous"]);

    const summary = await ops("/summary");
    expect(summary.body.breaker).toMatchObject({ state: "open", consecutive_failures: 3 });

    const c = await submit(validBody()); // open: answered at once, no CRM call
    expect(c.status).toBe(202);
    expect(await outcomes(c.body.request_id)).toEqual([]);

    await setFault("ok");
    await sleep(1_600); // BREAKER_OPEN_MS in tests
    expect((await ops("/summary")).body.breaker.state).toBe("half_open");
    const d = await submit(validBody()); // the half-open trial succeeds and closes the breaker
    expect(d.status).toBe(201);
    expect((await ops("/summary")).body.breaker).toMatchObject({ state: "closed", consecutive_failures: 0 });

    const drained = await ops("/outbox/drain", { method: "POST" });
    expect(drained.body.delivered).toBe(3);
    for (const r of [a, b, c]) expect(await crmLeads(r.body.request_id)).toHaveLength(1);
  });

  it("the cron skips its run while the breaker is open", async () => {
    const id = await queuedRequest();
    await env.DB.prepare("UPDATE requests SET next_attempt_at = ? WHERE id = ?")
      .bind(Date.now() - 1, id)
      .run();
    await env.DB.prepare("UPDATE breaker SET consecutive_failures = 3, open_until = ? WHERE id = 1")
      .bind(Date.now() + 60_000)
      .run();
    await runCron();
    expect((await row(id)).delivery_status).toBe("pending");
    expect(await crmLeads(id)).toHaveLength(0);
  });

  it("the cron drains due rows only", async () => {
    const due = await queuedRequest();
    const later = await queuedRequest();
    await env.DB.prepare("UPDATE requests SET next_attempt_at = ? WHERE id = ?")
      .bind(Date.now() - 1, due)
      .run();
    await runCron();
    expect((await row(due)).delivery_status).toBe("delivered");
    expect((await row(later)).delivery_status).toBe("pending");
    expect(await crmLeads(due)).toHaveLength(1);
    expect(await crmLeads(later)).toHaveLength(0);
  });

  it("leases: overlapping drains never deliver the same row twice", async () => {
    const ids = [await queuedRequest(), await queuedRequest(), await queuedRequest()];
    await env.DB.prepare(`UPDATE requests SET next_attempt_at = ? WHERE id IN (?, ?, ?)`)
      .bind(Date.now() - 1, ...ids)
      .run();
    await Promise.all([
      ops("/outbox/drain", { method: "POST" }),
      ops("/outbox/drain", { method: "POST" }),
      runCron(),
    ]);
    for (const id of ids) {
      expect((await row(id)).delivery_status).toBe("delivered");
      expect(await crmLeads(id)).toHaveLength(1);
    }
  });

  it("flaky CRM: repeated drains end with every request delivered exactly once", async () => {
    const ids = [await queuedRequest(), await queuedRequest(), await queuedRequest(), await queuedRequest()];
    await setFault("flaky");
    for (let i = 0; i < 6; i++) await ops("/outbox/drain", { method: "POST" });
    await setFault("ok");
    await ops("/outbox/drain", { method: "POST" });
    for (const id of ids) {
      expect((await row(id)).delivery_status).toBe("delivered");
      expect(await crmLeads(id)).toHaveLength(1);
    }
  });

  it("ops request detail shows the attempt log", async () => {
    const id = await queuedRequest();
    await ops("/outbox/drain", { method: "POST" });
    const detail = await ops(`/requests/${id}`);
    expect(detail.body.request).toMatchObject({ request_id: id, delivery_status: "delivered" });
    expect(
      detail.body.attempts.map((a: { kind: string; trigger: string }) => `${a.trigger}:${a.kind}`),
    ).toEqual(["inline:create", "inline:lookup", "ops:lookup", "ops:create"]);
  });
});
