// What: pure date helpers (differences, adding hours, reading dates written on documents, display formatting).
// Who calls it: domain rules that receive `now` as a parameter, and pages that show dates.
// To extend: add helpers here. Never call `new Date()` or `Date.now()` in domain code: time comes from the Clock.

import { Temporal } from "@js-temporal/polyfill";

export const DEFAULT_TIME_ZONE = "Asia/Singapore";
// Only the dated offline KPI replay uses a fixed offset.
export const BUSINESS_UTC_OFFSET_HOURS = 8;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * HOUR_MS);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/** Hours from `from` to `to`, as a decimal number (negative when `to` is earlier). */
export function hoursBetween(from: Date, to: Date): number {
  return (to.getTime() - from.getTime()) / HOUR_MS;
}

/** Whole days from `from` to `to`, rounded down. 47 hours is 1 day. Never negative. */
export function wholeDaysBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / DAY_MS));
}

/**
 * Reads a date written on a document and returns it as YYYY-MM-DD, or null when it cannot be read.
 * Understands "2026-11-10", "10 Nov 2026", "10 November 2026", "Nov 10, 2026", "Wed Oct 28 2026",
 * "10/11/2026" and "10-11-2026" (day first, as in Singapore), and "9/21/2026" only when the day cannot be a month.
 */
export function parseDateText(text: string | null | undefined): string | null {
  if (!text) return null;
  // A weekday in front ("Wed Oct 28 2026") adds nothing.
  const value = text.trim().replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+/i, "");

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (iso) return toIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const dayMonthName = /^(\d{1,2})[ -]([A-Za-z]{3,9})[ -](\d{4})$/.exec(value);
  if (dayMonthName) {
    const month = monthNumber(dayMonthName[2]);
    return month ? toIsoDate(Number(dayMonthName[3]), month, Number(dayMonthName[1])) : null;
  }

  const monthNameDay = /^([A-Za-z]{3,9}) (\d{1,2}),? (\d{4})$/.exec(value);
  if (monthNameDay) {
    const month = monthNumber(monthNameDay[1]);
    return month ? toIsoDate(Number(monthNameDay[3]), month, Number(monthNameDay[2])) : null;
  }

  const numeric = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value);
  if (numeric) {
    const [first, second, year] = [Number(numeric[1]), Number(numeric[2]), Number(numeric[3])];
    // Day first is the rule. Month first only when the second number cannot be a month (Spectra's printouts use both).
    if (second > 12 && first <= 12) return toIsoDate(year, first, second);
    return toIsoDate(year, second, first);
  }

  return null;
}

function monthNumber(name: string): number | null {
  const index = MONTHS.findIndex((month) => name.toLowerCase().startsWith(month.toLowerCase()));
  return index === -1 ? null : index + 1;
}

function toIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  // Rejects impossible dates such as 31 February (JavaScript would roll them over).
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The instant a YYYY-MM-DD business day starts (00:00 in the business time zone). */
export function startOfBusinessDay(isoDate: string, timeZone = DEFAULT_TIME_ZONE): Date {
  return new Date(Temporal.PlainDate.from(isoDate).toZonedDateTime(timeZone).epochMilliseconds);
}

/** The next local midnight can be 23 or 25 hours away. */
export function endOfBusinessDay(isoDate: string, timeZone = DEFAULT_TIME_ZONE): Date {
  return startOfBusinessDay(shiftDate(isoDate, 1), timeZone);
}

export function shiftDate(isoDate: string, days: number): string {
  return Temporal.PlainDate.from(isoDate).add({ days }).toString();
}

function inZone(date: Date, timeZone: string) {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(timeZone);
}

export function businessDate(date: Date, timeZone = DEFAULT_TIME_ZONE): string {
  return inZone(date, timeZone).toPlainDate().toString();
}

/** "16 Nov 2026" from a Date or a YYYY-MM-DD string. */
export function formatDate(value: Date | string | null | undefined, timeZone = DEFAULT_TIME_ZONE): string {
  if (!value) return "";
  const isoDate = typeof value === "string" ? value : businessDate(value, timeZone);
  const [year, month, day] = isoDate.split("-").map(Number);
  if (!year || !month || !day) return String(value);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** "16 Nov 2026, 09:05" in the business time zone. The same text on server and browser. */
export function formatDateTime(date: Date | null | undefined, timeZone = DEFAULT_TIME_ZONE): string {
  if (!date) return "";
  const local = inZone(date, timeZone);
  const hm = [local.hour, local.minute].map(n => String(n).padStart(2, "0")).join(":");
  return formatDate(local.toPlainDate().toString()) + ", " + hm;
}

export function describeTimeUntil(target: Date, now: Date): string {
  const hours = hoursBetween(now, target);
  const size = Math.abs(hours);
  const amount = size < 48 ? `${Math.max(1, Math.round(size))} hour${Math.round(size) === 1 ? "" : "s"}` : `${Math.round(size / 24)} days`;
  return hours >= 0 ? `in ${amount}` : `${amount} ago`;
}
