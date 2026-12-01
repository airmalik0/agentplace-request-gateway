import { Hono } from "hono";
import { z } from "zod";
import { renderBoard } from "./board";
import { type Env, FAULT_MODES, SERVICE_CODES } from "./env";
import { readFault, writeFault } from "./fault";
import { log, randomId, safeEqual, sleep } from "./util";

/**
 * "Palmline CRM sandbox": a small stand-in for the customer's real CRM.
 * Its API shape differs from the gateway's on purpose, it validates on its own,
 * it does NOT deduplicate, and it can be told to fail in realistic ways.
 */
const app = new Hono<{ Bindings: Env }>();

const LeadSchema = z.object({
  external_ref: z.string().trim().min(1).max(64).optional(),
  service_code: z.enum(SERVICE_CODES),
  contact: z.object({
    name: z.string().trim().min(1).max(120),
    phone: z.string().regex(/^\+[1-9]\d{6,14}$/, "must be in E.164 format, e.g. +971501234567"),
    email: z.email().max(254).nullish(),
  }),
  requested_start: z.iso.datetime({ offset: true }),
  area: z.string().max(120).nullish(),
  notes: z.string().max(2000).nullish(),
  source: z.string().max(40).nullish(),
});

const FaultSchema = z.object({
  mode: z.enum(FAULT_MODES),
  ttl_seconds: z.number().int().min(1).max(3600).optional(),
  delay_ms: z.number().int().min(0).max(30_000).optional(),
  retry_after_seconds: z.number().int().min(1).max(3600).optional(),
});

interface LeadRow {
  id: string;
  external_ref: string | null;
  service_code: string;
  contact_phone: string;
  requested_start: string;
  area: string | null;
  status: string;
  created_at: string;
}

// Fault injection applies to the API only (the board and admin routes keep working).
app.use("/api/*", async (c, next) => {
  const fault = await readFault(c.env);
  if (fault.mode === "down") {
    log("fault_injected", { mode: "down", path: c.req.path });
    return c.json({ error: "service_unavailable", message: "CRM is down for maintenance" }, 503);
  }
  if (fault.mode === "rate_limited") {
    log("fault_injected", { mode: "rate_limited", path: c.req.path });
    c.header("Retry-After", String(fault.retry_after_seconds));
    return c.json({ error: "rate_limited", message: "Too many requests" }, 429);
  }
  if (fault.mode === "flaky" && c.req.path !== "/api/health" && Math.random() < 0.5) {
    log("fault_injected", { mode: "flaky", path: c.req.path });
    return c.json({ error: "service_unavailable", message: "Upstream hiccup, try again" }, 503);
  }
  await next();
});

app.get("/api/health", async (c) => c.json({ ok: true, fault_mode: (await readFault(c.env)).mode }));

app.use("/api/leads", async (c, next) => {
  if (!(await safeEqual(c.req.header("X-Api-Key"), c.env.CRM_API_KEY))) {
    return c.json({ error: "unauthorized", message: "Missing or invalid X-Api-Key" }, 401);
  }
  await next();
});

app.post("/api/leads", async (c) => {
  const body = await c.req.json().catch(() => undefined);
  const parsed = LeadSchema.safeParse(body);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    log("lead_rejected", { reason: "validation_failed", details });
    return c.json({ error: "validation_failed", details }, 422);
  }
  const lead = parsed.data;
  const id = randomId("lead_", 8);
  const createdAt = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO leads (id, external_ref, service_code, contact_name, contact_phone, contact_email,
       requested_start, area, notes, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      lead.external_ref ?? null,
      lead.service_code,
      lead.contact.name,
      lead.contact.phone,
      lead.contact.email ?? null,
      lead.requested_start,
      lead.area ?? null,
      lead.notes ?? null,
      lead.source ?? null,
      createdAt,
    )
    .run();
  log("lead_created", { lead_id: id, external_ref: lead.external_ref, service_code: lead.service_code });

  // "slow": the lead is already written, but the answer arrives late, so the caller
  // cannot tell whether it was created. This is the classic ambiguous outcome.
  const fault = await readFault(c.env);
  if (fault.mode === "slow") {
    log("fault_injected", { mode: "slow", delay_ms: fault.delay_ms, lead_id: id });
    await sleep(fault.delay_ms);
  }
  return c.json({ id, external_ref: lead.external_ref ?? null, status: "new", created_at: createdAt }, 201);
});

app.get("/api/leads", async (c) => {
  const ref = c.req.query("external_ref");
  if (!ref) return c.json({ error: "bad_request", message: "external_ref query parameter is required" }, 400);
  const { results } = await c.env.DB.prepare(
    `SELECT id, external_ref, service_code, contact_phone, requested_start, area, status, created_at
     FROM leads WHERE external_ref = ? ORDER BY created_at, id`,
  )
    .bind(ref)
    .all<LeadRow>();
  return c.json({
    leads: results.map(({ contact_phone: _phone, ...lead }) => lead),
  });
});

app.use("/admin/*", async (c, next) => {
  if (!(await safeEqual(c.req.header("X-Admin-Token"), c.env.ADMIN_TOKEN))) {
    return c.json({ error: "unauthorized", message: "Missing or invalid X-Admin-Token" }, 401);
  }
  await next();
});

app.get("/admin/fault", async (c) => c.json(await readFault(c.env)));

app.post("/admin/fault", async (c) => {
  const parsed = FaultSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    return c.json({ error: "validation_failed", details }, 422);
  }
  const state = await writeFault(c.env, parsed.data);
  log("fault_set", { ...state });
  return c.json(state);
});

app.get("/", async (c) => {
  const [{ results }, fault] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, external_ref, service_code, contact_phone, requested_start, area, status, created_at
       FROM leads ORDER BY created_at DESC, id DESC LIMIT 50`,
    ).all<LeadRow>(),
    readFault(c.env),
  ]);
  return c.html(renderBoard(results, fault));
});

app.notFound((c) => c.json({ error: "not_found" }, 404));
app.onError((err, c) => {
  log("unhandled_error", { path: c.req.path, error: err.message });
  return c.json({ error: "internal_error" }, 500);
});

export default app;
