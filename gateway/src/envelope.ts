import { getService, type Service } from "./catalog";
import type { DeliveryStatus, RequestRow } from "./requests";
import { describeSlot, slotIso, TIMEZONE } from "./time";
import type { FieldError } from "./validate";

export type Status =
  | "created"
  | "duplicate"
  | "queued"
  | "invalid"
  | "service_unavailable"
  | "conflict"
  | "error"
  | "found"
  | "not_found";

export type Delivery = "delivered" | "queued" | "needs_attention";

export interface Envelope {
  ok: boolean;
  status: Status;
  request_id?: string;
  delivery?: Delivery;
  service?: { id: string; name: string };
  slot?: { date: string; time: string; timezone: string; iso: string };
  errors?: FieldError[];
  alternatives?: ReturnType<typeof publicService>[];
  differences?: string[];
  message_for_customer: string;
}

/** Outcomes that are answers about the customer's request (HTTP 200 in tool mode). */
export const BUSINESS_STATUSES: ReadonlySet<Status> = new Set([
  "created",
  "duplicate",
  "queued",
  "invalid",
  "service_unavailable",
  "conflict",
  "found",
  "not_found",
]);

export function publicService(s: Service) {
  return { id: s.id, name: s.name, price: s.price, duration: s.duration };
}

export function deliveryOf(status: DeliveryStatus): Delivery {
  return status === "delivered" ? "delivered" : status === "pending" ? "queued" : "needs_attention";
}

export function requestView(row: RequestRow) {
  const service = getService(row.service_id);
  return {
    request_id: row.id,
    delivery: deliveryOf(row.delivery_status),
    service: { id: service.id, name: service.name },
    slot: {
      date: row.slot_date,
      time: row.slot_time,
      timezone: TIMEZONE,
      iso: slotIso({ date: row.slot_date, time: row.slot_time }),
    },
  };
}

function when(row: RequestRow, now: number) {
  return `${describeSlot({ date: row.slot_date, time: row.slot_time }, now)} (Dubai time)`;
}

export function createdMessage(row: RequestRow, delivery: Delivery, now = Date.now()): string {
  const service = getService(row.service_id).name;
  if (delivery === "delivered") {
    return `Your ${service} request is registered under ${row.id} for ${when(row, now)}. Our team will call you shortly to confirm the visit.`;
  }
  if (delivery === "queued") {
    return `Your request is saved under ${row.id}, but it is not confirmed in our system yet. It will sync automatically and our team will call you to confirm the visit.`;
  }
  return `Your ${service} request is saved under ${row.id} for ${when(row, now)}. Our team will call you to confirm the details.`;
}

export function duplicateMessage(row: RequestRow, differences: string[], now = Date.now()): string {
  const service = getService(row.service_id).name;
  const base = `You already have a ${service} request for ${when(row, now)} under ${row.id}, so we did not create a second one.`;
  return differences.length > 0
    ? `${base} We kept the details of the original request; our team can update them when they call.`
    : base;
}

const FIELD_LABEL: Record<string, string> = {
  service_id: "the service",
  customer_name: "the name",
  phone: "the phone number",
  email: "the email",
  preferred_date: "the date",
  preferred_time: "the time",
  area: "the area",
  notes: "the notes",
  conversation_id: "the conversation id",
  idempotency_key: "the Idempotency-Key header",
};

const CODE_REASON: Record<string, string> = {
  required: "missing",
  invalid_type: "not text",
  invalid_format: "in the wrong format",
  invalid_date: "not a real date",
  invalid_phone: "not a valid number",
  invalid_email: "not valid",
  invalid_name: "without letters",
  unknown_service: "not one of our services",
  outside_hours: "outside 08:00-19:00",
  in_the_past: "already passed",
  too_soon: "less than 2 hours from now",
  too_far: "more than 30 days ahead",
  too_short: "too short",
  too_long: "too long",
};

export function invalidMessage(errors: FieldError[]): string {
  const first = errors[0];
  if (errors.length === 1 && first) return first.message;
  const parts = errors.map(
    (e) => `${FIELD_LABEL[e.field] ?? e.field} (${CODE_REASON[e.code] ?? e.code.replace(/_/g, " ")})`,
  );
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
  return `A few details need fixing: ${list}.`;
}

export function unavailableMessage(service: Service, reason: string | null, alternatives: Service[]): string {
  const head = `Sorry, ${service.name} is temporarily unavailable${reason ? ` (${reason})` : ""}.`;
  if (alternatives.length === 0) return `${head} Please try again later.`;
  const names = alternatives.map((s) => s.name);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0];
  return `${head} We can book ${list} instead.`;
}

export const ERROR_MESSAGE =
  "Sorry, something went wrong on our side and the request was not saved. Please try again in a minute.";
