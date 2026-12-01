import { type Env, settings } from "./env";
import { iso, log } from "./util";

/**
 * Circuit breaker over CRM calls, kept in D1 so every isolate sees the same state.
 * closed -> (3 consecutive failures) -> open for 60 s -> half-open: exactly one caller gets
 * a trial call; success closes it, failure opens it again.
 */
export type BreakerState = "closed" | "open" | "half_open";

interface Row {
  consecutive_failures: number;
  open_until: number;
}

export async function breakerStatus(env: Env, now = Date.now()) {
  const row = await env.DB.prepare(
    "SELECT consecutive_failures, open_until FROM breaker WHERE id = 1",
  ).first<Row>();
  const failures = row?.consecutive_failures ?? 0;
  const openUntil = row?.open_until ?? 0;
  const { breakerThreshold } = settings(env);
  const state: BreakerState = failures < breakerThreshold ? "closed" : now < openUntil ? "open" : "half_open";
  return {
    state,
    consecutive_failures: failures,
    open_until: failures >= breakerThreshold ? iso(openUntil) : null,
  };
}

/** May we call the CRM now? In half-open state only the caller that wins the trial gets true. */
export async function breakerAllows(env: Env, now = Date.now()): Promise<boolean> {
  const { state } = await breakerStatus(env, now);
  if (state === "closed") return true;
  if (state === "open") return false;
  const { breakerThreshold, breakerOpenMs } = settings(env);
  const claim = await env.DB.prepare(
    "UPDATE breaker SET open_until = ? WHERE id = 1 AND consecutive_failures >= ? AND open_until <= ?",
  )
    .bind(now + breakerOpenMs, breakerThreshold, now)
    .run();
  const trial = claim.meta.changes === 1;
  if (trial) log("info", "breaker_half_open_trial", {});
  return trial;
}

export async function recordCrmSuccess(env: Env): Promise<void> {
  const res = await env.DB.prepare(
    "UPDATE breaker SET consecutive_failures = 0, open_until = 0 WHERE id = 1 AND consecutive_failures > 0",
  ).run();
  if (res.meta.changes === 1) log("info", "breaker_closed", {});
}

export async function recordCrmFailure(env: Env, now = Date.now()): Promise<void> {
  const { breakerThreshold, breakerOpenMs } = settings(env);
  const row = await env.DB.prepare(
    `UPDATE breaker SET
       consecutive_failures = consecutive_failures + 1,
       open_until = CASE WHEN consecutive_failures + 1 >= ? THEN ? ELSE open_until END
     WHERE id = 1 RETURNING consecutive_failures`,
  )
    .bind(breakerThreshold, now + breakerOpenMs)
    .first<{ consecutive_failures: number }>();
  if (row && row.consecutive_failures >= breakerThreshold) {
    log("warn", "breaker_open", {
      consecutive_failures: row.consecutive_failures,
      open_until: iso(now + breakerOpenMs),
    });
  }
}
