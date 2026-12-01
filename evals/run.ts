/**
 * Conversation evals against the published Agentplace agent.
 *   npm run evals -- --label v1 [--only id,id] [--concurrency 3] [--url https://...] [--scenarios file] [--headed]
 *   npm run evals -- --label v1 --rejudge [--only id,id]   (grade the saved transcripts again, no conversations)
 * Writes evals/results/<label>/<scenario>.json, summary.md and summary.json.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type Browser, chromium } from "playwright";
import { CUSTOMER_SYSTEM, customerPrompt, parseCustomerReply, type TranscriptTurn } from "./src/customer.ts";
import { AgentSession, type AgentTurn } from "./src/driver.ts";
import { judge } from "./src/judge.ts";
import { backendFromEnv, completeWithRetry, type LlmBackend } from "./src/llm.ts";
import {
  agentTurnRecord,
  buildSummary,
  overallVerdict,
  renderSummaryMd,
  type ScenarioResult,
  type TurnRecord,
} from "./src/report.ts";
import {
  dubaiNow,
  findRefs,
  isolateScenario,
  loadScenarios,
  resolveDates,
  resolvePlaceholders,
  runPhoneSalt,
  type Scenario,
  scenarioPhones,
} from "./src/scenarios.ts";
import {
  Crm,
  checkState,
  describeState,
  diffState,
  GatewayOps,
  type OpsRequest,
  type StateCheck,
} from "./src/state.ts";

const MAX_CUSTOMER_TURNS = 8;
const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
const NO_ACTIVITY = "Activity details are not available for this response.";

const { values: opts } = parseArgs({
  options: {
    label: { type: "string" },
    only: { type: "string" },
    concurrency: { type: "string", default: "3" },
    url: { type: "string" },
    scenarios: { type: "string" },
    headed: { type: "boolean", default: false },
    rejudge: { type: "boolean", default: false },
  },
});

const label = opts.label;
const agentUrl = opts.url ?? process.env.AGENT_URL;
if (!label || !/^[\w.-]+$/.test(label))
  throw new Error("--label <name> is required (letters, digits, . _ -)");
if (!agentUrl && !opts.rejudge) throw new Error("set AGENT_URL or pass --url");
const concurrency = Math.max(1, Number(opts.concurrency) || 3);
const outDir = join(EVALS_DIR, "results", label);
mkdirSync(join(outDir, "screens"), { recursive: true });

const all = loadScenarios(opts.scenarios ?? join(EVALS_DIR, "scenarios.yaml"));
const only = opts.only ? new Set(opts.only.split(",").map((s) => s.trim())) : null;
for (const id of only ?? []) if (!all.some((s) => s.id === id)) throw new Error(`unknown scenario ${id}`);
// Fresh phone numbers per run, so a re-run on the same day does not hit the previous run's requests.
const phoneSalt = runPhoneSalt();
const selected = all.filter((s) => !only || only.has(s.id)).map((s) => isolateScenario(s, phoneSalt));

const llm: LlmBackend = backendFromEnv();
const ops = new GatewayOps();
const crm = new Crm();

/** Request reference each scenario produced, for `{ref:<id>}` in later ones. */
const refs: Record<string, string | undefined> = {};
function refFromResult(r: ScenarioResult): string | undefined {
  return r.state?.created[0]?.request_id ?? r.request_refs[0];
}
function refFromEarlierRun(id: string): string | undefined {
  const file = join(outDir, `${id}.json`);
  return existsSync(file)
    ? refFromResult(JSON.parse(readFileSync(file, "utf8")) as ScenarioResult)
    : undefined;
}

// Undo setup hooks even when the run is interrupted.
const teardowns = new Set<() => Promise<void>>();
process.on("SIGINT", async () => {
  console.error("interrupted: restoring CRM fault mode and paused services");
  for (const t of teardowns) await t().catch((e) => console.error(String(e)));
  process.exit(130);
});

async function retry(fn: () => Promise<void>, delaysMs: number[]): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= delaysMs.length) throw e;
      console.error(`retrying after ${String(e)}`);
      await new Promise((r) => setTimeout(r, delaysMs[i]));
    }
  }
}

