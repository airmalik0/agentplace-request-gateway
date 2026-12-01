import { type Context, Hono } from "hono";
import { findService, SERVICES } from "./catalog";
import { type Env, settings } from "./env";
import {
  BUSINESS_STATUSES,
  createdMessage,
  deliveryOf,
  duplicateMessage,
  type Envelope,
  ERROR_MESSAGE,
  invalidMessage,
  publicService,
  requestView,
  unavailableMessage,
} from "./envelope";
import { opsRoutes } from "./ops";
import { deliverInline, drainOutbox, purgeIdempotencyKeys } from "./outbox";
import { bodyHash, checkIdempotencyKey, getRequest, serviceAvailability, storeRequest } from "./requests";
import { CLOSING_MINUTE, formatMinute, OPENING_MINUTE, TIMEZONE } from "./time";
import { bearerToken, log, maskPhone, REQUEST_ID_PATTERN, safeEqual } from "./util";
import { type FieldError, validateRequest } from "./validate";

export type AppEnv = { Bindings: Env; Variables: { toolMode: boolean } };
type Ctx = Context<AppEnv>;

const app = new Hono<AppEnv>();
const MAX_BODY_BYTES = 16 * 1024;

/**
 * Tool mode (header X-Response-Mode: tool, or ?mode=tool): every business outcome is HTTP 200 with the same body,
 * because some tool runners drop the body of non-2xx responses and the agent must see the field errors.
 */
app.use("*", async (c, next) => {
  c.set(
    "toolMode",
    c.req.header("X-Response-Mode")?.toLowerCase() === "tool" || c.req.query("mode") === "tool",
  );
  await next();
});

function respond(c: Ctx, body: Envelope, httpStatus: 200 | 201 | 202 | 401 | 404 | 409 | 422 | 500) {
  const status = c.get("toolMode") && BUSINESS_STATUSES.has(body.status) ? 200 : httpStatus;
  return c.json(body, status);
}

function invalid(c: Ctx, errors: FieldError[]) {
  return respond(
    c,
    { ok: false, status: "invalid", errors, message_for_customer: invalidMessage(errors) },
    422,
  );
}

app.get("/health", async (c) => {
  await c.env.DB.prepare("SELECT 1").first();
  return c.json({ ok: true, service: "palmline-gateway", time: new Date().toISOString() });
});

app.use("/v1/*", async (c, next) => {
  if (!(await safeEqual(bearerToken(c.req.header("Authorization")), c.env.GATEWAY_API_KEY))) {
    return c.json(
      {
        ok: false,
        status: "error",
        errors: [{ field: "authorization", code: "unauthorized", message: "Missing or invalid API key." }],
        message_for_customer: ERROR_MESSAGE,
      } satisfies Envelope,
      401,
    );
  }
  await next();
});

app.get("/v1/services", async (c) => {
  const availability = await serviceAvailability(c.env);
  return c.json({
    ok: true,
    timezone: TIMEZONE,
    booking_rules: {
      area: "Dubai only",
      visit_start_window: `${formatMinute(OPENING_MINUTE)}-${formatMinute(CLOSING_MINUTE)}`,
      days: "every day",
      min_notice_hours: 2,
      max_days_ahead: 30,
    },
    services: SERVICES.map((s) => {
      const a = availability.get(s.id);
      return {
        ...publicService(s),
        available: a?.available ?? true,
        unavailable_reason: a?.available ? null : (a?.reason ?? null),
      };
    }),
  });
});

