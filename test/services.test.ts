import { describe, expect, it } from "vitest";
import { gateway, ops, submit, validBody } from "./helpers";

describe("service availability", () => {
  it("GET /v1/services lists the 5 services with prices and availability", async () => {
    const res = await gateway("/v1/services");
    expect(res.status).toBe(200);
    expect(res.body.timezone).toBe("Asia/Dubai");
    expect(res.body.services.map((s: { id: string }) => s.id)).toEqual([
      "ac_service",
      "ac_repair",
      "deep_cleaning",
      "plumbing",
      "electrical",
    ]);
    for (const s of res.body.services)
      expect(s).toMatchObject({ available: true, price: expect.any(String) });
  });

  it("a paused service answers 409 service_unavailable with alternatives, then works again after resume", async () => {
    const paused = await ops("/services/plumbing", {
      method: "PUT",
      body: JSON.stringify({ available: false, reason: "no plumbers free this week" }),
    });
    expect(paused.status).toBe(200);

    const res = await submit(validBody({ service_id: "plumbing" }));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, status: "service_unavailable", service: { id: "plumbing" } });
    expect(res.body.request_id).toBeUndefined();
    expect(res.body.alternatives.map((s: { id: string }) => s.id)).toEqual([
      "ac_service",
      "ac_repair",
      "deep_cleaning",
      "electrical",
    ]);
    expect(res.body.message_for_customer).toBe(
      "Sorry, Plumbing repair is temporarily unavailable (no plumbers free this week). We can book AC service & cleaning, AC repair, Deep home cleaning or Electrical repair instead.",
    );

    const list = await gateway("/v1/services");
    expect(list.body.services.find((s: { id: string }) => s.id === "plumbing")).toMatchObject({
      available: false,
      unavailable_reason: "no plumbers free this week",
    });

    const tool = await submit(validBody({ service_id: "plumbing" }), { "X-Response-Mode": "tool" });
    expect(tool.status).toBe(200);
    expect(tool.body.status).toBe("service_unavailable");

    await ops("/services/plumbing", { method: "PUT", body: JSON.stringify({ available: true }) });
    const after = await submit(validBody({ service_id: "plumbing" }));
    expect(after.status).toBe(201);
  });

  it("a paused service wins over field errors, which are still listed", async () => {
    await ops("/services/electrical", { method: "PUT", body: JSON.stringify({ available: false }) });
    const res = await submit({ service_id: "electrical", customer_name: "Sam" });
    expect(res.status).toBe(409);
    expect(res.body.status).toBe("service_unavailable");
    expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual([
      "phone",
      "preferred_date",
      "preferred_time",
    ]);
  });

  it("rejects unknown services and bad bodies on the ops endpoint", async () => {
    expect((await ops("/services/roofing", { method: "PUT", body: "{}" })).status).toBe(404);
    expect(
      (await ops("/services/plumbing", { method: "PUT", body: JSON.stringify({ available: "no" }) })).status,
    ).toBe(422);
  });
});

describe("status lookup", () => {
  it("GET /v1/service-requests/:id returns the request state; unknown ids are 404", async () => {
    const created = await submit(validBody());
    const id = created.body.request_id;
    const res = await gateway(`/v1/service-requests/${id.toLowerCase()}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, status: "found", request_id: id, delivery: "delivered" });
    expect(res.body.slot).toMatchObject({ timezone: "Asia/Dubai", iso: expect.stringMatching(/\+04:00$/) });
    const missing = await gateway("/v1/service-requests/PL-000000");
    expect(missing.status).toBe(404);
    expect(missing.body.status).toBe("not_found");
  });
});
