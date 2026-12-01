import type { Env, FaultMode } from "./env";

export interface FaultState {
  mode: FaultMode;
  expires_at: string | null;
  delay_ms: number;
  retry_after_seconds: number;
}

export const DEFAULT_TTL_SECONDS = 300;
export const DEFAULT_SLOW_DELAY_MS = 10_000;
export const DEFAULT_RETRY_AFTER_SECONDS = 30;

interface FaultRow {
  mode: FaultMode;
  expires_at: number | null;
  delay_ms: number | null;
  retry_after_seconds: number | null;
}

/** Current fault mode. An expired mode reads as "ok" (auto-revert without a timer). */
export async function readFault(env: Env, now = Date.now()): Promise<FaultState> {
  const row = await env.DB.prepare(
    "SELECT mode, expires_at, delay_ms, retry_after_seconds FROM fault WHERE id = 1",
  ).first<FaultRow>();
  const active = row && row.mode !== "ok" && (row.expires_at === null || row.expires_at > now);
  if (!row || !active) {
    return {
      mode: "ok",
      expires_at: null,
      delay_ms: DEFAULT_SLOW_DELAY_MS,
      retry_after_seconds: DEFAULT_RETRY_AFTER_SECONDS,
    };
  }
  return {
    mode: row.mode,
    expires_at: row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
    delay_ms: row.delay_ms ?? DEFAULT_SLOW_DELAY_MS,
    retry_after_seconds: row.retry_after_seconds ?? DEFAULT_RETRY_AFTER_SECONDS,
  };
}

export async function writeFault(
  env: Env,
  input: { mode: FaultMode; ttl_seconds?: number; delay_ms?: number; retry_after_seconds?: number },
  now = Date.now(),
): Promise<FaultState> {
  const ttl = input.ttl_seconds ?? DEFAULT_TTL_SECONDS;
  const expiresAt = input.mode === "ok" ? null : now + ttl * 1000;
  await env.DB.prepare(
    "UPDATE fault SET mode = ?, expires_at = ?, delay_ms = ?, retry_after_seconds = ?, updated_at = ? WHERE id = 1",
  )
    .bind(input.mode, expiresAt, input.delay_ms ?? null, input.retry_after_seconds ?? null, now)
    .run();
  return readFault(env, now);
}
