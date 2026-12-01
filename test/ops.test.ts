import { describe, expect, it } from "vitest";
import { localFormat, ops, submit, validBody } from "./helpers";

describe("ops: requests of one customer", () => {
  it("filters by phone in any format and counts dedupe hits on the original", async () => {
    const body = validBody();
    const first = await submit(body);
    expect(first.body.status).toBe("created");
    const beforeRepeat = new Date().toISOString();

    const repeat = await submit({ ...body, phone: localFormat(body.phone) });
    expect(repeat.body).toMatchObject({ status: "duplicate", request_id: first.body.request_id });

    const all = await ops(`/requests?phone=${encodeURIComponent(localFormat(body.phone))}`);
    expect(all.status).toBe(200);
    expect(all.body.requests).toHaveLength(1);
    expect(all.body.requests[0]).toMatchObject({
      request_id: first.body.request_id,
      duplicate_hits: 1,
      last_duplicate_at: expect.any(String),
    });
    expect(JSON.stringify(all.body)).not.toContain(body.phone.slice(4)); // phones stay masked

    // `since` keeps requests created or hit again after that moment.
    const sinceRepeat = await ops(`/requests?phone=${encodeURIComponent(body.phone)}&since=${beforeRepeat}`);
    expect(sinceRepeat.body.requests.map((r: { request_id: string }) => r.request_id)).toEqual([
      first.body.request_id,
    ]);
    const later = new Date(Date.now() + 60_000).toISOString();
    const none = await ops(`/requests?phone=${encodeURIComponent(body.phone)}&since=${later}`);
    expect(none.body.requests).toEqual([]);
  });

  it("rejects an invalid phone or since", async () => {
    expect((await ops("/requests?phone=12345")).status).toBe(400);
    expect((await ops("/requests?phone=%2B971501234567&since=yesterday")).status).toBe(400);
  });
});