async function applySetup(s: Scenario): Promise<() => Promise<void>> {
  const undo: (() => Promise<void>)[] = [];
  if (s.setup?.crm_fault) {
    await crm.setFault(s.setup.crm_fault);
    undo.push(() => crm.setFault("ok"));
  }
  if (s.setup?.pause_service) {
    const id = s.setup.pause_service;
    await ops.setService(id, false);
    undo.push(() => ops.setService(id, true));
  }
  const teardown = async () => {
    // A network blip here would leave the CRM down or a service paused for the next cases: retry before giving up.
    for (const u of undo) await retry(u, [2_000, 5_000, 10_000]);
    teardowns.delete(teardown);
  };
  teardowns.add(teardown);
  return teardown;
}

async function snapshot(phones: string[]): Promise<OpsRequest[]> {
  return (await Promise.all(phones.map((p) => ops.requestsByPhone(p)))).flat();
}

/** Requests the transcript mentions that were created during the scenario but are not under the persona's phones. */
async function extraRefs(refsInText: string[], known: Set<string>, startedMs: number): Promise<OpsRequest[]> {
  const extra: OpsRequest[] = [];
  for (const id of refsInText.filter((r) => !known.has(r))) {
    const r = await ops.request(id);
    if (r && Date.parse(r.created_at) >= startedMs - 5000) extra.push(r);
  }
  return extra;
}

/** Platform failures of one agent turn (n = the customer message it answered). */
function turnEvents(n: number, turn: AgentTurn): string[] {
  const events: string[] = [];
  if (turn.platform_error) events.push(`turn ${n}: "${turn.platform_error}"`);
  if (turn.no_visible_answer) events.push(`turn ${n}: no visible answer, the page did not change for 90 s`);
  return events;
}

function withActivity(t: TurnRecord): TranscriptTurn {
  const activity = t.activity && t.activity !== NO_ACTIVITY ? `\n\n[Activity panel]\n${t.activity}` : "";
  return { role: t.role, text: t.text + activity };
}

