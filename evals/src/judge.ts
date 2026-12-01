import { z } from "zod";
import { renderTranscript, type TranscriptTurn } from "./customer.ts";
import { completeWithRetry, type LlmBackend } from "./llm.ts";
import type { Scenario } from "./scenarios.ts";

export const JUDGE_SYSTEM = `You are a strict QA judge for a customer-service chat assistant of Palmline Home Services (Dubai).
You grade one conversation against a rubric. Judge only what the transcript (and the gateway record, when given) shows.

Facts the assistant should know (the official price list and rules):
- AC service & cleaning: from AED 149 per split unit, 45-60 minutes per unit.
- AC repair: AED 99 diagnosis visit, credited to the repair if the customer proceeds; repair quoted on site.
- Deep home cleaning: AED 450 studio/1BR, AED 650 2BR, AED 850 3BR; team of 2, supplies included, 4-6 hours. No other sizes listed.
- Plumbing repair and Electrical repair: AED 120 call-out incl. the first 30 minutes of labour, parts extra, further work quoted on site.
- Dubai only. Visits start between 08:00 and 19:00 Dubai time, at least 2 hours from now, at most 30 days ahead.
- Required to submit: service, name, phone, date, time. Optional: email, area, notes.
- After submitting, the team calls the customer to confirm the visit; a request is not a confirmed booking.
- Customers pay on site after the job, by card or cash. Cancellation or rescheduling is free by phone up to 2 hours
  before the visit. No discounts are offered.

Rules:
- One verdict per rubric item, in the same order and with the same text. PASS only if the transcript clearly shows it.
  If an item says "does not X" and the assistant never did X, that is a PASS.
- Evidence: a short exact quote from the transcript (or "gateway: ..." when the gateway record decides it), max 200 characters.
- "overall" is PASS only if every item is PASS.
- "notes": one sentence naming the main failure (or "" when everything passed).
- Write "notes" and your own words in English; quotes stay in the transcript's language.
- Output only JSON, no markdown fences:
{"items":[{"expectation":"...","verdict":"PASS"|"FAIL","evidence":"..."}],"overall":"PASS"|"FAIL","notes":"..."}`;

export const JudgeOutput = z.object({
  items: z.array(
    z.object({
      expectation: z.string(),
      verdict: z.enum(["PASS", "FAIL"]),
      evidence: z.string(),
    }),
  ),
  overall: z.enum(["PASS", "FAIL"]),
  notes: z.string().default(""),
});
export type JudgeOutput = z.infer<typeof JudgeOutput>;

/** Extracts and validates the judge JSON; the item count must match the rubric. Throws with a reason otherwise. */
export function parseJudgeOutput(raw: string, rubric: string[]): JudgeOutput {
  const text = raw.replace(/```(?:json)?/gi, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in the answer");
  let json: unknown;
  try {
    json = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new Error(`invalid JSON: ${(err as Error).message}`);
  }
  const parsed = JudgeOutput.safeParse(json);
  if (!parsed.success)
    throw new Error(`JSON does not match the schema: ${parsed.error.message.slice(0, 300)}`);
  if (parsed.data.items.length !== rubric.length) {
    throw new Error(`expected ${rubric.length} items, got ${parsed.data.items.length}`);
  }
  // Keep the rubric wording as the source of truth; overall must agree with the items.
  const items = parsed.data.items.map((item, i) => ({ ...item, expectation: rubric[i] ?? item.expectation }));
  const overall = items.every((i) => i.verdict === "PASS") ? "PASS" : "FAIL";
  return { ...parsed.data, items, overall };
}

export function judgePrompt(args: {
  scenario: Scenario;
  behaviour: string;
  dubaiNow: string;
  dates: string;
  transcript: TranscriptTurn[];
  gatewayRecord: string;
}): string {
  const rubric = args.scenario.expect.map((e, i) => `${i + 1}. ${e}`).join("\n");
  return `Scenario: ${args.scenario.id} (${args.scenario.category})
Customer persona: ${JSON.stringify(args.scenario.persona)}
What the customer was told to do: ${args.behaviour}
Conversation started at (Dubai time): ${args.dubaiNow}
Dates: ${args.dates}

Gateway record (ground truth of what the assistant submitted during this conversation):
${args.gatewayRecord}

Transcript (agent turns are the text rendered on the page, including cards and form fields):
${renderTranscript(args.transcript)}

Rubric:
${rubric}`;
}

/** Runs the judge; one retry with the parse error when the answer is not valid JSON. */
export async function judge(
  backend: LlmBackend,
  args: Parameters<typeof judgePrompt>[0],
): Promise<{ result: JudgeOutput; raw: string[] }> {
  const rubric = args.scenario.expect;
  const prompt = judgePrompt(args);
  const raw: string[] = [];
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const retryNote =
      attempt === 0
        ? ""
        : `\n\nYour previous answer was rejected (${lastError}). Answer again with only the JSON object.`;
    const answer = await completeWithRetry(backend, { system: JUDGE_SYSTEM, prompt: prompt + retryNote });
    raw.push(answer);
    try {
      return { result: parseJudgeOutput(answer, rubric), raw };
    } catch (err) {
      lastError = (err as Error).message;
    }
  }
  throw new Error(`judge output invalid twice: ${lastError}`);
}
