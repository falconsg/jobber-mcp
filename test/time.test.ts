import { describe, expect, it } from 'vitest';
import { isTimezone, LocalTime, showSchedule, startOfDay, toInstant, toLocal } from '../src/time';

const DENVER = 'America/Denver';

describe('local times', () => {
  it('turns a local time into a moment, in winter and in summer', () => {
    expect(new Date(toInstant('2026-12-21T09:00', DENVER)).toISOString()).toBe('2026-12-21T16:00:00.000Z');
    expect(new Date(toInstant('2026-07-21T09:00', DENVER)).toISOString()).toBe('2026-07-21T15:00:00.000Z');
    expect(new Date(toInstant('2026-07-21T09:00', 'Australia/Sydney')).toISOString()).toBe('2026-07-20T23:00:00.000Z');
    expect(toLocal(Date.parse('2026-12-21T07:00:00Z'), DENVER)).toBe('2026-12-21T00:00');
  });

  it('works right around a clock change and refuses a time the clock skips', () => {
    expect(new Date(toInstant('2026-03-08T01:30', DENVER)).toISOString()).toBe('2026-03-08T08:30:00.000Z');
    expect(new Date(toInstant('2026-03-08T03:30', DENVER)).toISOString()).toBe('2026-03-08T09:30:00.000Z');
    expect(() => toInstant('2026-03-08T02:30', DENVER)).toThrow('does not exist');
  });

  it('finds the start of a day, also when the clock skips midnight', () => {
    expect(toLocal(startOfDay('2026-12-21', DENVER), DENVER)).toBe('2026-12-21T00:00');
    expect(toLocal(startOfDay('2027-09-05', 'America/Santiago'), 'America/Santiago')).toBe('2027-09-05T01:00');
  });

  it('accepts only real dates and times', () => {
    for (const value of ['2026-02-30T09:00', '2026-12-21', '2026-12-21T25:00', '2026-12-21T09:00Z', 'tomorrow']) {
      expect(LocalTime.safeParse(value).success, value).toBe(false);
    }
    expect(LocalTime.safeParse('2026-12-21T09:00').success).toBe(true);
  });

  it('shows a schedule in words', () => {
    const show = (startAt: string | null, endAt: string | null, allDay = false) => showSchedule({ startAt, endAt, allDay }, DENVER);
    expect(show('2026-12-21T16:00:00Z', '2026-12-21T18:30:00Z')).toBe('Mon, Dec 21, 2026, 9:00 AM to 11:30 AM');
    expect(show('2026-12-21T16:00:00Z', '2026-12-22T18:00:00Z')).toBe('Mon, Dec 21, 2026, 9:00 AM to Tue, Dec 22, 2026, 11:00 AM');
    expect(show('2026-12-21T07:00:00Z', '2026-12-22T06:59:59Z', true)).toBe('Mon, Dec 21, 2026, any time');
    expect(show(null, null)).toBe('Not scheduled');
  });

  it('knows a time zone from something else', () => {
    expect([DENVER, 'UTC', 'America/Argentina/Buenos_Aires'].every(isTimezone)).toBe(true);
    expect(['', undefined, 'Denver', 'MST', 'America/Nowhere'].some(isTimezone)).toBe(false);
  });
});
