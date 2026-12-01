import type { Env } from "./env";
import { newRequestId, sha256Hex } from "./util";
import type { ValidRequest } from "./validate";

export type DeliveryStatus = "pending" | "delivered" | "dead_letter";

export interface RequestRow {
  id: string;
  dedupe_key: string;
  service_id: string;
  customer_name: string;
  phone_e164: string;
  email: string | null;
  area: string | null;
  notes: string | null;
  conversation_id: string | null;
  slot_date: string;
  slot_time: string;
  slot_start_utc: string;
  delivery_status: DeliveryStatus;
  crm_lead_id: string | null;
  attempts: number;
  retry_round: number;
  needs_lookup: number;
  next_attempt_at: number | null;
  outbox_since: number;
  lease_owner: string | null;
  lease_until: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
  duplicate_hits: number;
  last_duplicate_at: number | null;
}

export type StoreOutcome =
  | { kind: "created"; row: RequestRow; leaseOwner: string }
  | { kind: "duplicate"; row: RequestRow; differences: string[] };

/** Natural key of a request: same service, same phone, same start time = same request. */
export function dedupeKey(v: ValidRequest): Promise<string> {
  return sha256Hex(`${v.service_id}|${v.phone_e164}|${new Date(v.slot_start_utc_ms).toISOString()}`);
}

/** Hash of the normalised request, so "050 123 4567" and "+971501234567" count as the same body. */
export function bodyHash(v: ValidRequest): Promise<string> {
  return sha256Hex(JSON.stringify(v));
}

/**
 * Records an Idempotency-Key, or checks it against the body it was first used with.
 * A key reused with the same body is fine: the natural key then answers "duplicate".
 */
export async function checkIdempotencyKey(
  env: Env,
  key: string,
  hash: string,
  now: number,
): Promise<"ok" | "conflict"> {
  await env.DB.prepare(
    "INSERT INTO idempotency_keys (key, body_hash, created_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING",
  )
    .bind(key, hash, now)
    .run();
  const row = await env.DB.prepare("SELECT body_hash FROM idempotency_keys WHERE key = ?")
    .bind(key)
    .first<{ body_hash: string }>();
  return row?.body_hash === hash ? "ok" : "conflict";
}

/**
 * Stores the request exactly once. The UNIQUE dedupe_key makes this safe under concurrency:
 * of N identical parallel inserts one returns a row, the others get nothing back and load the original.
 * The new row is born leased to the caller, so the cron cannot pick it up while the inline attempt runs.
 */
export async function storeRequest(
  env: Env,
  v: ValidRequest,
  now: number,
  leaseMs: number,
): Promise<StoreOutcome> {
  const key = await dedupeKey(v);
  const leaseOwner = crypto.randomUUID();
  for (let i = 0; i < 5; i++) {
    const id = newRequestId();
    try {
      const inserted = await env.DB.prepare(
        `INSERT INTO requests (id, dedupe_key, service_id, customer_name, phone_e164, email, area, notes,
           conversation_id, slot_date, slot_time, slot_start_utc, delivery_status, next_attempt_at, outbox_since,
           lease_owner, lease_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
         ON CONFLICT (dedupe_key) DO NOTHING
         RETURNING *`,
      )
        .bind(
          id,
          key,
          v.service_id,
          v.customer_name,
          v.phone_e164,
          v.email,
          v.area,
          v.notes,
          v.conversation_id,
          v.slot_date,
          v.slot_time,
          new Date(v.slot_start_utc_ms).toISOString(),
          now,
          now,
          leaseOwner,
          now + leaseMs,
          now,
          now,
        )
        .first<RequestRow>();
      if (inserted) return { kind: "created", row: inserted, leaseOwner };
      // Count the dedupe hit on the original and load it in one statement.
      const original = await env.DB.prepare(
        "UPDATE requests SET duplicate_hits = duplicate_hits + 1, last_duplicate_at = ? WHERE dedupe_key = ? RETURNING *",
      )
        .bind(now, key)
        .first<RequestRow>();
      if (original) return { kind: "duplicate", row: original, differences: differences(original, v) };
    } catch (err) {
      // A random id collided with an existing one: draw another.
      if (/UNIQUE constraint failed: requests\.id/.test(String(err))) continue;
      throw err;
    }
  }
  throw new Error("Could not store the request after 5 tries");
}

/** Fields where a duplicate differs from the stored original (the original is kept). */
function differences(original: RequestRow, v: ValidRequest): string[] {
  const norm = (s: string | null) => (s ?? "").trim().toLowerCase();
  const pairs: [string, string | null, string | null][] = [
    ["customer_name", original.customer_name, v.customer_name],
    ["email", original.email, v.email],
    ["area", original.area, v.area],
    ["notes", original.notes, v.notes],
  ];
  return pairs.filter(([, a, b]) => norm(a) !== norm(b)).map(([field]) => field);
}

export function getRequest(env: Env, id: string): Promise<RequestRow | null> {
  return env.DB.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first<RequestRow>();
}

export interface ServiceAvailability {
  id: string;
  available: boolean;
  reason: string | null;
}

export async function serviceAvailability(env: Env): Promise<Map<string, ServiceAvailability>> {
  const { results } = await env.DB.prepare("SELECT id, available, reason FROM services").all<{
    id: string;
    available: number;
    reason: string | null;
  }>();
  return new Map(results.map((r) => [r.id, { id: r.id, available: r.available === 1, reason: r.reason }]));
}
