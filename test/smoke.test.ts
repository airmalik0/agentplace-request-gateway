import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("health and CRM binding work", async () => {
  const res = await exports.default.fetch("http://gw/health");
  expect(res.status).toBe(200);
  const crm = await env.CRM.fetch("http://crm/api/health");
  expect(await crm.json()).toMatchObject({ ok: true, fault_mode: "ok" });
});