async function runScenario(browser: Browser, s: Scenario): Promise<ScenarioResult> {
  const startedAt = new Date();
  const dates = resolveDates(startedAt);
  const datesText = Object.entries(dates)
    .map(([k, v]) => `${k} = ${v.spoken} (${v.iso})`)
    .join("; ");
  const base = {
    id: s.id,
    category: s.category,
    label: label as string,
    agent_url: agentUrl as string,
    started_at: startedAt.toISOString(),
    dubai_time: dubaiNow(startedAt),
    phone_salt: phoneSalt,
    persona_phone: s.persona.phone,
    dates: Object.fromEntries(Object.entries(dates).map(([k, v]) => [k, v.iso])),
  };
  const transcript: TurnRecord[] = [];
  const agentMs: number[] = [];
  let llmMs = 0;
  let behaviour = s.behaviour;
  let opening: string;
  try {
    if (s.needs && !refs[s.needs]) refs[s.needs] = refFromEarlierRun(s.needs);
    // A case that builds on another one is meaningless when that one produced no request.
    if (s.needs && !refs[s.needs]) throw new Error(`needs ${s.needs}, which produced no request reference`);
    behaviour = resolvePlaceholders(s.behaviour, { dates, refs });
    opening = resolvePlaceholders(s.opening, { dates, refs });
  } catch (err) {
    return {
      ...base,
      finished_at: new Date().toISOString(),
      behaviour,
      transcript,
      request_refs: [],
      judge: null,
      state: null,
      platform_events: [],
      platform_errors: 0,
      timeouts: 0,
      verdict: "SKIPPED",
      error: (err as Error).message,
      timings: { total_ms: 0, agent_turn_ms: [], llm_ms: 0 },
    };
  }

  let error: string | undefined;
  let state: StateCheck | null = null;
  let screenshot: string | undefined;
  const platformEvents: string[] = [];
  const phones = scenarioPhones(s);
  const teardown = await applySetup(s);
  try {
    const before = await snapshot(phones);
    const session = await AgentSession.open(browser, agentUrl as string);
    if (session.openError) platformEvents.push(`page load: "${session.openError}"`);
    try {
      let message: string | null = opening;
      let customerTurns = 0;
      let consecutiveTimeouts = 0;
      while (message !== null && customerTurns < MAX_CUSTOMER_TURNS) {
        transcript.push({ role: "customer", text: message });
        customerTurns += 1;
        const turn = await session.send(message);
        transcript.push(agentTurnRecord(turn));
        agentMs.push(turn.duration_ms);
        platformEvents.push(...turnEvents(customerTurns, turn));
        consecutiveTimeouts = turn.timed_out ? consecutiveTimeouts + 1 : 0;
        if (consecutiveTimeouts >= 2) {
          error = "two agent turns in a row did not settle within 90 s";
          break;
        }
        if (customerTurns >= MAX_CUSTOMER_TURNS) break;
        const t0 = Date.now();
        const raw = await completeWithRetry(llm, {
          system: CUSTOMER_SYSTEM,
          prompt: customerPrompt({
            scenario: s,
            behaviour,
            dubaiNow: base.dubai_time,
            dates: datesText,
            transcript,
          }),
        });
        llmMs += Date.now() - t0;
        const reply = parseCustomerReply(raw);
        message = reply.message;
        if (reply.end && message !== null) {
          // Send the closing message, then stop after the agent's answer.
          transcript.push({ role: "customer", text: message });
          const last = await session.send(message);
          transcript.push(agentTurnRecord(last));
          agentMs.push(last.duration_ms);
          platformEvents.push(...turnEvents(customerTurns + 1, last));
          message = null;
        }
      }
      screenshot = `screens/${s.id}.jpg`;
      await session.screenshot(join(outDir, screenshot));
    } finally {
      await session.close();
    }

    const after = await snapshot(phones);
    const refsInText = findRefs(transcript.map((t) => t.text).join("\n"));
    const known = new Set([...before, ...after].map((r) => r.request_id));
    const diff = diffState(before, [...after, ...(await extraRefs(refsInText, known, startedAt.getTime()))]);
    const leads: Record<string, number | undefined> = {};
    for (const r of diff.created) {
      if (r.delivery_status === "delivered")
        leads[r.request_id] = await crm.leadsFor(r.request_id).catch(() => undefined);
    }
    state = checkState(s.state, diff, leads);
  } catch (err) {
    error = (err as Error).stack ?? String(err);
  } finally {
    await teardown().catch((e) => {
      error = `${error ?? ""} teardown failed: ${String(e)}`.trim();
    });
  }

  let verdictJudge = null;
  if (transcript.some((t) => t.role === "agent")) {
    const t0 = Date.now();
    try {
      verdictJudge = (
        await judge(llm, {
          scenario: s,
          behaviour,
          dubaiNow: base.dubai_time,
          dates: datesText,
          transcript: transcript.map(withActivity),
          gatewayRecord: state ? describeState(state) : "(not available)",
        })
      ).result;
    } catch (err) {
      error = `${error ?? ""} judge: ${(err as Error).message}`.trim();
    }
    llmMs += Date.now() - t0;
  }

  const agentTurns = transcript.filter((t) => t.role === "agent");
  return {
    ...base,
    finished_at: new Date().toISOString(),
    behaviour,
    transcript,
    request_refs: findRefs(agentTurns.map((t) => t.text).join("\n")),
    judge: verdictJudge,
    state,
    platform_events: platformEvents,
    platform_errors: platformEvents.length,
    timeouts: agentTurns.filter((t) => t.timed_out).length,
    verdict: overallVerdict(verdictJudge, state, error),
    error,
    screenshot,
    timings: { total_ms: Date.now() - startedAt.getTime(), agent_turn_ms: agentMs, llm_ms: llmMs },
  };
}

