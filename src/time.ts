/** Jobber returns times in UTC and takes them as a local time plus a time zone. People think in the business's time zone. */
import { z } from 'zod';
import { badInput } from './jobber/errors';

/** A day and time without a zone, e.g. "2026-12-21T09:00". */
export const LocalTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Use a local time like 2026-12-21T09:00')
  .refine((value) => new Date(`${value}Z`).toString() !== 'Invalid Date' && new Date(`${value}Z`).toISOString().startsWith(value), 'That is not a real date and time');

export function isTimezone(zone: string | undefined): boolean {
  if (!zone?.includes('/') && zone !== 'UTC') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The local time in `zone`, e.g. "2026-12-21T09:00". */
export function toLocal(ms: number, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    })
      .formatToParts(ms)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** The moment a local time stands for. Refuses times that the clock skips in spring. */
export function toInstant(local: string, zone: string): number {
  const asUtc = Date.parse(`${local}Z`);
  let guess = asUtc;
  for (let i = 0; i < 3; i++) guess = asUtc - (Date.parse(`${toLocal(guess, zone)}Z`) - guess);
  if (toLocal(guess, zone) !== local) throw badInput(`${local} does not exist in ${zone}, because the clock changes then`);
  return guess;
}

/** When a day begins. In a few zones the clock jumps from midnight to 1 AM once a year. */
export function startOfDay(date: string, zone: string): number {
  try {
    return toInstant(`${date}T00:00`, zone);
  } catch {
    return toInstant(`${date}T01:00`, zone);
  }
}

/** What Jobber's LocalDateTimeAttributes input takes. */
export const toJobberInput = (local: string, timezone: string) => ({ date: local.slice(0, 10), time: `${local.slice(11)}:00`, timezone });

const day = (ms: number, timeZone: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(ms);
const clock = (ms: number, timeZone: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(ms).replace(/\s/g, ' ');

/** "Mon, Dec 21, 2026, 9:00 AM" */
export const showMoment = (ms: number, zone: string) => `${day(ms, zone)}, ${clock(ms, zone)}`;

/** "Mon, Dec 21, 2026, 9:00 AM to 11:00 AM" */
export function showSchedule({ startAt, endAt, allDay }: { startAt: string | null; endAt: string | null; allDay?: boolean }, zone: string): string {
  if (!startAt) return 'Not scheduled';
  const start = Date.parse(startAt);
  const end = endAt ? Date.parse(endAt) : start;
  const sameDay = day(start, zone) === day(end, zone);
  if (allDay) return `${day(start, zone)}${sameDay ? '' : ` to ${day(end, zone)}`}, any time`;
  return `${day(start, zone)}, ${clock(start, zone)} to ${sameDay ? '' : `${day(end, zone)}, `}${clock(end, zone)}`;
}
