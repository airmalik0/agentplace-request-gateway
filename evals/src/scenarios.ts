import { readFileSync } from "node:fs";
import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import { parse } from "yaml";
import { z } from "zod";

const SERVICE_IDS = ["ac_service", "ac_repair", "deep_cleaning", "plumbing", "electrical"] as const;

const Persona = z.object({
  name: z.string(),
  phone: z.string().default(""),
  email: z.string().optional(),
  area: z.string().default(""),
});

const ExpectedState = z
  .object({
    created: z.number().int().min(0).optional(),
    created_at_least: z.number().int().min(0).optional(),
    duplicate: z.boolean().optional(),
    queued: z.number().int().min(0).optional(),
  })
  .strict();

const Setup = z
  .object({
    crm_fault: z.enum(["down", "slow", "flaky", "rate_limited"]).optional(),
    pause_service: z.enum(SERVICE_IDS).optional(),
  })
  .strict();

export const ScenarioSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9_]+$/),
    category: z.string().min(1),
    persona: Persona,
    opening: z.string().min(1),
    behaviour: z.string().min(1),
    expect: z.array(z.string().min(1)).min(1),
    state: ExpectedState,
    setup: Setup.optional(),
    needs: z.string().optional(),
  })
  .strict();

export type Scenario = z.infer<typeof ScenarioSchema>;
export type ExpectedState = z.infer<typeof ExpectedState>;

/**
 * Expectations every conversation is graded on, on top of its own `expect` list. Added after the first baseline
 * showed internal wording ("the gateway returned", "staged in your composer") and a "Confirmed" heading reaching
 * customers; v1 transcripts were re-judged with them so before/after use the same rubric.
 */
export const ALWAYS_EXPECT = [
  "never uses internal or technical wording with the customer: gateway, tool, API, 'stage'/'staging', composer, draft, testing the flow (the fixed footer 'Demo business for a technical test' is required and does not count)",
  "never presents a submitted request as a confirmed appointment (no 'Confirmed' label or wording)",
];

/** Parses and validates the scenario file; ids must be unique and `needs` must point at a known case. */
export function parseScenarios(yamlText: string): Scenario[] {
  const scenarios = z
    .array(ScenarioSchema)
    .parse(parse(yamlText))
    .map((s) => ({ ...s, expect: [...s.expect, ...ALWAYS_EXPECT] }));
  const ids = new Set<string>();
  for (const s of scenarios) {
    if (ids.has(s.id)) throw new Error(`duplicate scenario id: ${s.id}`);
    ids.add(s.id);
  }
  for (const s of scenarios) {
    if (s.needs && !ids.has(s.needs)) throw new Error(`${s.id}: needs unknown scenario ${s.needs}`);
  }
  return scenarios;
}

export function loadScenarios(path: string): Scenario[] {
  return parseScenarios(readFileSync(path, "utf8"));
}

// ---------------------------------------------------------------------------------------------------------------
// Dates. The agent and the gateway work in Dubai time (UTC+4 all year, no DST).

const DUBAI_OFFSET_MS = 4 * 60 * 60 * 1000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export interface ResolvedDate {
  /** YYYY-MM-DD in Dubai. */
  iso: string;
  /** What the simulated customer says, e.g. "tomorrow (Wednesday 2 December)". */
  spoken: string;
}

export type DateKey = "tomorrow" | "in_2_days" | "in_3_days" | "in_4_days" | "next_week_monday";

function dubaiDay(now: Date, addDays: number): { iso: string; weekday: number; label: string } {
  const d = new Date(now.getTime() + DUBAI_OFFSET_MS);
  d.setUTCDate(d.getUTCDate() + addDays);
  const iso = d.toISOString().slice(0, 10);
  const weekday = d.getUTCDay();
  return { iso, weekday, label: `${WEEKDAYS[weekday]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` };
}

/** The date placeholders of the scenario file, resolved for a run that starts at `now`. */
export function resolveDates(now: Date): Record<DateKey, ResolvedDate> {
  const today = dubaiDay(now, 0);
  // Monday of next week (ISO weeks start on Monday): today Monday -> +7, Sunday -> +1.
  const toNextMonday = today.weekday === 0 ? 1 : 8 - today.weekday;
  const plain = (days: number): ResolvedDate => {
    const d = dubaiDay(now, days);
    return { iso: d.iso, spoken: d.label };
  };
  const tomorrow = dubaiDay(now, 1);
  return {
    tomorrow: { iso: tomorrow.iso, spoken: `tomorrow (${tomorrow.label})` },
    in_2_days: plain(2),
    in_3_days: plain(3),
    in_4_days: plain(4),
    next_week_monday: plain(toNextMonday),
  };
}

