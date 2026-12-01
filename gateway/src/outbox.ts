import { breakerAllows, recordCrmFailure, recordCrmSuccess } from "./breaker";
import { createLead, findLeadByRef, toCrmLead } from "./crm";
import { type Env, type Settings, settings } from "./env";
import type { RequestRow } from "./requests";
import { iso, jitter, log, maskPhone, sleep } from "./util";

/**
 * Delivery of stored requests to the CRM (transactional outbox).
 *
 * Invariants:
 * - Only the holder of a row's lease talks to the CRM about that row (conditional UPDATE on lease_owner).
 * - Before every create call the row is marked needs_lookup=1. If the answer is lost (timeout, 5xx, crash),
 *   the next attempt looks the lead up by external_ref first and never posts it a second time.
 */
export type Trigger = "inline" | "cron" | "ops";

export type DeliveryResult =
  | { status: "delivered"; leadId: string }
  | { status: "dead_letter"; error: string }
  | { status: "queued"; error: string; nextAttemptAt: number | null };

type Step = DeliveryResult | { status: "retry"; error: string; retryAfterMs: number | null };

interface Ctx {
  env: Env;
  s: Settings;
  row: RequestRow;
  owner: string;
  trigger: Trigger;
  attempts: number;
  needsLookup: boolean;
  /** Shared across a drain run to respect the per-invocation subrequest limit. */
  calls: { used: number };
}

function newCtx(env: Env, row: RequestRow, owner: string, trigger: Trigger, calls = { used: 0 }): Ctx {
  return {
    env,
    s: settings(env),
    row,
    owner,
    trigger,
    attempts: row.attempts,
    needsLookup: row.needs_lookup === 1,
    calls,
  };
}

