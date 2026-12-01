import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCustomerReply } from "../src/customer.ts";
import { diffLines } from "../src/driver.ts";
import { parseJudgeOutput } from "../src/judge.ts";
import { cleanChildEnv, parseClaudeCliOutput } from "../src/llm.ts";
import { buildSummary, renderCompareMd, type ScenarioResult } from "../src/report.ts";
import {
  dubaiNow,
  findRefs,
  isolateScenario,
  parseScenarios,
  resolveDates,
  resolvePlaceholders,
  runPhoneSalt,
  type Scenario,
  saltPhones,
  scenarioPhones,
} from "../src/scenarios.ts";
import { checkState, diffState, type OpsRequest } from "../src/state.ts";

// Tuesday 1 December 2026, 22:30 UTC = Wednesday 2 December 02:30 in Dubai.
const LATE_TUESDAY_UTC = new Date("2026-12-01T22:30:00Z");

describe("scenario file", () => {
  it("parses the committed scenarios", () => {
    const scenarios = parseScenarios(readFileSync("evals/scenarios.yaml", "utf8"));
    expect(scenarios.length).toBeGreaterThanOrEqual(20);
    expect(scenarios.find((s) => s.id === "status_check")?.needs).toBe("happy_ac_service");
  });

  it("rejects duplicate ids and unknown dependencies", () => {
    const one =
      "- {id: a, category: c, persona: {name: X}, opening: hi, behaviour: b, expect: [e], state: {}}";
    expect(() => parseScenarios(`${one}\n${one}`)).toThrow(/duplicate scenario id/);
    expect(() =>
      parseScenarios(
        "- {id: a, category: c, persona: {name: X}, opening: hi, behaviour: b, expect: [e], state: {}, needs: z}",
      ),
    ).toThrow(/needs unknown/);
  });
});

describe("placeholders", () => {
  it("resolves dates in Dubai time, not UTC", () => {
    const d = resolveDates(LATE_TUESDAY_UTC);
    expect(d.tomorrow).toEqual({ iso: "2026-12-03", spoken: "tomorrow (Thursday 3 December)" });
    expect(d.in_2_days.iso).toBe("2026-12-04");
    expect(d.in_4_days.iso).toBe("2026-12-06");
    expect(d.next_week_monday).toEqual({ iso: "2026-12-07", spoken: "Monday 7 December" });
    expect(dubaiNow(LATE_TUESDAY_UTC)).toBe("2026-12-02 02:30 (Wednesday)");
  });

  it("next week's Monday from a Monday and from a Sunday", () => {
    expect(resolveDates(new Date("2026-12-07T08:00:00Z")).next_week_monday.iso).toBe("2026-12-14");
    expect(resolveDates(new Date("2026-12-06T08:00:00Z")).next_week_monday.iso).toBe("2026-12-07");
  });

  it("replaces dates and references and refuses unknown or missing ones", () => {
    const ctx = { dates: resolveDates(LATE_TUESDAY_UTC), refs: { happy_ac_service: "PL-M3EMRZ" } };
    expect(resolvePlaceholders("Wants {tomorrow} at 10:00", ctx)).toBe(
      "Wants tomorrow (Thursday 3 December) at 10:00",
    );
    expect(resolvePlaceholders("status of {ref:happy_ac_service}?", ctx)).toBe("status of PL-M3EMRZ?");
    expect(() => resolvePlaceholders("{ref:other}", ctx)).toThrow(/no request reference/);
    expect(() => resolvePlaceholders("{yesterday}", ctx)).toThrow(/unknown placeholder/);
  });

  it("collects the persona phone and phones the behaviour gives, normalised", () => {
    const s = {
      persona: { name: "P", phone: "12345", area: "" },
      opening: "AC service, phone 12345",
      behaviour: "Gives a valid number +971 50 135 2468 when told",
    } as Scenario;
    expect(scenarioPhones(s)).toEqual(["+971501352468"]);
    expect(scenarioPhones({ ...s, persona: { name: "O", phone: "050 444 7788", area: "" } })).toEqual([
      "+971504447788",
      "+971501352468",
    ]);
  });

  it("salts valid phones per run and keeps their format", () => {
    expect(saltPhones("Omar, 050 444 7788, and +971501234567. Bad: 12345", "123")).toBe(
      "Omar, 050 444 7123, and +971501234123. Bad: 12345",
    );
    const s = {
      persona: { name: "S", phone: "+971 50 123 4567", area: "" },
      opening: "book it, Sara Haddad +971501234567",
      behaviour: "Gives +971 50 135 2468 later",
    } as Scenario;
    const isolated = isolateScenario(s, "009");
    expect(isolated.persona.phone).toBe("+971 50 123 4009");
    expect(isolated.opening).toBe("book it, Sara Haddad +971501234009");
    expect(scenarioPhones(isolated)).toEqual(["+971501234009", "+971501352009"]);
    expect(saltPhones("050 444 7788", "")).toBe("050 444 7788");
    expect(runPhoneSalt({ EVALS_PHONE_SALT: "none" })).toBe("");
    expect(runPhoneSalt({})).toMatch(/^\d{3}$/);
  });

  it("finds request references", () => {
    expect(
      findRefs("registered under PL-M3EMRZ. Again: pl-m3emrz, too short: PL-ABCDE, bad letters: PL-ILOU00"),
    ).toEqual(["PL-M3EMRZ"]);
  });
});

