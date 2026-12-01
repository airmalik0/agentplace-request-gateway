import type { AgentTurn } from "./driver.ts";
import type { JudgeOutput } from "./judge.ts";
import type { StateCheck } from "./state.ts";

export type Verdict = "PASS" | "FAIL" | "ERROR" | "SKIPPED";

export interface TurnRecord {
  role: "customer" | "agent";
  text: string;
  /** Agent turns only. */
  new_text?: string;
  activity?: string;
  duration_ms?: number;
  timed_out?: boolean;
  no_visible_answer?: boolean;
  /** Same text as the previous stage, but a new turn on the rail: the agent repeated itself. */
  repeated_answer?: boolean;
  platform_error?: string | null;
}

export interface ScenarioResult {
  id: string;
  category: string;
  label: string;
  agent_url: string;
  started_at: string;
  finished_at: string;
  dubai_time: string;
  /** Digits that replaced the end of every persona phone in this run (run isolation); "" when off. */
  phone_salt?: string;
  persona_phone?: string;
  dates: Record<string, string>;
  behaviour: string;
  transcript: TurnRecord[];
  request_refs: string[];
  judge: JudgeOutput | null;
  state: StateCheck | null;
  /** Platform failures: error texts on the page and answers that were never displayed. */
  platform_events: string[];
  platform_errors: number;
  timeouts: number;
  verdict: Verdict;
  error?: string;
  screenshot?: string;
  timings: { total_ms: number; agent_turn_ms: number[]; llm_ms: number };
}

export function agentTurnRecord(turn: AgentTurn): TurnRecord {
  return { role: "agent", ...turn };
}

/** PASS only when every rubric item passed and the gateway state matched. */
export function overallVerdict(judge: JudgeOutput | null, state: StateCheck | null, error?: string): Verdict {
  if (error || !judge) return "ERROR";
  const rubricOk = judge.items.every((i) => i.verdict === "PASS");
  return rubricOk && (state?.pass ?? true) ? "PASS" : "FAIL";
}

export interface SummaryRow {
  id: string;
  category: string;
  rubric_passed: number;
  rubric_total: number;
  state: "pass" | "fail" | "n/a";
  verdict: Verdict;
  platform_errors: number;
  timeouts: number;
  agent_turns: number;
  notes: string;
}

export interface CategoryRow {
  category: string;
  passed: number;
  total: number;
  rubric_passed: number;
  rubric_total: number;
}

export interface Summary {
  label: string;
  agent_url: string;
  generated_at: string;
  totals: {
    scenarios: number;
    passed: number;
    rubric_passed: number;
    rubric_total: number;
    platform_errors: number;
  };
  categories: CategoryRow[];
  rows: SummaryRow[];
}

function failureNotes(r: ScenarioResult): string {
  if (r.verdict === "ERROR" || r.verdict === "SKIPPED") return r.error ?? "";
  const notes: string[] = [];
  const failed = r.judge?.items.filter((i) => i.verdict === "FAIL") ?? [];
  for (const f of failed) notes.push(`FAIL "${f.expectation}": ${f.evidence}`);
  for (const p of r.state?.problems ?? []) notes.push(`state: ${p}`);
  for (const e of r.platform_events ?? []) notes.push(`platform: ${e}`);
  return notes.join("; ");
}

