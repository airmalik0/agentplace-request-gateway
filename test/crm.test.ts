import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { crmApi, setFault } from "./helpers";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lead = (ref: string, patch: Record<string, unknown> = {}) => ({
  external_ref: ref,
  service_code: "PLB-REPAIR",
  contact: { name: "Board <script>alert(1)</script>", phone: "+971509876543", email: null },
  requested_start: "2026-12-24T10:00:00+04:00",
  area: "JLT",
  notes: null,
  source: "test",
  ...patch,
});

describe("mock CRM contract", () => {
  it("requires X-Api-Key", async () => {
    expect((await crmApi("/api/leads?external_ref=x", {}, "")).status).toBe(401);
    expect((await crmApi("/api/leads?external_ref=x", {}, "wrong")).status).toBe(401);
  });

  it("validates on its own (422 with details)", async () => {
    const res = await crmApi("/api/leads", {
      method: "POST",
      body: JSON.stringify(
        lead("PL-TEST01", { service_code: "ac_repair", contact: { name: "", phone: "050" } }),
      ),
    });
    expect(res.status).toBe(422);
    expect(res.body.details.map((d: { path: string }) => d.path).sort()).toEqual([
      "contact.name",
      "contact.phone",
      "service_code",
    ]);
  });

  it("does not deduplicate: the same external_ref twice gives two leads", async () => {
    const ref = `PL-DUP${Math.floor(Math.random() * 1e6)}`;
    const a = await crmApi("/api/leads", { method: "POST", body: JSON.stringify(lead(ref)) });
    const b = await crmApi("/api/leads", { method: "POST", body: JSON.stringify(lead(ref)) });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.id).toMatch(/^lead_[0-9a-z]{8}$/);
    const found = await crmApi(`/api/leads?external_ref=${ref}`);
    expect(found.body.leads).toHaveLength(2);
    expect(JSON.stringify(found.body)).not.toContain("+971509876543");
    expect((await crmApi("/api/leads")).status).toBe(400);
  });

  it("fault modes: down 503, rate_limited 429 + Retry-After, auto-revert after the TTL", async () => {
    await setFault("down", { ttl_seconds: 1 });
    expect((await crmApi("/api/health")).status).toBe(503);
    await setFault("rate_limited", { retry_after_seconds: 42 });
    const limited = await crmApi("/api/leads?external_ref=x");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("42");
    await setFault("down", { ttl_seconds: 1 });
    await sleep(1_100);
    expect((await crmApi("/api/health")).body).toMatchObject({ ok: true, fault_mode: "ok" });
  });

  it("admin endpoints need X-Admin-Token", async () => {
    const res = await env.CRM.fetch("http://crm/admin/fault", {
      method: "POST",
      body: JSON.stringify({ mode: "down" }),
    });
    expect(res.status).toBe(401);
  });

  it("the public board masks phones and escapes HTML", async () => {
    await crmApi("/api/leads", { method: "POST", body: JSON.stringify(lead("PL-BOARD1")) });
    await setFault("slow", { ttl_seconds: 60 });
    const html = await (await env.CRM.fetch("http://crm/")).text();
    expect(html).toContain("Palmline CRM sandbox");
    expect(html).toContain("***6543");
    expect(html).not.toContain("+971509876543");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("fault mode: slow");
  });
});
