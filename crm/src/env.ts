export interface Env {
  DB: D1Database;
  /** Key the gateway sends in X-Api-Key. */
  CRM_API_KEY: string;
  /** Token for /admin/* (fault injection). */
  ADMIN_TOKEN: string;
}

export const FAULT_MODES = ["ok", "down", "slow", "flaky", "rate_limited"] as const;
export type FaultMode = (typeof FAULT_MODES)[number];

/** Service codes this CRM knows. They differ from the gateway's ids on purpose: the gateway maps them. */
export const SERVICE_CODES = ["AC-MAINT", "AC-REPAIR", "CLN-DEEP", "PLB-REPAIR", "ELC-REPAIR"] as const;
