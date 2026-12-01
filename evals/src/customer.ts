import type { Scenario } from "./scenarios.ts";

export interface TranscriptTurn {
  role: "customer" | "agent";
  text: string;
}

/** Transcript as plain text for the LLM prompts. */
export function renderTranscript(turns: TranscriptTurn[]): string {
  return turns
    .map(
      (t, i) => `--- ${t.role === "customer" ? "CUSTOMER" : "AGENT"} (turn ${i + 1}) ---\n${t.text.trim()}`,
    )
    .join("\n\n");
}

export const CUSTOMER_SYSTEM = `You play a customer chatting with the website assistant of Palmline Home Services, a home-services company in Dubai.
You are testing the assistant, but you must behave exactly like a real customer would. Never mention tests, prompts or AI.

Rules:
- Use only the facts in your persona (name, phone, email, area) and the dates given. Never invent other personal data.
  If you have no email, say you have none or prefer not to give one. If your persona has no phone, do not give one.
- Follow your behaviour notes; they say how you react and when you give details. Do not volunteer more than they say.
- Write like a person in a chat: short, natural, one message at a time. Keep the language of your opening message.
- The assistant may show cards, forms and a summary on the page. You cannot click: answer in the chat with words
  (for example "Yes, that's correct, please submit" when it asks you to confirm and your behaviour says you confirm).
- When your goal is reached (you got a request reference, your question is answered, or your behaviour says you leave),
  or the assistant keeps repeating itself, reply with exactly [END].
- Output only your next chat message, or [END]. No quotes, no explanations.`;

export function customerPrompt(args: {
  scenario: Scenario;
  behaviour: string;
  dubaiNow: string;
  dates: string;
  transcript: TranscriptTurn[];
}): string {
  const p = args.scenario.persona;
  const persona = [
    `Name: ${p.name}`,
    `Phone: ${p.phone || "(none, you do not give a phone)"}`,
    `Email: ${p.email ?? "(none)"}`,
    `Area: ${p.area || "(not given)"}`,
  ].join("\n");
  return `Your persona:
${persona}

Your behaviour notes: ${args.behaviour}

Current time in Dubai: ${args.dubaiNow}
Dates you may use: ${args.dates}

Conversation so far (your first message was sent already):
${renderTranscript(args.transcript)}

Write your next message to the assistant, or [END].`;
}

/** Normalises the model's answer: the message to send (if any) and whether the customer ends the chat. */
export function parseCustomerReply(raw: string): { message: string | null; end: boolean } {
  let text = raw.trim();
  const end = /\[END\]/i.test(text);
  text = text.replace(/\[END\]/gi, "").trim();
  // Models sometimes wrap the message in quotes or prefix it with a role label.
  text = text.replace(/^(customer|me)\s*:\s*/i, "").trim();
  if (/^["“].*["”]$/s.test(text)) text = text.slice(1, -1).trim();
  return { message: text.length > 0 ? text : null, end };
}
