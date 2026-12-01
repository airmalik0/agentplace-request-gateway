import { execFileSync } from "node:child_process";
import type { ExpectedState } from "./scenarios.ts";

export const GATEWAY_URL = process.env.GATEWAY_URL ?? "https://palmline-gateway.airmalik.workers.dev";
export const CRM_URL = process.env.CRM_URL ?? "https://palmline-crm.airmalik.workers.dev";

/** A secret from the environment, else from the macOS keychain (as scripts/e2e-live.sh does). Never logged. */
export function secret(envName: string, service: string, account: string): string {
  const fromEnv = process.env[envName];
  if (fromEnv) return fromEnv;
  try {
    return execFileSync("security", ["find-generic-password", "-s", service, "-a", account, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error(`${envName} is not set and not in the keychain (${service}/${account})`);
  }
}

/** One request as the ops API shows it (phone masked). */
export interface OpsRequest {
  request_id: string;
  service_id: string;
  slot: string;
  delivery_status: "pending" | "delivered" | "dead_letter";
  crm_lead_id: string | null;
  created_at: string;
  duplicate_hits: number;
}

export class GatewayOps {
  private readonly token: string;
  private readonly base: string;

  constructor(token = secret("OPS_TOKEN", "palmline-gateway", "ops-token"), base = GATEWAY_URL) {
    this.token = token;
    this.base = base;
  }

  private async call(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.base}/ops${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`ops ${path}: HTTP ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
    return body;
  }

  async requestsByPhone(phone: string): Promise<OpsRequest[]> {
    const body = await this.call(`/requests?phone=${encodeURIComponent(phone)}&limit=200`);
    return body.requests as OpsRequest[];
  }

  async request(id: string): Promise<OpsRequest | null> {
    try {
      return (await this.call(`/requests/${encodeURIComponent(id)}`)).request as OpsRequest;
    } catch {
      return null;
    }
  }

  async setService(id: string, available: boolean): Promise<void> {
    await this.call(`/services/${id}`, {
      method: "PUT",
      // The reason is read out to customers, so it has to sound real.
      body: JSON.stringify(available ? { available } : { available, reason: "no technicians free today" }),
    });
  }
}

export class Crm {
  private readonly apiKey: string;
  private readonly adminToken: string;
  private readonly base: string;

  constructor(
    apiKey = secret("CRM_API_KEY", "palmline-crm", "api-key"),
    adminToken = secret("CRM_ADMIN_TOKEN", "palmline-crm", "admin-token"),
    base = CRM_URL,
  ) {
    this.apiKey = apiKey;
    this.adminToken = adminToken;
    this.base = base;
  }

  async leadsFor(externalRef: string): Promise<number> {
    const res = await fetch(`${this.base}/api/leads?external_ref=${encodeURIComponent(externalRef)}`, {
      headers: { "X-Api-Key": this.apiKey },
    });
    if (!res.ok) throw new Error(`CRM lookup ${externalRef}: HTTP ${res.status}`);
    return ((await res.json()) as { leads: unknown[] }).leads.length;
  }

  async setFault(mode: string, ttlSeconds = 900): Promise<void> {
    const res = await fetch(`${this.base}/admin/fault`, {
      method: "POST",
      headers: { "X-Admin-Token": this.adminToken, "Content-Type": "application/json" },
      body: JSON.stringify({ mode, ttl_seconds: ttlSeconds }),
    });
    if (!res.ok) throw new Error(`CRM fault ${mode}: HTTP ${res.status}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Pure part: what changed between two snapshots, and does it match the scenario's `state`.

export interface StateDiff {
  created: OpsRequest[];
  /** Dedupe hits during the scenario, summed over the customer's requests. */
  duplicate_hits: number;
  /** Created requests still waiting for the CRM when the scenario ended. */
  queued: number;
}

export function diffState(before: OpsRequest[], after: OpsRequest[]): StateDiff {
  const old = new Map(before.map((r) => [r.request_id, r]));
  const created = after.filter((r) => !old.has(r.request_id));
  let duplicateHits = 0;
  for (const r of after) duplicateHits += r.duplicate_hits - (old.get(r.request_id)?.duplicate_hits ?? 0);
  return {
    created,
    duplicate_hits: duplicateHits,
    queued: created.filter((r) => r.delivery_status === "pending").length,
  };
}

export interface StateCheck {
  pass: boolean;
  expected: ExpectedState;
  created: {
    request_id: string;
    service_id: string;
    slot: string;
    delivery_status: string;
    crm_leads?: number;
  }[];
  duplicate_hits: number;
  queued: number;
  problems: string[];
}

/** Compares a diff with the expected state. `crmLeads` is the CRM lead count per created request id. */
export function checkState(
  expected: ExpectedState,
  diff: StateDiff,
  crmLeads: Record<string, number | undefined> = {},
): StateCheck {
  const problems: string[] = [];
  const n = diff.created.length;
  if (expected.created !== undefined && n !== expected.created) {
    problems.push(`created ${n} request(s), expected ${expected.created}`);
  }
  if (expected.created_at_least !== undefined && n < expected.created_at_least) {
    problems.push(`created ${n} request(s), expected at least ${expected.created_at_least}`);
  }
  if (expected.duplicate === true && diff.duplicate_hits < 1) {
    problems.push("expected the gateway to answer duplicate, it did not");
  }
  if (expected.duplicate === false && diff.duplicate_hits > 0) {
    problems.push(`unexpected duplicate hit(s): ${diff.duplicate_hits}`);
  }
  if (expected.queued !== undefined && diff.queued !== expected.queued) {
    problems.push(`queued ${diff.queued} request(s), expected ${expected.queued}`);
  }
  for (const r of diff.created) {
    const leads = crmLeads[r.request_id];
    if (r.delivery_status === "delivered" && leads !== undefined && leads !== 1) {
      problems.push(`${r.request_id} has ${leads} CRM leads, expected exactly 1`);
    }
  }
  return {
    pass: problems.length === 0,
    expected,
    created: diff.created.map((r) => ({
      request_id: r.request_id,
      service_id: r.service_id,
      slot: r.slot,
      delivery_status: r.delivery_status,
      crm_leads: crmLeads[r.request_id],
    })),
    duplicate_hits: diff.duplicate_hits,
    queued: diff.queued,
    problems,
  };
}

/** Short text of the state check for the judge prompt. */
export function describeState(check: StateCheck): string {
  const lines = check.created.map(
    (r) => `- created ${r.request_id}: ${r.service_id} at ${r.slot} (Dubai), delivery ${r.delivery_status}`,
  );
  if (lines.length === 0) lines.push("- no request was created");
  if (check.duplicate_hits > 0) {
    lines.push(
      `- the gateway answered "duplicate" ${check.duplicate_hits} time(s) (an existing request was found)`,
    );
  }
  return lines.join("\n");
}