async function recordAttempt(
  ctx: Ctx,
  kind: "create" | "lookup",
  outcome: string,
  httpStatus: number | null,
  latencyMs: number,
  error: string | null,
) {
  ctx.attempts += 1;
  ctx.calls.used += 1;
  await ctx.env.DB.prepare(
    `INSERT INTO delivery_attempts (request_id, attempt_no, kind, trigger, outcome, http_status, latency_ms, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(ctx.row.id, ctx.attempts, kind, ctx.trigger, outcome, httpStatus, latencyMs, error, Date.now())
    .run();
  log(error ? "warn" : "info", "crm_call", {
    request_id: ctx.row.id,
    attempt: ctx.attempts,
    kind,
    trigger: ctx.trigger,
    outcome,
    http_status: httpStatus,
    latency_ms: latencyMs,
    error,
  });
}

/** One delivery attempt: look up first if a previous create may have landed, then create. */
async function attemptOnce(ctx: Ctx, timeoutMs: number): Promise<Step> {
  const { env, row } = ctx;
  if (ctx.needsLookup) {
    const t0 = Date.now();
    const found = await findLeadByRef(env, row.id, timeoutMs);
    const error = "error" in found ? found.error : null;
    await recordAttempt(
      ctx,
      "lookup",
      found.kind === "ok" ? "found" : found.kind,
      found.httpStatus,
      Date.now() - t0,
      error,
    );
    if (found.kind === "ok") {
      await recordCrmSuccess(env);
      return finishDelivered(ctx, found.leadId, "lookup");
    }
    if (found.kind === "rejected") return finishDeadLetter(ctx, `lookup ${found.error}`);
    if (found.kind !== "not_found") {
      await recordCrmFailure(env);
      return {
        status: "retry",
        error: found.error,
        retryAfterMs: found.kind === "rate_limited" ? found.retryAfterMs : null,
      };
    }
    await recordCrmSuccess(env);
    ctx.needsLookup = false;
  }

  // Write-ahead marker: from here on, any lost answer means "look up before posting again".
  const marked = await env.DB.prepare(
    "UPDATE requests SET needs_lookup = 1, updated_at = ? WHERE id = ? AND lease_owner = ?",
  )
    .bind(Date.now(), row.id, ctx.owner)
    .run();
  if (marked.meta.changes !== 1) return { status: "queued", error: "lease lost", nextAttemptAt: null };
  ctx.needsLookup = true;

  const t0 = Date.now();
  const created = await createLead(env, toCrmLead(row), timeoutMs);
  const error = "error" in created ? created.error : null;
  await recordAttempt(
    ctx,
    "create",
    created.kind === "ok" ? "created" : created.kind,
    created.httpStatus,
    Date.now() - t0,
    error,
  );
  switch (created.kind) {
    case "ok":
      await recordCrmSuccess(env);
      return finishDelivered(ctx, created.leadId, "create");
    case "rejected":
      return finishDeadLetter(ctx, created.error);
    case "rate_limited":
      ctx.needsLookup = false; // a 429 is a clear "not processed"
      await recordCrmFailure(env);
      return { status: "retry", error: created.error, retryAfterMs: created.retryAfterMs };
    default:
      await recordCrmFailure(env);
      return { status: "retry", error: error ?? "ambiguous", retryAfterMs: null };
  }
}

async function finishDelivered(ctx: Ctx, leadId: string, via: "create" | "lookup"): Promise<DeliveryResult> {
  const now = Date.now();
  await ctx.env.DB.prepare(
    `UPDATE requests SET delivery_status = 'delivered', crm_lead_id = ?, delivered_at = ?, attempts = ?, needs_lookup = 0,
       next_attempt_at = NULL, last_error = NULL, lease_owner = NULL, lease_until = NULL, updated_at = ?
     WHERE id = ? AND lease_owner = ?`,
  )
    .bind(leadId, now, ctx.attempts, now, ctx.row.id, ctx.owner)
    .run();
  log("info", "delivered", {
    request_id: ctx.row.id,
    crm_lead_id: leadId,
    via,
    trigger: ctx.trigger,
    attempts: ctx.attempts,
    age_ms: now - ctx.row.created_at,
  });
  return { status: "delivered", leadId };
}

async function finishDeadLetter(ctx: Ctx, error: string): Promise<DeliveryResult> {
  const now = Date.now();
  await ctx.env.DB.prepare(
    `UPDATE requests SET delivery_status = 'dead_letter', last_error = ?, attempts = ?, needs_lookup = ?,
       next_attempt_at = NULL, lease_owner = NULL, lease_until = NULL, updated_at = ?
     WHERE id = ? AND lease_owner = ?`,
  )
    .bind(error, ctx.attempts, ctx.needsLookup ? 1 : 0, now, ctx.row.id, ctx.owner)
    .run();
  log("error", "dead_letter", {
    request_id: ctx.row.id,
    service_id: ctx.row.service_id,
    phone: maskPhone(ctx.row.phone_e164),
    attempts: ctx.attempts,
    error,
  });
  return { status: "dead_letter", error };
}

/** Puts the row back in the queue with the next backoff step, or gives up after 24 h. */
async function scheduleRetry(
  ctx: Ctx,
  error: string,
  retryAfterMs: number | null,
  countRound = true,
): Promise<DeliveryResult> {
  const now = Date.now();
  const { retryScheduleMs, maxRetryWindowMs } = ctx.s;
  const round = countRound ? ctx.row.retry_round + 1 : ctx.row.retry_round;
  const base = retryScheduleMs[Math.min(Math.max(round, 1), retryScheduleMs.length) - 1] ?? 60_000;
  const delay = Math.max(jitter(base), retryAfterMs ?? 0);
  const next = now + delay;
  if (next > ctx.row.outbox_since + maxRetryWindowMs) {
    return finishDeadLetter(ctx, `gave up after 24 h; last error: ${error}`);
  }
  await ctx.env.DB.prepare(
    `UPDATE requests SET retry_round = ?, next_attempt_at = ?, last_error = ?, attempts = ?, needs_lookup = ?,
       lease_owner = NULL, lease_until = NULL, updated_at = ?
     WHERE id = ? AND lease_owner = ?`,
  )
    .bind(round, next, error, ctx.attempts, ctx.needsLookup ? 1 : 0, now, ctx.row.id, ctx.owner)
    .run();
  log("warn", "delivery_queued", {
    request_id: ctx.row.id,
    trigger: ctx.trigger,
    retry_round: round,
    next_attempt_at: iso(next),
    error,
  });
  return { status: "queued", error, nextAttemptAt: next };
}

/**
 * Delivery inside the API request: at most 2 attempts within an 8 s budget, so the agent gets an answer fast.
 * Anything not delivered by then stays queued for the cron.
 */
export async function deliverInline(env: Env, row: RequestRow, owner: string): Promise<DeliveryResult> {
  const ctx = newCtx(env, row, owner, "inline");
  const deadline = Date.now() + ctx.s.inlineBudgetMs;
  try {
    let last: { error: string; retryAfterMs: number | null } | null = null;
    for (let i = 0; i < ctx.s.inlineAttempts; i++) {
      const remaining = deadline - Date.now();
      if (remaining < 500) break;
      if (!(await breakerAllows(env))) {
        if (!last) return scheduleRetry(ctx, "circuit breaker open: inline delivery skipped", null, false);
        break;
      }
      const step = await attemptOnce(ctx, Math.min(ctx.s.crmTimeoutMs, remaining));
      if (step.status !== "retry") return step;
      last = step;
      const pause = 200 + Math.random() * 400;
      const left = deadline - Date.now() - pause;
      if (i + 1 >= ctx.s.inlineAttempts || left < 500 || (step.retryAfterMs ?? 0) > left) break;
      await sleep(pause);
    }
    return scheduleRetry(ctx, last?.error ?? "inline budget exhausted", last?.retryAfterMs ?? null);
  } catch (err) {
    // The row stays pending; its lease expires and the cron picks it up (with a lookup first).
    log("error", "inline_delivery_error", { request_id: row.id, error: String(err) });
    return { status: "queued", error: "internal error during delivery", nextAttemptAt: null };
  }
}

async function acquireLease(env: Env, id: string, owner: string, now: number, ignoreSchedule: boolean) {
  return env.DB.prepare(
    `UPDATE requests SET lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id = ? AND delivery_status = 'pending' AND (lease_until IS NULL OR lease_until < ?)
       AND (? = 1 OR next_attempt_at <= ?)
     RETURNING *`,
  )
    .bind(owner, now + settings(env).leaseMs, now, id, now, ignoreSchedule ? 1 : 0, now)
    .first<RequestRow>();
}

export interface DrainSummary {
  picked: number;
  delivered: number;
  queued: number;
  dead_lettered: number;
  skipped: number;
  crm_calls: number;
}

/**
 * Drains due outbox rows (cron every minute, or POST /ops/outbox/drain).
 * The ops drain ignores the schedule and the breaker: an operator asked for it explicitly.
 */
export async function drainOutbox(
  env: Env,
  opts: { trigger: "cron" | "ops"; ignoreSchedule: boolean; ignoreBreaker: boolean },
): Promise<DrainSummary> {
  const s = settings(env);
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT id FROM requests
     WHERE delivery_status = 'pending' AND (lease_until IS NULL OR lease_until < ?) AND (? = 1 OR next_attempt_at <= ?)
     ORDER BY next_attempt_at LIMIT ?`,
  )
    .bind(now, opts.ignoreSchedule ? 1 : 0, now, s.drainBatch)
    .all<{ id: string }>();

  const summary: DrainSummary = {
    picked: results.length,
    delivered: 0,
    queued: 0,
    dead_lettered: 0,
    skipped: 0,
    crm_calls: 0,
  };
  const calls = { used: 0 };
  const queue = results.map((r) => r.id);

  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      if (calls.used + 2 > s.drainCallBudget || (!opts.ignoreBreaker && !(await breakerAllows(env)))) {
        summary.skipped += 1;
        continue;
      }
      const owner = crypto.randomUUID();
      const row = await acquireLease(env, id, owner, Date.now(), opts.ignoreSchedule);
      if (!row) {
        summary.skipped += 1; // someone else holds it, or it was delivered meanwhile
        continue;
      }
      const ctx = newCtx(env, row, owner, opts.trigger, calls);
      try {
        let step = await attemptOnce(ctx, s.crmTimeoutMs);
        if (step.status === "retry") step = await scheduleRetry(ctx, step.error, step.retryAfterMs);
        if (step.status === "delivered") summary.delivered += 1;
        else if (step.status === "dead_letter") summary.dead_lettered += 1;
        else summary.queued += 1;
      } catch (err) {
        summary.queued += 1;
        log("error", "drain_row_error", { request_id: id, error: String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(s.drainConcurrency, queue.length) }, worker));
  summary.crm_calls = calls.used;
  if (summary.picked > 0) log("info", "outbox_drain", { trigger: opts.trigger, ...summary });
  return summary;
}

/** Ops: put a dead letter back in the queue and try it right away. */
export async function requeueDeadLetter(env: Env, id: string): Promise<DeliveryResult | null> {
  const now = Date.now();
  const owner = crypto.randomUUID();
  const row = await env.DB.prepare(
    `UPDATE requests SET delivery_status = 'pending', retry_round = 0, next_attempt_at = ?, outbox_since = ?,
       needs_lookup = 1, last_error = NULL, lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id = ? AND delivery_status = 'dead_letter'
     RETURNING *`,
  )
    .bind(now, now, owner, now + settings(env).leaseMs, now, id)
    .first<RequestRow>();
  if (!row) return null;
  log("info", "requeued", { request_id: id });
  const ctx = newCtx(env, row, owner, "ops");
  const step = await attemptOnce(ctx, ctx.s.crmTimeoutMs);
  return step.status === "retry" ? scheduleRetry(ctx, step.error, step.retryAfterMs) : step;
}

export async function purgeIdempotencyKeys(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare("DELETE FROM idempotency_keys WHERE created_at < ?")
    .bind(now - 24 * 60 * 60 * 1000)
    .run();
}
