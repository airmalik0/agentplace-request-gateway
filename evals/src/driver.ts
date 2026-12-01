// biome-ignore-all lint/performance/useDomNodeTextContent: innerText is the rendered text the customer sees.
import type { Browser, BrowserContext, Page } from "playwright";

/**
 * The chat composer. The page also renders form textareas (e.g. Notes) in the stage: never type into those.
 * The composer's label is localised after a non-English message, so the dock's structure comes first.
 */
export const COMPOSER =
  '.stage-composer textarea, textarea[aria-label="Ask me anything"], textarea[placeholder="Ask me anything"]';
/** Platform failures shown instead of an answer (the second one has been seen on first load). */
export const PLATFORM_ERRORS = ["The answer could not be displayed", "Something went wrong"];

const SETTLE_MS = 6_000;
/** An answer identical to the previous stage only shows up as a new turn on the rail: wait longer before accepting it. */
const REPEAT_SETTLE_MS = 12_000;
const TURN_CAP_MS = 90_000;
const START_WAIT_MS = 15_000;
const POLL_MS = 500;

export interface PageState {
  /** Rendered text of the current stage (cards, messages, summary), plus form fields and staged chips. */
  text: string;
  /** Tool activity panel of the latest turn, when the page fills it in. */
  activity: string;
  busy: boolean;
  turns: number;
  /** The platform error text shown on the stage or in a toast, if any. */
  platformError: string | null;
}

export interface AgentTurn {
  /** Everything the customer sees after the turn. */
  text: string;
  /** Lines that were not on the page before this turn. */
  new_text: string;
  activity: string;
  duration_ms: number;
  /** Still busy or changing when the 90 s cap was reached. */
  timed_out: boolean;
  /** The stage did not change and no new turn appeared on the rail: the answer was not displayed. */
  no_visible_answer: boolean;
  /** The agent answered with exactly the previous stage (a new turn on the rail, same text). */
  repeated_answer: boolean;
  platform_error: string | null;
}

/** Lines of `next` that were not in `prev` (order kept); the agent's contribution when the stage only grows. */
export function diffLines(prev: string, next: string): string {
  const seen = new Map<string, number>();
  for (const line of prev.split("\n")) seen.set(line, (seen.get(line) ?? 0) + 1);
  const out: string[] = [];
  for (const line of next.split("\n")) {
    const n = seen.get(line) ?? 0;
    if (n > 0) seen.set(line, n - 1);
    else out.push(line);
  }
  return out.join("\n").trim();
}

/** Runs inside the page: serialises what the customer sees. Kept self-contained for page.evaluate. */
function readPage(errorTexts: string[]): PageState {
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\n{3,}/g, "\n\n").trim();
  const canvas = document.querySelector(".stage-canvas") ?? document.body;
  const parts = [clean((canvas as HTMLElement).innerText)];

  const fields: string[] = [];
  for (const el of Array.from(canvas.querySelectorAll("input, textarea, select"))) {
    const input = el as HTMLInputElement;
    if (input.type === "file" || input.type === "hidden") continue;
    const label = clean(
      input.labels?.[0]?.innerText ||
        input.getAttribute("aria-label") ||
        input.getAttribute("placeholder") ||
        input.name ||
        input.id,
    );
    const value =
      input.type === "checkbox" || input.type === "radio"
        ? input.checked
          ? "checked"
          : "unchecked"
        : input.value;
    fields.push(`${label || "field"}: ${value || "(empty)"}`);
  }
  if (fields.length > 0) parts.push(`[Form fields]\n${fields.join("\n")}`);

  // Staged details above the composer (outside the stage canvas), without the composer's own labels and buttons,
  // which are localised.
  const dock = document.querySelector(".stage-dock")?.cloneNode(true) as HTMLElement | undefined;
  for (const el of Array.from(
    dock?.querySelectorAll(
      ".stage-composer-copy, .stage-activity-trigger, .stage-call-label, [aria-hidden='true']",
    ) ?? [],
  )) {
    el.remove();
  }
  const dockText = clean(dock?.textContent);
  if (dockText) parts.push(`[Above the composer]\n${dockText}`);

  const activity = clean(
    document.querySelector('#stage-activity section[aria-label="Activity"]')?.textContent ?? "",
  );
  const stop = Array.from(document.querySelectorAll("button")).some(
    (b) => b.getAttribute("aria-label") === "Stop generating",
  );
  const busy =
    stop ||
    document.querySelector('.stage-composer[data-pending="true"]') !== null ||
    document.querySelector('.stage-surface[aria-busy="true"]') !== null;
  return {
    text: parts.join("\n\n"),
    activity,
    busy,
    turns: document.querySelectorAll("[data-rail-turn]").length,
    // Anywhere on the page (the error toast sits above the composer), except the turn rail, whose tooltips
    // repeat earlier turns.
    platformError:
      errorTexts.find((e) => {
        const count = (t: string) => t.split(e).length - 1;
        const rail = document.querySelector('nav[aria-label="Request history"]')?.textContent ?? "";
        return count(document.body.textContent ?? "") > count(rail);
      }) ?? null,
  };
}