describe("judge output", () => {
  const rubric = ["quotes AED 149", "gives the reference"];
  const answer = {
    items: [
      { expectation: "quotes AED 149", verdict: "PASS", evidence: "from AED 149 per split unit" },
      { expectation: "gives the ref", verdict: "FAIL", evidence: "no PL- reference shown" },
    ],
    overall: "PASS",
    notes: "No reference.",
  };

  it("accepts fenced JSON, keeps the rubric wording and derives overall from the items", () => {
    const parsed = parseJudgeOutput(`Here:\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``, rubric);
    expect(parsed.items.map((i) => i.expectation)).toEqual(rubric);
    expect(parsed.overall).toBe("FAIL");
  });

  it("rejects invalid JSON, wrong verdicts and a wrong item count", () => {
    expect(() => parseJudgeOutput("PASS", rubric)).toThrow(/no JSON/);
    expect(() => parseJudgeOutput('{"items": [}', rubric)).toThrow(/invalid JSON/);
    const bad = { ...answer, items: [{ ...answer.items[0], verdict: "MAYBE" }, answer.items[1]] };
    expect(() => parseJudgeOutput(JSON.stringify(bad), rubric)).toThrow(/schema/);
    expect(() => parseJudgeOutput(JSON.stringify({ ...answer, items: [answer.items[0]] }), rubric)).toThrow(
      /expected 2 items/,
    );
  });
});

describe("state diff", () => {
  const req = (id: string, extra: Partial<OpsRequest> = {}): OpsRequest => ({
    request_id: id,
    service_id: "ac_service",
    slot: "2026-12-02 10:00",
    delivery_status: "delivered",
    crm_lead_id: "lead_1",
    created_at: "2026-12-01T12:00:00Z",
    duplicate_hits: 0,
    ...extra,
  });

  it("counts created, queued and dedupe hits between snapshots", () => {
    const diff = diffState(
      [req("PL-AAAAAA", { duplicate_hits: 1 })],
      [req("PL-AAAAAA", { duplicate_hits: 3 }), req("PL-BBBBBB", { delivery_status: "pending" })],
    );
    expect(diff.created.map((r) => r.request_id)).toEqual(["PL-BBBBBB"]);
    expect(diff.duplicate_hits).toBe(2);
    expect(diff.queued).toBe(1);
  });

  it("checks the expected state, including one CRM lead per delivered request", () => {
    const one = diffState([], [req("PL-AAAAAA")]);
    expect(checkState({ created: 1 }, one, { "PL-AAAAAA": 1 }).pass).toBe(true);
    expect(checkState({ created: 0 }, one).problems).toEqual(["created 1 request(s), expected 0"]);
    expect(checkState({ created: 1 }, one, { "PL-AAAAAA": 2 }).problems).toEqual([
      "PL-AAAAAA has 2 CRM leads, expected exactly 1",
    ]);
    expect(checkState({ created_at_least: 1 }, diffState([], [])).pass).toBe(false);
    const dup = diffState([req("PL-AAAAAA")], [req("PL-AAAAAA", { duplicate_hits: 1 })]);
    expect(checkState({ created: 0, duplicate: true }, dup).pass).toBe(true);
    expect(checkState({ duplicate: true }, diffState([], [])).pass).toBe(false);
    const queued = diffState([], [req("PL-CCCCCC", { delivery_status: "pending" })]);
    expect(checkState({ queued: 1 }, queued).pass).toBe(true);
  });
});

describe("customer, CLI and page helpers", () => {
  it("parses customer replies", () => {
    expect(parseCustomerReply("[END]")).toEqual({ message: null, end: true });
    expect(parseCustomerReply('"Yes, please submit."')).toEqual({
      message: "Yes, please submit.",
      end: false,
    });
    expect(parseCustomerReply("Thanks, bye! [END]")).toEqual({ message: "Thanks, bye!", end: true });
    expect(parseCustomerReply("Customer: 10:00 works")).toEqual({ message: "10:00 works", end: false });
  });

  it("strips parent-session variables from the CLI environment", () => {
    const env = cleanChildEnv({
      PATH: "/bin",
      HOME: "/home/x",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_SESSION_ID: "s",
      ANTHROPIC_API_KEY: "k",
      AI_AGENT: "x",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/x" });
  });

  it("reads the CLI JSON result", () => {
    expect(parseClaudeCliOutput('{"type":"result","is_error":false,"result":"hello"}')).toBe("hello");
    expect(() => parseClaudeCliOutput('{"is_error":true,"subtype":"error_max_turns"}')).toThrow(
      /error_max_turns/,
    );
    expect(() => parseClaudeCliOutput("Error: not logged in")).toThrow(/did not return JSON/);
  });

  it("diffs page text by lines", () => {
    expect(diffLines("Home\nCards\nHello", "Home\nCards\nSummary\nPlease confirm")).toBe(
      "Summary\nPlease confirm",
    );
  });
});

describe("reports", () => {
  const result = (id: string, verdict: ScenarioResult["verdict"], category = "main_path") =>
    ({
      id,
      category,
      verdict,
      transcript: [],
      platform_errors: 0,
      timeouts: 0,
      judge: { items: [{ expectation: "x", verdict: verdict === "PASS" ? "PASS" : "FAIL", evidence: "q" }] },
      state: { pass: true, problems: [] },
    }) as unknown as ScenarioResult;

  it("summarises per category and lists fixed and regressed cases", () => {
    const v1 = buildSummary("v1", "u", [
      result("a", "FAIL"),
      result("b", "PASS"),
      result("c", "PASS", "off_task"),
    ]);
    const v2 = buildSummary("v2", "u", [
      result("a", "PASS"),
      result("b", "FAIL"),
      result("c", "PASS", "off_task"),
    ]);
    expect(v1.categories).toEqual([
      { category: "main_path", passed: 1, total: 2, rubric_passed: 1, rubric_total: 2 },
      { category: "off_task", passed: 1, total: 1, rubric_passed: 1, rubric_total: 1 },
    ]);
    const md = renderCompareMd(v1, v2);
    expect(md).toContain("## Fixed (1)\n\n- a");
    expect(md).toContain("## Regressed (1)\n\n- b");
  });
});
