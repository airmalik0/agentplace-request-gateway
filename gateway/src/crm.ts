import { getService } from "./catalog";
import type { Env } from "./env";
import type { RequestRow } from "./requests";
import { slotIso } from "./time";

/** Lead in the CRM's own shape (it differs from the gateway API on purpose, like a real integration). */
export interface CrmLead {
  external_ref: string;
  service_code: string;
  contact: { name: string; phone: string; email: string | null };
  requested_start: string;
  area: string | null;
  notes: string | null;
  source: string;
}

export type CrmResult =
  /** Lead exists in the CRM (just created, or found by lookup). */
  | { kind: "ok"; leadId: string; httpStatus: number }
  /** Lookup only: the CRM has no lead for this reference. */
  | { kind: "not_found"; httpStatus: number }
  /** 4xx other than 408/429: our payload or credentials are wrong; retrying will not help. */
  | { kind: "rejected"; httpStatus: number; error: string }
  /** 429: definitely not processed; wait at least retryAfterMs. */
  | { kind: "rate_limited"; httpStatus: number; retryAfterMs: number | null; error: string }
  /** Timeout, network error, 408 or 5xx: the CRM may or may not have processed the call. */
  | { kind: "ambiguous"; httpStatus: number | null; error: string };

export function toCrmLead(row: RequestRow): CrmLead {
  const notes = [row.notes, row.conversation_id ? `Agentplace conversation: ${row.conversation_id}` : null]
    .filter(Boolean)
    .join("\n");
  return {
    external_ref: row.id,
    service_code: getService(row.service_id).crm_code,
    contact: { name: row.customer_name, phone: row.phone_e164, email: row.email },
    requested_start: slotIso({ date: row.slot_date, time: row.slot_time }),
    area: row.area,
    notes: notes || null,
    source: "agentplace",
  };
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

async function call(env: Env, path: string, init: RequestInit, timeoutMs: number) {
  const url = new URL(path, env.CRM_BASE_URL);
  const request = new Request(url, {
    ...init,
    headers: { "X-Api-Key": env.CRM_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  // Tests bind the real CRM worker as a service; deployed, this is a normal HTTPS call.
  const response = env.CRM ? await env.CRM.fetch(request) : await fetch(request);
  const text = await response.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { response, json };
}

function classifyFailure(response: Response, json: unknown): CrmResult {
  const status = response.status;
  const detail = (json as { error?: string } | undefined)?.error ?? response.statusText ?? "error";
  const error = `HTTP ${status} ${detail}`.trim();
  if (status === 429) {
    return {
      kind: "rate_limited",
      httpStatus: status,
      retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")),
      error,
    };
  }
  if (status === 408 || status >= 500) return { kind: "ambiguous", httpStatus: status, error };
  return { kind: "rejected", httpStatus: status, error: summarize(error, json) };
}

function summarize(error: string, json: unknown): string {
  const details = (json as { details?: { path: string; message: string }[] } | undefined)?.details;
  if (!Array.isArray(details) || details.length === 0) return error;
  return `${error}: ${details.map((d) => `${d.path} ${d.message}`).join("; ")}`.slice(0, 500);
}

function networkFailure(err: unknown): CrmResult {
  const e = err as Error;
  const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
  return { kind: "ambiguous", httpStatus: null, error: timedOut ? "timeout" : `network: ${e?.message ?? e}` };
}

export async function createLead(env: Env, lead: CrmLead, timeoutMs: number): Promise<CrmResult> {
  try {
    const { response, json } = await call(
      env,
      "/api/leads",
      { method: "POST", body: JSON.stringify(lead) },
      timeoutMs,
    );
    if (response.ok) {
      const id = (json as { id?: unknown } | undefined)?.id;
      if (typeof id === "string" && id) return { kind: "ok", leadId: id, httpStatus: response.status };
      // 2xx without a lead id: the lead may exist, so treat it like a lost answer.
      return { kind: "ambiguous", httpStatus: response.status, error: "2xx without lead id" };
    }
    return classifyFailure(response, json);
  } catch (err) {
    return networkFailure(err);
  }
}

export async function findLeadByRef(env: Env, externalRef: string, timeoutMs: number): Promise<CrmResult> {
  try {
    const query = `/api/leads?external_ref=${encodeURIComponent(externalRef)}`;
    const { response, json } = await call(env, query, { method: "GET" }, timeoutMs);
    if (response.ok) {
      const leads = (json as { leads?: { id?: unknown }[] } | undefined)?.leads;
      if (!Array.isArray(leads))
        return { kind: "ambiguous", httpStatus: response.status, error: "malformed lookup" };
      const first = leads.find((l) => typeof l.id === "string");
      return first
        ? { kind: "ok", leadId: first.id as string, httpStatus: response.status }
        : { kind: "not_found", httpStatus: response.status };
    }
    return classifyFailure(response, json);
  } catch (err) {
    return networkFailure(err);
  }
}
