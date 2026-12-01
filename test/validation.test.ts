import { describe, expect, it } from "vitest";
import { slotStartUtcMs, toDubai } from "../gateway/src/time";
import { normalizePhone, validateRequest } from "../gateway/src/validate";
import { dubaiDate, submit, validBody } from "./helpers";

// Fixed clock for unit tests: 2026-12-01 10:00 Dubai (06:00 UTC).
const NOW = Date.UTC(2026, 11, 1, 6, 0);
const base = {
  service_id: "plumbing",
  customer_name: "Omar Haddad",
  phone: "050 123 4567",
  preferred_date: "2026-12-02",
  preferred_time: "09:00",
};

function codes(body: Record<string, unknown>, now = NOW) {
  const r = validateRequest(body, now);
  return r.ok ? [] : r.errors.map((e) => `${e.field}:${e.code}`);
}

describe("phone normalisation", () => {
  it.each([
    "050 123 4567",
    "0501234567",
    "+971501234567",
    "+971 50 123 4567",
    "00971 50 123 4567",
    "971501234567",
    "(050) 123-4567",
  ])("%s -> +971501234567", (input) => {
    expect(normalizePhone(input)).toBe("+971501234567");
  });

  it("accepts a Dubai landline and foreign numbers in international format", () => {
    expect(normalizePhone("04 345 6789")).toBe("+97143456789");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
  });

  it.each(["12345", "050 123", "abc", "+971 99 999 9999 9999"])("rejects %s", (input) => {
    expect(normalizePhone(input)).toBeNull();
  });
});

describe("field rules", () => {
  it("accepts a valid body and normalises it", () => {
    const r = validateRequest({ ...base, customer_name: "  Omar   Haddad ", email: "Omar@Example.com" }, NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      service_id: "plumbing",
      customer_name: "Omar Haddad",
      phone_e164: "+971501234567",
      email: "omar@example.com",
      slot_date: "2026-12-02",
      slot_time: "09:00",
    });
    expect(new Date(r.value.slot_start_utc_ms).toISOString()).toBe("2026-12-02T05:00:00.000Z");
  });

  it.each([
    [{ service_id: undefined }, "service_id:required"],
    [{ service_id: "roofing" }, "service_id:unknown_service"],
    [{ service_id: 3 }, "service_id:invalid_type"],
    [{ customer_name: undefined }, "customer_name:required"],
    [{ customer_name: "   " }, "customer_name:required"],
    [{ customer_name: "A" }, "customer_name:too_short"],
    [{ customer_name: "x".repeat(81) }, "customer_name:too_long"],
    [{ customer_name: "12345" }, "customer_name:invalid_name"],
    [{ phone: undefined }, "phone:required"],
    [{ phone: "" }, "phone:required"],
    [{ phone: "12345" }, "phone:invalid_phone"],
    [{ email: "not-an-email" }, "email:invalid_email"],
    [{ preferred_date: undefined }, "preferred_date:required"],
    [{ preferred_date: "02/12/2026" }, "preferred_date:invalid_format"],
    [{ preferred_date: "2026-02-30" }, "preferred_date:invalid_date"],
    [{ preferred_date: "2026-11-30" }, "preferred_date:in_the_past"],
    [{ preferred_date: "2027-01-05" }, "preferred_date:too_far"],
    [{ preferred_time: undefined }, "preferred_time:required"],
    [{ preferred_time: "9am" }, "preferred_time:invalid_format"],
    [{ preferred_time: "25:00" }, "preferred_time:invalid_format"],
    [{ preferred_time: "07:45" }, "preferred_time:outside_hours"],
    [{ preferred_time: "19:01" }, "preferred_time:outside_hours"],
    [{ preferred_date: "2026-12-01", preferred_time: "09:00" }, "preferred_time:in_the_past"],
    [{ preferred_date: "2026-12-01", preferred_time: "11:30" }, "preferred_time:too_soon"],
    [{ area: "x".repeat(81) }, "area:too_long"],
    [{ notes: "x".repeat(501) }, "notes:too_long"],
    [{ conversation_id: "x".repeat(129) }, "conversation_id:too_long"],
  ])("%j -> %s", (patch, expected) => {
    expect(codes({ ...base, ...patch })).toEqual([expected]);
  });

  it("accepts the edges of the rules", () => {
    expect(codes({ ...base, preferred_time: "08:00" })).toEqual([]);
    expect(codes({ ...base, preferred_time: "19:00" })).toEqual([]);
    expect(codes({ ...base, preferred_time: "9:15" })).toEqual([]);
    expect(codes({ ...base, preferred_date: "2026-12-01", preferred_time: "12:00" })).toEqual([]); // exactly now + 2 h
    expect(codes({ ...base, preferred_date: "2026-12-31", preferred_time: "10:00" })).toEqual([]); // exactly 30 days
    expect(codes({ ...base, preferred_date: "2026-12-31", preferred_time: "10:15" })).toEqual([
      "preferred_date:too_far",
    ]);
    expect(codes({ ...base, customer_name: "Li", area: "x".repeat(80), notes: "x".repeat(500) })).toEqual([]);
    expect(codes({ ...base, service_id: " AC_Repair " })).toEqual([]);
  });

  it("treats null and blank optional fields as absent and ignores unknown fields", () => {
    expect(
      codes({ ...base, email: null, area: "", notes: "  ", conversation_id: null, extra: { a: 1 } }),
    ).toEqual([]);
  });

  it("reports every problem at once", () => {
    expect(codes({ service_id: "roofing", customer_name: "", phone: "1", preferred_time: "06:00" })).toEqual([
      "service_id:unknown_service",
      "customer_name:required",
      "phone:invalid_phone",
      "preferred_date:required",
      "preferred_time:outside_hours",
    ]);
  });

  it("rejects bodies that are not objects", () => {
    expect(codes([] as unknown as Record<string, unknown>)).toEqual(["body:invalid_body"]);
  });

  it("tells the customer the earliest bookable time", () => {
    const r = validateRequest({ ...base, preferred_date: "2026-12-01", preferred_time: "11:00" }, NOW);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.message).toContain("today at 12:00");
  });
});

