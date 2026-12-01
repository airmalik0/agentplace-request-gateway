import { env, exports } from "cloudflare:workers";
import { toDubai } from "../gateway/src/time";

export const GATEWAY_KEY = "test-gateway-key";
export const OPS_TOKEN = "test-ops-token";
const ADMIN_TOKEN = "test-admin-token";
const CRM_KEY = "test-crm-key";

export interface ApiResult<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: Headers;
}

// biome-ignore lint/suspicious/noExplicitAny: test responses are inspected loosely
export type Json = Record<string, any>;

async function toResult(res: Response): Promise<ApiResult<Json>> {
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {}, headers: res.headers };
}

export async function gateway(
  path: string,
  init: RequestInit & { token?: string | null } = {},
): Promise<ApiResult<Json>> {
  const headers = new Headers(init.headers);
  const token = init.token === undefined ? GATEWAY_KEY : init.token;
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body) headers.set("Content-Type", "application/json");
  return toResult(
    await exports.default.fetch(new Request(`http://gateway.test${path}`, { ...init, headers })),
  );
}

export function submit(body: unknown, headers: Record<string, string> = {}) {
  return gateway("/v1/service-requests", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  });
}

export function ops(path: string, init: RequestInit = {}) {
  return gateway(`/ops${path}`, { ...init, token: OPS_TOKEN });
}

/** A valid UAE mobile number that no other test uses, so tests never dedupe against each other. */
export function uniquePhone(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
  return `+97150${String(n % 10_000_000).padStart(7, "0")}`;
}

/** Dubai-local date N days from now. */
export function dubaiDate(daysAhead: number): string {
  return toDubai(Date.now() + daysAhead * 24 * 60 * 60 * 1000).date;
}

export function validBody(overrides: Record<string, unknown> = {}): Json {
  return {
    service_id: "ac_repair",
    customer_name: "Aisha Khan",
    phone: uniquePhone(),
    email: "aisha@example.com",
    preferred_date: dubaiDate(2),
    preferred_time: "10:30",
    area: "Dubai Marina",
    notes: "Bedroom AC is leaking water",
    conversation_id: `conv-${crypto.randomUUID()}`,
    ...overrides,
  };
}

/** UAE local format of a +97150XXXXXXX number: "050 XXX XXXX". */
export function localFormat(e164: string): string {
  const national = `0${e164.slice(4)}`;
  return `${national.slice(0, 3)} ${national.slice(3, 6)} ${national.slice(6)}`;
}

export async function setFault(
  mode: "ok" | "down" | "slow" | "flaky" | "rate_limited",
  extra: { ttl_seconds?: number; delay_ms?: number; retry_after_seconds?: number } = {},
) {
  const res = await env.CRM.fetch("http://crm/admin/fault", {
    method: "POST",
    headers: { "X-Admin-Token": ADMIN_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ mode, ...extra }),
  });
  if (!res.ok) throw new Error(`setFault failed: ${res.status} ${await res.text()}`);
}

/** Leads the CRM holds for a gateway request id, read through the CRM's own API. */
export async function crmLeads(externalRef: string): Promise<Json[]> {
  // Read the CRM database directly so the check works whatever fault mode the CRM is in.
  const { results } = await env.CRM_DB.prepare("SELECT id, external_ref FROM leads WHERE external_ref = ?")
    .bind(externalRef)
    .all();
  return results as Json[];
}

export async function crmApi(path: string, init: RequestInit = {}, key = CRM_KEY) {
  const headers = new Headers(init.headers);
  if (key) headers.set("X-Api-Key", key);
  if (init.body) headers.set("Content-Type", "application/json");
  return toResult(await env.CRM.fetch(`http://crm${path}`, { ...init, headers }));
}

export async function row(id: string): Promise<Json> {
  const r = await env.DB.prepare("SELECT * FROM requests WHERE id = ?").bind(id).first();
  if (!r) throw new Error(`no request ${id}`);
  return r as Json;
}

export async function attempts(id: string): Promise<Json[]> {
  const { results } = await env.DB.prepare("SELECT * FROM delivery_attempts WHERE request_id = ? ORDER BY id")
    .bind(id)
    .all();
  return results as Json[];
}

/** Clean slate for shared state: CRM healthy, breaker closed, every service available, queue empty. */
export async function resetState() {
  await setFault("ok");
  await env.DB.batch([
    env.DB.prepare("UPDATE breaker SET consecutive_failures = 0, open_until = 0 WHERE id = 1"),
    env.DB.prepare("UPDATE services SET available = 1, reason = NULL"),
    // Older tests may leave queued rows; park them so drains in this test only see their own rows.
    env.DB.prepare("UPDATE requests SET delivery_status = 'delivered' WHERE delivery_status = 'pending'"),
  ]);
}