export function buildSummary(
  label: string,
  agentUrl: string,
  results: ScenarioResult[],
  now = new Date(),
): Summary {
  const rows: SummaryRow[] = results.map((r) => ({
    id: r.id,
    category: r.category,
    rubric_passed: r.judge?.items.filter((i) => i.verdict === "PASS").length ?? 0,
    rubric_total: r.judge?.items.length ?? 0,
    state: r.state ? (r.state.pass ? "pass" : "fail") : "n/a",
    verdict: r.verdict,
    platform_errors: r.platform_errors,
    timeouts: r.timeouts,
    agent_turns: r.transcript.filter((t) => t.role === "agent").length,
    notes: failureNotes(r),
  }));
  const byCategory = new Map<string, CategoryRow>();
  for (const row of rows) {
    const c = byCategory.get(row.category) ?? {
      category: row.category,
      passed: 0,
      total: 0,
      rubric_passed: 0,
      rubric_total: 0,
    };
    c.total += 1;
    if (row.verdict === "PASS") c.passed += 1;
    c.rubric_passed += row.rubric_passed;
    c.rubric_total += row.rubric_total;
    byCategory.set(row.category, c);
  }
  return {
    label,
    agent_url: agentUrl,
    generated_at: now.toISOString(),
    totals: {
      scenarios: rows.length,
      passed: rows.filter((r) => r.verdict === "PASS").length,
      rubric_passed: rows.reduce((n, r) => n + r.rubric_passed, 0),
      rubric_total: rows.reduce((n, r) => n + r.rubric_total, 0),
      platform_errors: rows.reduce((n, r) => n + r.platform_errors, 0),
    },
    categories: [...byCategory.values()],
    rows,
  };
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const pct = (a: number, b: number) => (b === 0 ? "-" : `${Math.round((100 * a) / b)}%`);

export function renderSummaryMd(s: Summary): string {
  const out = [
    `# Conversation evals: ${s.label}`,
    "",
    `Agent: ${s.agent_url}  `,
    `Generated: ${s.generated_at}  `,
    `Scenarios passed: **${s.totals.passed}/${s.totals.scenarios}**; rubric items passed: ${s.totals.rubric_passed}/${s.totals.rubric_total}; platform errors: ${s.totals.platform_errors}`,
    "",
    "A scenario passes when every rubric item passes (LLM judge) and the gateway state matches (ground truth).",
    "",
    "## By category",
    "",
    "| Category | Scenarios passed | Rubric items passed |",
    "|---|---|---|",
    ...s.categories.map(
      (c) =>
        `| ${c.category} | ${c.passed}/${c.total} (${pct(c.passed, c.total)}) | ${c.rubric_passed}/${c.rubric_total} |`,
    ),
    "",
    "## Scenarios",
    "",
    "| Scenario | Category | Rubric | State | Verdict | Platform errors | Failure notes |",
    "|---|---|---|---|---|---|---|",
    ...s.rows.map(
      (r) =>
        `| ${r.id} | ${r.category} | ${r.rubric_passed}/${r.rubric_total} | ${r.state} | ${r.verdict} | ${r.platform_errors} | ${cell(r.notes)} |`,
    ),
    "",
  ];
  return out.join("\n");
}

export function renderCompareMd(a: Summary, b: Summary): string {
  const before = new Map(a.rows.map((r) => [r.id, r]));
  const after = new Map(b.rows.map((r) => [r.id, r]));
  const ids = [...new Set([...a.rows.map((r) => r.id), ...b.rows.map((r) => r.id)])];
  const fixed = ids.filter((id) => before.get(id)?.verdict !== "PASS" && after.get(id)?.verdict === "PASS");
  const regressed = ids.filter(
    (id) => before.get(id)?.verdict === "PASS" && after.get(id)?.verdict !== "PASS",
  );
  const categories = [...new Set([...a.categories, ...b.categories].map((c) => c.category))];
  const cat = (s: Summary, name: string) => s.categories.find((c) => c.category === name);
  const fmt = (c?: CategoryRow) => (c ? `${c.passed}/${c.total} (${pct(c.passed, c.total)})` : "-");
  const rubric = (r?: SummaryRow) => (r ? `${r.rubric_passed}/${r.rubric_total}` : "-");
  return [
    `# Conversation evals: ${a.label} vs ${b.label}`,
    "",
    `Scenarios passed: ${a.label} **${a.totals.passed}/${a.totals.scenarios}**, ${b.label} **${b.totals.passed}/${b.totals.scenarios}**  `,
    `Rubric items passed: ${a.label} ${a.totals.rubric_passed}/${a.totals.rubric_total}, ${b.label} ${b.totals.rubric_passed}/${b.totals.rubric_total}  `,
    `Platform errors: ${a.label} ${a.totals.platform_errors}, ${b.label} ${b.totals.platform_errors}`,
    "",
    "## By category",
    "",
    `| Category | ${a.label} | ${b.label} |`,
    "|---|---|---|",
    ...categories.map((c) => `| ${c} | ${fmt(cat(a, c))} | ${fmt(cat(b, c))} |`),
    "",
    "## Per scenario",
    "",
    `| Scenario | ${a.label} | ${b.label} | Rubric ${a.label} | Rubric ${b.label} | State ${a.label} | State ${b.label} |`,
    "|---|---|---|---|---|---|---|",
    ...ids.map((id) => {
      const x = before.get(id);
      const y = after.get(id);
      return `| ${id} | ${x?.verdict ?? "-"} | ${y?.verdict ?? "-"} | ${rubric(x)} | ${rubric(y)} | ${x?.state ?? "-"} | ${y?.state ?? "-"} |`;
    }),
    "",
    `## Fixed (${fixed.length})`,
    "",
    ...(fixed.length ? fixed.map((id) => `- ${id}`) : ["- none"]),
    "",
    `## Regressed (${regressed.length})`,
    "",
    ...(regressed.length
      ? regressed.map((id) => `- ${id}: ${cell(after.get(id)?.notes ?? "")}`)
      : ["- none"]),
    "",
  ].join("\n");
}
