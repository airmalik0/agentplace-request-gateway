export interface Env {
  DB: D1Database;
  /** Base URL of the CRM API, e.g. https://palmline-crm.airmalik.workers.dev */
  CRM_BASE_URL: string;
  /** Secret: key the CRM expects in X-Api-Key. */
  CRM_API_KEY: string;
  /** Secret: bearer token the Agentplace tool sends to /v1/*. */
  GATEWAY_API_KEY: string;
  /** Secret: bearer token for /ops/*. */
  OPS_TOKEN: string;
  /**
   * Optional service binding to the CRM worker. Only the test suite sets it, so tests exercise the real
   * CRM code; deployed, the gateway calls the CRM over public HTTPS like any external system.
   */
  CRM?: Fetcher;
  /** Optional tuning overrides (milliseconds), used by tests to keep timeouts short. */
  CRM_TIMEOUT_MS?: string;
  INLINE_BUDGET_MS?: string;
  BREAKER_OPEN_MS?: string;
}

export interface Settings {
  /** Per CRM call timeout. */
  crmTimeoutMs: number;
  /** Total time the API request may spend delivering inline before answering "queued". */
  inlineBudgetMs: number;
  /** Max delivery attempts inside the API request. */
  inlineAttempts: number;
  /** Lease on an outbox row while one worker delivers it. Must exceed the inline budget. */
  leaseMs: number;
  /** Consecutive CRM failures that open the breaker, and how long it stays open. */
  breakerThreshold: number;
  breakerOpenMs: number;
  /** Background retry schedule; the last value repeats. */
  retryScheduleMs: number[];
  /** Give up (dead letter) when the next retry would be later than this after the row entered the outbox. */
  maxRetryWindowMs: number;
  drainBatch: number;
  drainConcurrency: number;
  /** Max CRM calls per drain run (Workers limits subrequests per invocation). */
  drainCallBudget: number;
}

const MINUTE = 60_000;

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) && n > 0 ? n : fallback;
}

export function settings(env: Env): Settings {
  return {
    crmTimeoutMs: num(env.CRM_TIMEOUT_MS, 4_000),
    inlineBudgetMs: num(env.INLINE_BUDGET_MS, 8_000),
    inlineAttempts: 2,
    leaseMs: 30_000,
    breakerThreshold: 3,
    breakerOpenMs: num(env.BREAKER_OPEN_MS, 60_000),
    retryScheduleMs: [1, 2, 5, 10, 20, 30, 60].map((m) => m * MINUTE),
    maxRetryWindowMs: 24 * 60 * MINUTE,
    drainBatch: 25,
    drainConcurrency: 5,
    drainCallBudget: 40,
  };
}