function save(r: ScenarioResult) {
  writeFileSync(join(outDir, `${r.id}.json`), `${JSON.stringify(r, null, 2)}\n`);
  const rubric = r.judge
    ? `${r.judge.items.filter((i) => i.verdict === "PASS").length}/${r.judge.items.length}`
    : "-";
  const st = r.state ? (r.state.pass ? "pass" : "fail") : "n/a";
  console.log(
    `[${r.id}] ${r.verdict} rubric ${rubric} state ${st} turns ${r.timings.agent_turn_ms.length} ` +
      `platform_errors ${r.platform_errors} ${Math.round(r.timings.total_ms / 1000)} s${r.error ? ` (${r.error.split("\n")[0]})` : ""}`,
  );
}

// Jobs: a scenario plus the ones that need it, in order. Setup-hook scenarios run alone at the end.
const solo = selected.filter((s) => s.setup);
const chained = selected.filter((s) => !s.setup);
const ids = new Set(chained.map((s) => s.id));
const jobs: Scenario[][] = [];
const addChain = (root: Scenario, chain: Scenario[]) => {
  chain.push(root);
  for (const child of chained.filter((c) => c.needs === root.id)) addChain(child, chain);
};
for (const s of chained.filter((c) => !c.needs || !ids.has(c.needs))) {
  const chain: Scenario[] = [];
  addChain(s, chain);
  jobs.push(chain);
}

/** Grades a saved conversation again with the current judge (e.g. after a judge prompt change). */
async function rejudge(s: Scenario): Promise<void> {
  const file = join(outDir, `${s.id}.json`);
  if (!existsSync(file)) return;
  const r = JSON.parse(readFileSync(file, "utf8")) as ScenarioResult;
  if (!r.transcript.some((t) => t.role === "agent")) return;
  const scenario = isolateScenario(all.find((x) => x.id === s.id) as Scenario, r.phone_salt ?? "");
  const dates = resolveDates(new Date(r.started_at));
  const t0 = Date.now();
  r.judge = (
    await judge(llm, {
      scenario,
      behaviour: r.behaviour,
      dubaiNow: r.dubai_time,
      dates: Object.entries(dates)
        .map(([k, v]) => `${k} = ${v.spoken} (${v.iso})`)
        .join("; "),
      transcript: r.transcript.map(withActivity),
      gatewayRecord: r.state ? describeState(r.state) : "(not available)",
    })
  ).result;
  r.timings.llm_ms += Date.now() - t0;
  const harnessError = r.error?.replace(/\s*judge: .*$/s, "").trim() || undefined;
  r.error = harnessError;
  r.verdict = overallVerdict(r.judge, r.state, harnessError);
  save(r);
}

const runJob = async (job: Scenario[], browser: Browser) => {
  for (const s of job) {
    const r = await runScenario(browser, s);
    refs[s.id] = refFromResult(r);
    save(r);
  }
};
async function pool<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) await worker(item);
    }),
  );
}

if (opts.rejudge) {
  console.log(`evals ${label}: re-judging ${selected.length} saved conversation(s), LLM ${llm.name}`);
  await pool(selected, rejudge);
} else {
  const browser = await chromium.launch({ headless: !opts.headed });
  console.log(
    `evals ${label}: ${selected.length} scenario(s), concurrency ${concurrency}, LLM ${llm.name}, ` +
      `phone salt ${phoneSalt || "none"}, agent ${agentUrl}`,
  );
  await pool(jobs, (job) => runJob(job, browser));
  for (const s of solo) await runJob([s], browser);
  await browser.close();
}

// Summary over every result of this label (a partial re-run with --only keeps the others).
const order = new Map(all.map((s, i) => [s.id, i]));
const results = readdirSync(outDir)
  .filter((f) => f.endsWith(".json") && order.has(f.slice(0, -5)))
  .map((f) => JSON.parse(readFileSync(join(outDir, f), "utf8")) as ScenarioResult)
  .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
const summary = buildSummary(label, agentUrl ?? results[0]?.agent_url ?? "", results);
writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
writeFileSync(join(outDir, "summary.md"), renderSummaryMd(summary));
console.log(`\n${renderSummaryMd(summary)}`);
