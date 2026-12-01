import { Hono } from "hono";
import { z } from "zod";
import { breakerStatus } from "./breaker";
import { findService } from "./catalog";
import type { AppEnv } from "./index";
import { drainOutbox, requeueDeadLetter } from "./outbox";
import type { RequestRow } from "./requests";
import { bearerToken, iso, log, maskPhone, REQUEST_ID_PATTERN, safeEqual } from "./util";
import { normalizePhone } from "./validate";

/** Operations API for the customer's team. Auth: Authorization: Bearer <OPS_TOKEN>. */
export const opsRoutes = new Hono<AppEnv>();

opsRoutes.use("*", async (c, next) => {
  if (!(await safeEqual(bearerToken(c.req.header("Authorization")), c.env.OPS_TOKEN))) {
    return c.json({ ok: false, error: "unauthorized" }, 401);
  }
  await next();
});

function opsView(row: RequestRow) {
  return {
    request_id: row.id,
    service_id: row.service_id,
    slot: `${row.slot_date} ${row.slot_time}`,
    phone: maskPhone(row.phone_e164),
    delivery_status: row.delivery_status,
    crm_lead_id: row.crm_lead_id,
    attempts: row.attempts,
    retry_round: row.retry_round,
    needs_lookup: row.needs_lookup === 1,
    next_attempt_at: iso(row.next_attempt_at),
    last_error: row.last_error,
    created_at: iso(row.created_at),
    delivered_at: iso(row.delivered_at),
    duplicate_hits: row.duplicate_hits,
    last_duplicate_at: iso(row.last_duplicate_at),
  };
}

opsRoutes.get("/summary", async (c) => {
  const [counts, oldest, services, breaker] = await Promise.all([
    c.env.DB.prepare("SELECT delivery_status, COUNT(*) AS n FROM requests GROUP BY delivery_status").all<{
      delivery_status: string;
      n: number;
    }>(),
    c.env.DB.prepare("SELECT MIN(created_at) AS t FROM requests WHERE delivery_status = 'pending'").first<{
      t: number | null;
    }>(),
    c.env.DB.prepare("SELECT id, reason FROM services WHERE available = 0").all<{
      id: string;
      reason: string | null;
    }>(),
    breakerStatus(c.env),
  ]);
  const byStatus = { pending: 0, delivered: 0, dead_letter: 0 } as Record<string, number>;
  for (const r of counts.results) byStatus[r.delivery_status] = r.n;
  return c.json({
    ok: true,
    requests: byStatus,
    oldest_pending_age_seconds: oldest?.t ? Math.round((Date.now() - oldest.t) / 1000) : null,
    breaker,
    paused_services: services.results,
  });
});

opsRoutes.get("/requests", async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
  const phoneQuery = c.req.query("phone");
  if (phoneQuery !== undefined) {
    // Requests of one customer, any format of the number; with `since`, only those created or hit again since then.
    const phone = normalizePhone(phoneQuery);
    if (!phone) return c.json({ ok: false, error: "phone must be a valid phone number" }, 400);
    const sinceQuery = c.req.query("since");
    const since = sinceQuery === undefined ? 0 : Date.parse(sinceQuery);
    if (Number.isNaN(since)) return c.json({ ok: false, error: "since must be an ISO 8601 date-time" }, 400);
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM requests WHERE phone_e164 = ? AND (created_at >= ? OR last_duplicate_at >= ?)
       ORDER BY created_at DESC LIMIT ?`,
    )
      .bind(phone, since, since, limit)
      .all<RequestRow>();
    return c.json({ ok: true, phone: maskPhone(phone), since: iso(since), requests: results.map(opsView) });
  }
  const status = c.req.query("status") ?? "dead_letter";
  if (!["pending", "dead_letter", "delivered"].includes(status)) {
    return c.json({ ok: false, error: "status must be pending, dead_letter or delivered" }, 400);
  }
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM requests WHERE delivery_status = ? ORDER BY created_at DESC LIMIT ?",
  )
    .bind(status, limit)
    .all<RequestRow>();
  return c.json({ ok: true, status, requests: results.map(opsView) });
});

opsRoutes.get("/requests/:id", async (c) => {
  const id = c.req.param("id").toUpperCase();
  const row = REQUEST_ID_PATTERN.test(id)
    ? await c.env.DB.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first<RequestRow>()
    : null;
  if (!row) return c.json({ ok: false, error: "not_found" }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT attempt_no, kind, trigger, outcome, http_status, latency_ms, error, created_at
     FROM delivery_attempts WHERE request_id = ? ORDER BY id`,
  )
    .bind(id)
    .all<Record<string, unknown> & { created_at: number }>();
  return c.json({
    ok: true,
    request: opsView(row),
    attempts: results.map((a) => ({ ...a, created_at: iso(a.created_at) })),
  });
});

opsRoutes.post("/requests/:id/retry", async (c) => {
  const id = c.req.param("id").toUpperCase();
  const result = REQUEST_ID_PATTERN.test(id) ? await requeueDeadLetter(c.env, id) : null;
  if (!result) return c.json({ ok: false, error: "not a dead letter (or not found)" }, 409);
  const row = await c.env.DB.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first<RequestRow>();
  return c.json({ ok: true, result: result.status, request: row ? opsView(row) : null });
});

const ServiceUpdate = z.object({
  available: z.boolean(),
  reason: z.string().trim().max(200).nullish(),
});

opsRoutes.put("/services/:id", async (c) => {
  const service = findService(c.req.param("id"));
  if (!service) return c.json({ ok: false, error: "unknown service" }, 404);
  const parsed = ServiceUpdate.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) {
    return c.json({ ok: false, error: "body must be {available: boolean, reason?: string}" }, 422);
  }
  const reason = parsed.data.available ? null : (parsed.data.reason ?? null);
  await c.env.DB.prepare("UPDATE services SET available = ?, reason = ?, updated_at = ? WHERE id = ?")
    .bind(parsed.data.available ? 1 : 0, reason, Date.now(), service.id)
    .run();
  log("info", "service_availability_changed", {
    service_id: service.id,
    available: parsed.data.available,
    reason,
  });
  return c.json({ ok: true, service: { id: service.id, available: parsed.data.available, reason } });
});

opsRoutes.post("/outbox/drain", async (c) => {
  const summary = await drainOutbox(c.env, { trigger: "ops", ignoreSchedule: true, ignoreBreaker: true });
  return c.json({ ok: true, ...summary });
});
