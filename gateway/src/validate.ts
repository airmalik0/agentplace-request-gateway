import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import { findService, SERVICES, type ServiceId } from "./catalog";
import {
  CLOSING_MINUTE,
  describeSlot,
  earliestSlot,
  formatMinute,
  MAX_AHEAD_MS,
  MIN_LEAD_MS,
  OPENING_MINUTE,
  parseDate,
  parseTime,
  slotStartUtcMs,
  toDubai,
} from "./time";

export interface FieldError {
  field: string;
  code: string;
  /** Plain English the agent can relay to the customer. */
  message: string;
}

export interface ValidRequest {
  service_id: ServiceId;
  customer_name: string;
  phone_e164: string;
  email: string | null;
  area: string | null;
  notes: string | null;
  conversation_id: string | null;
  slot_date: string;
  slot_time: string;
  slot_start_utc_ms: number;
}

export type ValidationResult = { ok: true; value: ValidRequest } | { ok: false; errors: FieldError[] };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LETTER = /\p{L}/u;

const serviceList = SERVICES.map((s) => `${s.id} (${s.name})`).join(", ");

/**
 * Reads one text field. Missing, null and blank all mean "not provided".
 * Numbers are accepted where a model might send one (a phone number).
 */
function text(body: Record<string, unknown>, field: string, errors: FieldError[], allowNumber = false) {
  const raw = body[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number" && allowNumber) return String(raw);
  if (typeof raw !== "string") {
    errors.push({ field, code: "invalid_type", message: `The ${label(field)} must be text.` });
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function label(field: string): string {
  return field.replace(/_/g, " ");
}

function required(field: string, message: string): FieldError {
  return { field, code: "required", message };
}

function maxLength(field: string, value: string | undefined, max: number, errors: FieldError[]) {
  if (value !== undefined && value.length > max) {
    errors.push({
      field,
      code: "too_long",
      message: `The ${label(field)} is too long (${value.length} characters); the limit is ${max}.`,
    });
    return false;
  }
  return true;
}

/** Normalises a phone number to E.164 with the UAE as the default region; null when not a valid number. */
export function normalizePhone(input: string): string | null {
  const parsed = parsePhoneNumberFromString(input, { defaultCountry: "AE" });
  return parsed?.isValid() ? parsed.number : null;
}

/**
 * Validates the flat request body and reports every problem at once, so the agent can ask
 * the customer for everything that is missing in one turn. Unknown fields are ignored.
 */
export function validateRequest(body: unknown, now = Date.now()): ValidationResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      ok: false,
      errors: [{ field: "body", code: "invalid_body", message: "The request body must be a JSON object." }],
    };
  }
  const b = body as Record<string, unknown>;
  const errors: FieldError[] = [];

  const serviceRaw = text(b, "service_id", errors);
  const service = serviceRaw ? findService(serviceRaw.toLowerCase()) : undefined;
  if (serviceRaw === undefined) {
    if (!errors.some((e) => e.field === "service_id"))
      errors.push(required("service_id", `Please choose a service: ${serviceList}.`));
  } else if (!service) {
    errors.push({
      field: "service_id",
      code: "unknown_service",
      message: `"${serviceRaw}" is not one of our services. Please choose one of: ${serviceList}.`,
    });
  }

  const name = text(b, "customer_name", errors);
  if (name === undefined) {
    if (!errors.some((e) => e.field === "customer_name"))
      errors.push(required("customer_name", "Please tell us the customer's name."));
  } else if (name.length < 2) {
    errors.push({
      field: "customer_name",
      code: "too_short",
      message: "The name must be at least 2 characters.",
    });
  } else if (maxLength("customer_name", name, 80, errors) && !LETTER.test(name)) {
    errors.push({ field: "customer_name", code: "invalid_name", message: "The name must contain letters." });
  }

  const phoneRaw = text(b, "phone", errors, true);
  const phone = phoneRaw === undefined ? null : normalizePhone(phoneRaw);
  if (phoneRaw === undefined) {
    if (!errors.some((e) => e.field === "phone"))
      errors.push(required("phone", "Please give a phone number so our team can confirm the visit."));
  } else if (!phone) {
    errors.push({
      field: "phone",
      code: "invalid_phone",
      message:
        "That phone number does not look valid. Please give a UAE number like 050 123 4567, or an international number starting with +.",
    });
  }

  const email = text(b, "email", errors);
  if (email !== undefined && maxLength("email", email, 254, errors) && !EMAIL.test(email)) {
    errors.push({
      field: "email",
      code: "invalid_email",
      message: "That email address does not look valid.",
    });
  }

  const area = text(b, "area", errors);
  maxLength("area", area, 80, errors);
  const notes = text(b, "notes", errors);
  maxLength("notes", notes, 500, errors);
  const conversationId = text(b, "conversation_id", errors);
  maxLength("conversation_id", conversationId, 128, errors);

  const slot = validateSlot(b, errors, now);

  if (errors.length > 0 || !service || !name || !phone || !slot) return { ok: false, errors };
  return {
    ok: true,
    value: {
      service_id: service.id,
      customer_name: name.replace(/\s+/g, " "),
      phone_e164: phone,
      email: email?.toLowerCase() ?? null,
      area: area ?? null,
      notes: notes ?? null,
      conversation_id: conversationId ?? null,
      slot_date: slot.date,
      slot_time: slot.time,
      slot_start_utc_ms: slot.startUtcMs,
    },
  };
}