app.post("/v1/service-requests", async (c) => {
  const started = Date.now();
  const raw = await c.req.text();
  if (raw.length > MAX_BODY_BYTES) {
    return invalid(c, [{ field: "body", code: "too_large", message: "The request body is too large." }]);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return invalid(c, [
      { field: "body", code: "invalid_json", message: "The request body must be valid JSON." },
    ]);
  }

  const now = Date.now();
  const result = validateRequest(body, now);

  // A paused service wins over field errors: the customer has to pick another service anyway.
  const requestedId = (body as { service_id?: unknown } | null)?.service_id;
  const requested =
    typeof requestedId === "string" ? findService(requestedId.trim().toLowerCase()) : undefined;
  if (requested) {
    const availability = await serviceAvailability(c.env);
    const state = availability.get(requested.id);
    if (state && !state.available) {
      const alternatives = SERVICES.filter(
        (s) => s.id !== requested.id && availability.get(s.id)?.available !== false,
      );
      log("info", "service_request", {
        outcome: "service_unavailable",
        service_id: requested.id,
        latency_ms: Date.now() - started,
      });
      return respond(
        c,
        {
          ok: false,
          status: "service_unavailable",
          service: { id: requested.id, name: requested.name },
          errors: result.ok ? [] : result.errors,
          alternatives: alternatives.map(publicService),
          message_for_customer: unavailableMessage(requested, state.reason, alternatives),
        },
        409,
      );
    }
  }

  if (!result.ok) {
    log("info", "service_request", {
      outcome: "invalid",
      errors: result.errors.map((e) => `${e.field}:${e.code}`),
      latency_ms: Date.now() - started,
    });
    return invalid(c, result.errors);
  }
  const value = result.value;

  const idemKey = c.req.header("Idempotency-Key")?.trim();
  if (idemKey !== undefined) {
    if (!/^[\x21-\x7e]{1,255}$/.test(idemKey)) {
      return invalid(c, [
        {
          field: "idempotency_key",
          code: "invalid_format",
          message: "The Idempotency-Key header must be 1-255 visible ASCII characters.",
        },
      ]);
    }
    if ((await checkIdempotencyKey(c.env, idemKey, await bodyHash(value), now)) === "conflict") {
      log("warn", "service_request", {
        outcome: "conflict",
        idempotency_key_reused: true,
        latency_ms: Date.now() - started,
      });
      return respond(
        c,
        {
          ok: false,
          status: "conflict",
          errors: [
            {
              field: "idempotency_key",
              code: "key_reused",
              message: "This Idempotency-Key was already used with a different request body.",
            },
          ],
          message_for_customer:
            "This request conflicts with an earlier one sent under the same key, so nothing new was saved. Please check the details and send it again.",
        },
        409,
      );
    }
  }

  const stored = await storeRequest(c.env, value, now, settings(c.env).leaseMs);
  const fields = { service_id: value.service_id, phone: maskPhone(value.phone_e164) };

  if (stored.kind === "duplicate") {
    const view = requestView(stored.row);
    log("info", "service_request", {
      outcome: "duplicate",
      dedupe_hit: true,
      request_id: stored.row.id,
      delivery: view.delivery,
      differences: stored.differences,
      ...fields,
      latency_ms: Date.now() - started,
    });
    return respond(
      c,
      {
        ok: true,
        status: "duplicate",
        ...view,
        differences: stored.differences,
        message_for_customer: duplicateMessage(stored.row, stored.differences, now),
      },
      200,
    );
  }

  const delivery = await deliverInline(c.env, stored.row, stored.leaseOwner);
  const state =
    delivery.status === "delivered" ? "delivered" : delivery.status === "queued" ? "pending" : "dead_letter";
  const view = { ...requestView(stored.row), delivery: deliveryOf(state) };
  const queued = delivery.status === "queued";
  log("info", "service_request", {
    outcome: queued ? "queued" : "created",
    dedupe_hit: false,
    request_id: stored.row.id,
    delivery: view.delivery,
    ...fields,
    latency_ms: Date.now() - started,
  });
  return respond(
    c,
    {
      ok: true,
      status: queued ? "queued" : "created",
      ...view,
      message_for_customer: createdMessage(stored.row, view.delivery, now),
    },
    queued ? 202 : 201,
  );
});

app.get("/v1/service-requests/:id", async (c) => {
  const id = c.req.param("id").trim().toUpperCase();
  const row = REQUEST_ID_PATTERN.test(id) ? await getRequest(c.env, id) : null;
  if (!row) {
    return respond(
      c,
      {
        ok: false,
        status: "not_found",
        errors: [
          { field: "request_id", code: "not_found", message: `No request found with reference ${id}.` },
        ],
        message_for_customer: `I could not find a request with reference ${id}. Please check the reference.`,
      },
      404,
    );
  }
  const view = requestView(row);
  return respond(
    c,
    {
      ok: true,
      status: "found",
      ...view,
      message_for_customer: createdMessage(row, view.delivery),
    },
    200,
  );
});

app.route("/ops", opsRoutes);

app.notFound((c) => c.json({ ok: false, status: "error", message: "Not found" }, 404));

app.onError((err, c) => {
  log("error", "unhandled_error", { path: c.req.path, error: err.message });
  return c.json({ ok: false, status: "error", message_for_customer: ERROR_MESSAGE } satisfies Envelope, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      (async () => {
        await drainOutbox(env, { trigger: "cron", ignoreSchedule: false, ignoreBreaker: false });
        await purgeIdempotencyKeys(env);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