describe("time helpers", () => {
  it("Dubai is UTC+4", () => {
    expect(toDubai(Date.UTC(2026, 11, 31, 20, 30))).toMatchObject({ date: "2027-01-01", time: "00:30" });
    expect(slotStartUtcMs("2027-01-01", 0)).toBe(Date.UTC(2026, 11, 31, 20, 0));
  });
});

describe("POST /v1/service-requests validation over HTTP", () => {
  it("missing phone and a past time come back together as 422 with plain-English messages", async () => {
    const { phone: _drop, ...body } = validBody({ preferred_date: dubaiDate(-1) });
    const res = await submit(body);
    expect(res.status).toBe(422);
    expect(res.body.ok).toBe(false);
    expect(res.body.status).toBe("invalid");
    expect(res.body.errors.map((e: { field: string; code: string }) => `${e.field}:${e.code}`)).toEqual([
      "phone:required",
      "preferred_date:in_the_past",
    ]);
    for (const e of res.body.errors) expect(e.message).toMatch(/^[A-Z].+\.$/);
    expect(res.body.message_for_customer).toBe(
      "A few details need fixing: the phone number (missing) and the date (already passed).",
    );
    expect(res.body.request_id).toBeUndefined();
  });

  it("rejects malformed JSON", async () => {
    const res = await submit("{not json");
    expect(res.status).toBe(422);
    expect(res.body.errors[0]).toMatchObject({ field: "body", code: "invalid_json" });
  });

  it("tool mode returns HTTP 200 with the same envelope (header or query)", async () => {
    const byHeader = await submit({ service_id: "ac_repair" }, { "X-Response-Mode": "tool" });
    expect(byHeader.status).toBe(200);
    expect(byHeader.body).toMatchObject({ ok: false, status: "invalid" });
    expect(byHeader.body.errors.length).toBeGreaterThan(1);
    const res = await submit({ service_id: "ac_repair" });
    expect(res.status).toBe(422);
    expect(res.body).toEqual(byHeader.body);
  });

  it("requires the API key (401 even in tool mode)", async () => {
    const { gateway } = await import("./helpers");
    const none = await gateway("/v1/services", { token: null });
    expect(none.status).toBe(401);
    expect(none.body).toMatchObject({ ok: false, status: "error" });
    const wrong = await gateway("/v1/service-requests?mode=tool", {
      method: "POST",
      body: JSON.stringify(validBody()),
      token: "wrong-key",
    });
    expect(wrong.status).toBe(401);
    const ops = await gateway("/ops/summary", { token: "test-gateway-key" });
    expect(ops.status).toBe(401);
  });
});
