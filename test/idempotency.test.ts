import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { crmLeads, localFormat, submit, validBody } from "./helpers";

async function storedCount(phone: string) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE phone_e164 = ?")
    .bind(phone)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

describe("the same request is never created twice", () => {
  it("a repeated submission returns the original request as duplicate", async () => {
    const body = validBody();
    const first = await submit(body);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ ok: true, status: "created", delivery: "delivered" });
    expect(first.body.request_id).toMatch(/^PL-[0-9A-HJKMNP-TV-Z]{6}$/);

    const again = await submit(body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      ok: true,
      status: "duplicate",
      request_id: first.body.request_id,
      delivery: "delivered",
      differences: [],
    });
    expect(again.body.message_for_customer).toContain("did not create a second one");
    expect(await storedCount(body.phone)).toBe(1);
    expect(await crmLeads(first.body.request_id)).toHaveLength(1);
  });

  it("a reformatted phone number is still the same request", async () => {
    const body = validBody();
    const first = await submit(body);
    for (const phone of [localFormat(body.phone), body.phone.replace("+", "00"), body.phone.slice(1)]) {
      const again = await submit({ ...body, phone });
      expect(again.body).toMatchObject({ status: "duplicate", request_id: first.body.request_id });
    }
    expect(await storedCount(body.phone)).toBe(1);
    expect(await crmLeads(first.body.request_id)).toHaveLength(1);
  });

  it("reports which details differ and keeps the original", async () => {
    const body = validBody();
    const first = await submit(body);
    const again = await submit({
      ...body,
      customer_name: "Someone Else",
      notes: "different notes",
      email: null,
    });
    expect(again.body.status).toBe("duplicate");
    expect(again.body.differences).toEqual(["customer_name", "email", "notes"]);
    expect(again.body.message_for_customer).toContain("kept the details of the original");
    const stored = await env.DB.prepare("SELECT customer_name FROM requests WHERE id = ?")
      .bind(first.body.request_id)
      .first<{ customer_name: string }>();
    expect(stored?.customer_name).toBe(body.customer_name);
  });

  it("a different time or service is a different request", async () => {
    const body = validBody();
    const a = await submit(body);
    const b = await submit({ ...body, preferred_time: "11:30" });
    const c = await submit({ ...body, service_id: "plumbing" });
    expect(new Set([a.body.request_id, b.body.request_id, c.body.request_id]).size).toBe(3);
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
  });

  it("Idempotency-Key: same key and body replays, same key with another body is 409 conflict", async () => {
    const key = `idem-${crypto.randomUUID()}`;
    const body = validBody();
    const first = await submit(body, { "Idempotency-Key": key });
    expect(first.status).toBe(201);
    const replay = await submit({ ...body, phone: localFormat(body.phone) }, { "Idempotency-Key": key });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ status: "duplicate", request_id: first.body.request_id });

    const other = await submit({ ...body, preferred_time: "15:00" }, { "Idempotency-Key": key });
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ ok: false, status: "conflict" });
    expect(other.body.errors[0]).toMatchObject({ field: "idempotency_key", code: "key_reused" });
    expect(await storedCount(body.phone)).toBe(1);

    const tool = await submit(
      { ...body, preferred_time: "15:00" },
      { "Idempotency-Key": key, "X-Response-Mode": "tool" },
    );
    expect(tool.status).toBe(200);
    expect(tool.body.status).toBe("conflict");
  });

  it("an invalid request does not burn its Idempotency-Key", async () => {
    const key = `idem-${crypto.randomUUID()}`;
    const body = validBody();
    const bad = await submit({ ...body, phone: "123" }, { "Idempotency-Key": key });
    expect(bad.status).toBe(422);
    const fixed = await submit(body, { "Idempotency-Key": key });
    expect(fixed.status).toBe(201);
  });

  it("10 identical requests in parallel store exactly 1 request and create exactly 1 CRM lead", async () => {
    const body = validBody();
    const results = await Promise.all(Array.from({ length: 10 }, () => submit(body)));
    const ids = new Set(results.map((r) => r.body.request_id));
    expect(ids.size).toBe(1);
    const statuses = results.map((r) => r.body.status).sort();
    expect(statuses.filter((s) => s === "created")).toHaveLength(1);
    expect(statuses.filter((s) => s === "duplicate")).toHaveLength(9);
    expect(await storedCount(body.phone)).toBe(1);
    expect(await crmLeads([...ids][0] as string)).toHaveLength(1);
  });

  it("10 parallel requests with the same Idempotency-Key and mixed bodies: 1 stored, the rest duplicate or conflict", async () => {
    const key = `idem-${crypto.randomUUID()}`;
    const body = validBody();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        submit(i % 2 === 0 ? body : { ...body, preferred_time: "16:00" }, { "Idempotency-Key": key }),
      ),
    );
    const stored = results.filter((r) => r.body.status === "created" || r.body.status === "duplicate");
    expect(new Set(stored.map((r) => r.body.request_id)).size).toBe(1);
    expect(results.filter((r) => r.body.status === "conflict")).toHaveLength(5);
    expect(await storedCount(body.phone)).toBe(1);
  });
});
