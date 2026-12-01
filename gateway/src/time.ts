/**
 * Booking time rules. Asia/Dubai is UTC+4 all year (no DST), so a fixed offset is exact.
 */
export const TIMEZONE = "Asia/Dubai";
const OFFSET_MS = 4 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const OPENING_MINUTE = 8 * 60; // first visit start 08:00
export const CLOSING_MINUTE = 19 * 60; // last visit start 19:00
export const MIN_LEAD_MS = 2 * HOUR;
export const MAX_AHEAD_MS = 30 * DAY;

const pad = (n: number) => String(n).padStart(2, "0");

export interface LocalSlot {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
}

/** Dubai-local date and time of an instant. */
export function toDubai(epochMs: number): LocalSlot & { minuteOfDay: number } {
  const d = new Date(epochMs + OFFSET_MS);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return { date, time, minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

/** Parses YYYY-MM-DD; returns null when the format is wrong or the day does not exist. */
export function parseDate(value: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null;
  return { y, m, d };
}

/** Parses HH:MM (also H:MM and HH:MM:00); returns minutes since midnight or null. */
export function parseTime(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})(?::00)?$/.exec(value);
  if (!match) return null;
  const [h, m] = [Number(match[1]), Number(match[2])];
  if (h > 23 || m > 59) return null;
  return h * 60 + m;
}

export function formatMinute(minuteOfDay: number): string {
  return `${pad(Math.floor(minuteOfDay / 60))}:${pad(minuteOfDay % 60)}`;
}

/** UTC epoch ms of a Dubai-local date + minute of day. */
export function slotStartUtcMs(date: string, minuteOfDay: number): number {
  const p = parseDate(date);
  if (!p) throw new Error(`Invalid date: ${date}`);
  return Date.UTC(p.y, p.m - 1, p.d, 0, minuteOfDay) - OFFSET_MS;
}

export function slotIso(slot: LocalSlot): string {
  return `${slot.date}T${slot.time}:00+04:00`;
}

/** Earliest bookable start: now + 2 h, rounded up to 15 minutes, moved into opening hours. */
export function earliestSlot(now: number): LocalSlot {
  const quarter = 15 * 60 * 1000;
  let t = Math.ceil((now + MIN_LEAD_MS) / quarter) * quarter;
  for (let i = 0; i < 3; i++) {
    const local = toDubai(t);
    if (local.minuteOfDay < OPENING_MINUTE) {
      t = slotStartUtcMs(local.date, OPENING_MINUTE);
    } else if (local.minuteOfDay > CLOSING_MINUTE) {
      t = slotStartUtcMs(local.date, OPENING_MINUTE) + DAY;
    } else {
      return { date: local.date, time: local.time };
    }
  }
  const local = toDubai(t);
  return { date: local.date, time: local.time };
}

const humanDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  weekday: "long",
  day: "numeric",
  month: "long",
});

/** "Wednesday 3 December at 10:00", relative words for today/tomorrow. */
export function describeSlot(slot: LocalSlot, now = Date.now()): string {
  const today = toDubai(now).date;
  const tomorrow = toDubai(now + DAY).date;
  const p = parseDate(slot.date);
  const day =
    slot.date === today
      ? "today"
      : slot.date === tomorrow
        ? "tomorrow"
        : p
          ? humanDate.format(new Date(Date.UTC(p.y, p.m - 1, p.d))).replace(",", "")
          : slot.date;
  return `${day} at ${slot.time}`;
}