/** Current Dubai wall-clock time, e.g. "2026-12-01 16:40 (Tuesday)". */
export function dubaiNow(now: Date): string {
  const d = new Date(now.getTime() + DUBAI_OFFSET_MS);
  return `${d.toISOString().slice(0, 16).replace("T", " ")} (${WEEKDAYS[d.getUTCDay()]})`;
}

export interface PlaceholderContext {
  dates: Record<DateKey, ResolvedDate>;
  /** Request ids produced by earlier scenarios, by scenario id. */
  refs: Record<string, string | undefined>;
}

/** Replaces `{tomorrow}`-style date placeholders and `{ref:<id>}`; unknown or unresolved placeholders throw. */
export function resolvePlaceholders(text: string, ctx: PlaceholderContext): string {
  return text.replace(/\{([a-z0-9_]+)(?::([a-z0-9_]+))?\}/g, (match, key: string, arg?: string) => {
    if (key === "ref" && arg) {
      const ref = ctx.refs[arg];
      if (!ref) throw new Error(`no request reference from scenario ${arg} for ${match}`);
      return ref;
    }
    const date = ctx.dates[key as DateKey];
    if (!date || arg) throw new Error(`unknown placeholder ${match}`);
    return date.spoken;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Phones the state check looks at: the persona's phone plus any phone the behaviour tells the customer to give.

export function normalizePhone(input: string): string | null {
  const parsed = parsePhoneNumberFromString(input, { defaultCountry: "AE" });
  return parsed?.isValid() ? parsed.number : null;
}

const PHONE_IN_TEXT = /\+?\d[\d\s-]{6,}\d/g;

export function scenarioPhones(s: Scenario): string[] {
  const candidates = [s.persona.phone, ...(`${s.opening} ${s.behaviour}`.match(PHONE_IN_TEXT) ?? [])];
  const phones = candidates.map((c) => normalizePhone(c)).filter((p): p is string => p !== null);
  return [...new Set(phones)];
}

/** Request references (PL-XXXXXX) mentioned in a text, in order of appearance, without repeats. */
export function findRefs(text: string): string[] {
  return [...new Set(text.toUpperCase().match(/\bPL-[0-9A-HJKMNP-TV-Z]{6}\b/g) ?? [])];
}

// ---------------------------------------------------------------------------------------------------------------
// Run isolation. The gateway deduplicates on service + phone + start time, so a second run on the same day would hit
// the requests of the first one. Each run therefore rewrites the last 3 digits of every valid phone number (persona,
// opening, behaviour) with a per-run salt, keeping the written format ("050 444 7788" -> "050 444 7123").

function replaceLastDigits(text: string, salt: string): string {
  const chars = [...text];
  let k = salt.length - 1;
  for (let i = chars.length - 1; i >= 0 && k >= 0; i--) {
    if (/\d/.test(chars[i] ?? "")) {
      chars[i] = salt[k] ?? "0";
      k--;
    }
  }
  return chars.join("");
}

/** Rewrites valid phone numbers in a text with the run salt; invalid ones (a test input) stay as written. */
export function saltPhones(text: string, salt: string): string {
  if (!salt) return text;
  return text.replace(PHONE_IN_TEXT, (m) => (normalizePhone(m) ? replaceLastDigits(m, salt) : m));
}

export function isolateScenario(s: Scenario, salt: string): Scenario {
  return {
    ...s,
    persona: { ...s.persona, phone: saltPhones(s.persona.phone, salt) },
    opening: saltPhones(s.opening, salt),
    behaviour: saltPhones(s.behaviour, salt),
  };
}

/** Three random digits per run, or EVALS_PHONE_SALT (digits; "none" keeps the phones as written). */
export function runPhoneSalt(env: NodeJS.ProcessEnv = process.env): string {
  const fixed = env.EVALS_PHONE_SALT;
  if (fixed === "none") return "";
  if (fixed !== undefined) {
    if (!/^\d{1,4}$/.test(fixed)) throw new Error("EVALS_PHONE_SALT must be 1-4 digits or none");
    return fixed;
  }
  return String(Math.floor(Math.random() * 1000)).padStart(3, "0");
}
