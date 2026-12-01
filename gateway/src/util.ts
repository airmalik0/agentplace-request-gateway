const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Customer-facing reference: PL- plus 6 Crockford base32 characters (no I, L, O, U). */
export function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let id = "PL-";
  for (const b of bytes) id += CROCKFORD[b & 31];
  return id;
}

export const REQUEST_ID_PATTERN = /^PL-[0-9A-HJKMNP-TV-Z]{6}$/;

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison; both sides are hashed first so the length is not leaked either. */
export async function safeEqual(
  given: string | null | undefined,
  expected: string | undefined,
): Promise<boolean> {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  return match?.[1]?.trim() ?? null;
}

export function maskPhone(phone: string | null | undefined): string {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length <= 4 ? "****" : `***${digits.slice(-4)}`;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function jitter(ms: number, ratio = 0.1): number {
  return Math.round(ms * (1 - ratio + Math.random() * 2 * ratio));
}

export const iso = (epochMs: number | null | undefined) =>
  epochMs === null || epochMs === undefined ? null : new Date(epochMs).toISOString();

type Level = "info" | "warn" | "error";

/** One JSON object per line; Workers Logs indexes the fields. Never pass raw phone numbers or emails. */
export function log(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: "palmline-gateway",
    event,
    ...fields,
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