function validateSlot(b: Record<string, unknown>, errors: FieldError[], now: number) {
  const dateRaw = text(b, "preferred_date", errors);
  const timeRaw = text(b, "preferred_time", errors);
  const today = toDubai(now).date;
  const earliest = earliestSlot(now);
  const latest = toDubai(now + MAX_AHEAD_MS);

  let date: string | undefined;
  if (dateRaw === undefined) {
    if (!errors.some((e) => e.field === "preferred_date"))
      errors.push(required("preferred_date", "Please choose a date for the visit."));
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
    errors.push({
      field: "preferred_date",
      code: "invalid_format",
      message: "The date must be in YYYY-MM-DD format, for example 2026-12-24.",
    });
  } else if (!parseDate(dateRaw)) {
    errors.push({ field: "preferred_date", code: "invalid_date", message: `${dateRaw} is not a real date.` });
  } else if (dateRaw < today) {
    errors.push({
      field: "preferred_date",
      code: "in_the_past",
      message: `That date is in the past. The earliest visit we can book is ${describeSlot(earliest, now)}.`,
    });
  } else if (dateRaw > latest.date) {
    errors.push({
      field: "preferred_date",
      code: "too_far",
      message: `We book up to 30 days ahead, so the latest date is ${latest.date}.`,
    });
  } else {
    date = dateRaw;
  }

  let minute: number | undefined;
  if (timeRaw === undefined) {
    if (!errors.some((e) => e.field === "preferred_time"))
      errors.push(
        required("preferred_time", "Please choose a time for the visit (between 08:00 and 19:00)."),
      );
  } else {
    const parsed = parseTime(timeRaw);
    if (parsed === null) {
      errors.push({
        field: "preferred_time",
        code: "invalid_format",
        message: "The time must be in 24-hour HH:MM format, for example 14:30.",
      });
    } else if (parsed < OPENING_MINUTE || parsed > CLOSING_MINUTE) {
      errors.push({
        field: "preferred_time",
        code: "outside_hours",
        message: `Visits start between ${formatMinute(OPENING_MINUTE)} and ${formatMinute(CLOSING_MINUTE)} (Dubai time), every day.`,
      });
    } else {
      minute = parsed;
    }
  }

  if (date === undefined || minute === undefined) return null;
  const startUtcMs = slotStartUtcMs(date, minute);
  const when = describeSlot(earliest, now);
  if (startUtcMs <= now) {
    errors.push({
      field: "preferred_time",
      code: "in_the_past",
      message: `That time has already passed. The earliest visit we can book is ${when}.`,
    });
    return null;
  }
  if (startUtcMs < now + MIN_LEAD_MS) {
    errors.push({
      field: "preferred_time",
      code: "too_soon",
      message: `We need at least 2 hours' notice. The earliest visit we can book is ${when}.`,
    });
    return null;
  }
  if (startUtcMs > now + MAX_AHEAD_MS) {
    errors.push({
      field: "preferred_date",
      code: "too_far",
      message: `We book up to 30 days ahead, so the latest start is ${latest.date} at ${latest.time}.`,
    });
    return null;
  }
  return { date, time: formatMinute(minute), startUtcMs };
}
