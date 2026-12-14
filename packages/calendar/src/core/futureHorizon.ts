import { getCalendarEventKey, getRollingWindow } from './events.js';
import type { CalendarEvent, RsvpStatus } from './types.js';

/** Exact calendar dates represent local midnights, never UTC instants. */
function localMidnight(value: string | undefined): number {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(0, 0, 0, 0);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? date.getTime() : NaN;
}

/** Invalid/missing or reversed bounds cannot supply a qualifying occurrence. */
export function getEventBounds(event: CalendarEvent): { start: number; end: number } | null {
  const start = event.isAllDay ? localMidnight(event.start.date)
    : event.start.dateTime ? new Date(event.start.dateTime).getTime() : NaN;
  const end = event.isAllDay ? localMidnight(event.end.date)
    : event.end.dateTime ? new Date(event.end.dateTime).getTime() : NaN;
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null;
}

export function getCandidateWindow(now: Date): { start: string; end: string } {
  const year = now.getFullYear() + 1;
  const month = now.getMonth();
  const lastDay = new Date(year, month + 1, 0).getDate();
  const end = new Date(year, month, Math.min(now.getDate(), lastDay) + 1);
  return { start: getRollingWindow(now).start, end: end.toISOString() };
}

export function overlapsEventWindow(event: CalendarEvent, start: number, end: number): boolean {
  const bounds = getEventBounds(event);
  return bounds !== null && bounds.end > start && bounds.start < end;
}

/** Candidates are already selected by the controller; RSVP is effective pane state. */
export function getFutureHorizon(
  events: readonly CalendarEvent[], selected: ReadonlySet<RsvpStatus>, now: Date,
): { endExclusive: Date; futureMatchCount: number } {
  const window = getCandidateWindow(now);
  const start = new Date(window.start).getTime();
  const cap = new Date(window.end).getTime();
  const baseline = new Date(getRollingWindow(now).end).getTime();
  const seen = new Set<string>();
  const starts: number[] = [];
  for (const event of events) {
    const bounds = getEventBounds(event);
    if (!bounds || bounds.end <= start || bounds.start >= cap || bounds.end <= now.getTime()
      || !selected.has(event.selfResponseStatus)) continue;
    const key = getCalendarEventKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    starts.push(bounds.start);
  }
  starts.sort((a, b) => a - b);
  let end = cap;
  if (starts.filter((value) => value < baseline).length >= 100) end = baseline;
  else if (starts.length >= 100) {
    const hundredth = new Date(starts[99]);
    const nextMidnight = new Date(hundredth.getFullYear(), hundredth.getMonth(), hundredth.getDate() + 1);
    end = Math.min(cap, Math.max(baseline, nextMidnight.getTime()));
  }
  return { endExclusive: new Date(end), futureMatchCount: starts.filter((value) => value < end).length };
}