export class AgentSession {
  private lastText = "";
  /** Platform error shown when the page was opened, if any. */
  openError: string | null = null;
  private readonly context: BrowserContext;
  readonly page: Page;

  private constructor(context: BrowserContext, page: Page) {
    this.context = context;
    this.page = page;
  }

  /** A fresh browser context = a fresh agent session. */
  static async open(browser: Browser, url: string): Promise<AgentSession> {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US" });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.locator(COMPOSER).first().waitFor({ state: "visible", timeout: 60_000 });
    const session = new AgentSession(context, page);
    await page.waitForTimeout(1500);
    const first = await session.state();
    session.lastText = first.text;
    session.openError = first.platformError;
    return session;
  }

  state(): Promise<PageState> {
    return this.page.evaluate(readPage, PLATFORM_ERRORS);
  }

  /** Sends one customer message and waits until the agent's turn has settled. */
  async send(message: string): Promise<AgentTurn> {
    const started = Date.now();
    const before = await this.state();
    const composer = this.page.locator(COMPOSER).first();
    await composer.click();
    await composer.fill(message);
    await composer.press("Enter");

    // Wait for the turn to start: a new rail entry or the busy state.
    while (Date.now() - started < START_WAIT_MS) {
      const s = await this.state();
      if (s.busy || s.turns > before.turns) break;
      await this.page.waitForTimeout(POLL_MS);
    }

    // Then until nothing is busy and the text has been stable for SETTLE_MS, capped at TURN_CAP_MS.
    // A stage identical to the one before the turn means the answer has not rendered: keep waiting for it, unless a
    // new turn is on the rail and the page has been idle for REPEAT_SETTLE_MS (the agent repeated its last answer).
    let last = await this.state();
    let stableSince = Date.now();
    let timedOut = false;
    for (;;) {
      await this.page.waitForTimeout(POLL_MS);
      const s = await this.state();
      if (s.busy || s.text !== last.text || s.activity !== last.activity) stableSince = Date.now();
      last = s;
      const settled = !s.busy && Date.now() - stableSince >= SETTLE_MS;
      if (settled && s.text !== this.lastText) break;
      if (settled && s.turns > before.turns && Date.now() - stableSince >= REPEAT_SETTLE_MS) break;
      if (Date.now() - started > TURN_CAP_MS) {
        timedOut = !settled;
        break;
      }
    }

    const turn: AgentTurn = {
      text: last.text,
      new_text: diffLines(this.lastText, last.text),
      activity: last.activity,
      duration_ms: Date.now() - started,
      timed_out: timedOut,
      no_visible_answer: last.text === this.lastText && last.turns <= before.turns,
      repeated_answer: last.text === this.lastText && last.turns > before.turns,
      platform_error: last.platformError,
    };
    this.lastText = last.text;
    return turn;
  }

  async screenshot(path: string): Promise<void> {
    await this.page.screenshot({ path, fullPage: true, type: "jpeg", quality: 70 });
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => undefined);
  }
}
