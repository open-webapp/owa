import { CalendarFetchError, fetchEvents } from './fetch.js';
import { parseEvents } from './events.js';
import { getCandidateWindow } from './futureHorizon.js';
import { applyChanges } from './reconcile.js';
import type { CalendarFullWindow } from './storage.js';
import type { CalendarEvent } from './types.js';

export interface CalendarSyncResult {
  events: CalendarEvent[];
  syncToken?: string;
  /** True when a full (windowed) sync was performed. */
  full: boolean;
  fullWindow?: CalendarFullWindow;
}

export const FULL_SYNC_MAX_AGE_MS = 24 * 3600_000;

/** Syncs one calendar: incremental when a token exists, full (windowed) otherwise or on 410. */
export async function syncCalendar(args: {
  token: string;
  sourceId: string;
  calendarId: string;
  existing: CalendarEvent[];
  syncToken?: string;
  lastFullSyncAt?: number;
  fullWindow?: CalendarFullWindow;
  now: Date;
}): Promise<CalendarSyncResult> {
  const { token, sourceId, calendarId, existing, syncToken, lastFullSyncAt, fullWindow, now } = args;
  const ctx = { sourceId, calendarId };
  const window: CalendarFullWindow = { version: 1, ...getCandidateWindow(now) };
  const full = async (): Promise<CalendarSyncResult> => {
    const page = await fetchEvents(token, calendarId, { timeMin: window.start, timeMax: window.end });
    return { events: parseEvents(page.items, ctx), syncToken: page.nextSyncToken, full: true, fullWindow: window };
  };
  const stale = lastFullSyncAt === undefined || now.getTime() - lastFullSyncAt > FULL_SYNC_MAX_AGE_MS;
  const covered = fullWindow?.version === window.version
    && new Date(fullWindow.start).getTime() <= new Date(window.start).getTime()
    && new Date(fullWindow.end).getTime() >= new Date(window.end).getTime();
  if (!syncToken || stale || !covered) return full();
  try {
    const page = await fetchEvents(token, calendarId, { syncToken });
    return {
      events: applyChanges(existing, page.items, ctx),
      syncToken: page.nextSyncToken ?? syncToken,
      full: false,
    };
  } catch (e) {
    if (e instanceof CalendarFetchError && e.kind === 'gone') return full();
    throw e;
  }
}
