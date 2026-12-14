import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { CalendarEvent, RsvpStatus, Source } from '../core/types.js';
import type { CalendarController } from '../core/controller.js';
import {
  filterByRsvp,
  groupByDay,
  getOrganizerLabel,
  formatDayHeader,
  formatRibbonLabel,
  isEventCurrent,
  findNextUpcomingEvent,
  getCalendarEventKey,
  DEFAULT_RSVP_STATUSES,
} from '../core/events.js';
import { GroupedCalendarSelector } from './CalendarSelector.js';
import { EventDetails } from './EventDetails.js';
import { WeekStrip } from './WeekStrip.js';
import { getCandidateWindow, getEventBounds, getFutureHorizon, overlapsEventWindow } from '../core/futureHorizon.js';

export type RsvpSelection = Set<RsvpStatus>;

function nextRsvpSelection(
  selection: ReadonlySet<RsvpStatus>,
  status: RsvpStatus,
  saved: ReadonlySet<RsvpStatus> | null,
): { next: RsvpSelection; saved: RsvpSelection | null } {
  const isUnacceptedOnly = selection.size === 1 && selection.has('needsAction');
  if (status === 'needsAction') {
    if (isUnacceptedOnly) {
      return { next: new Set(saved ?? DEFAULT_RSVP_STATUSES), saved: null };
    }
    if (!selection.has('needsAction')) {
      return { next: new Set(['needsAction']), saved: new Set(selection) };
    }
  } else if (isUnacceptedOnly) {
    return { next: new Set([status]), saved: null };
  }

  const next = new Set(selection);
  if (next.has(status)) {
    next.delete(status);
  } else {
    next.add(status);
  }
  return { next: next.size === 0 ? new Set(DEFAULT_RSVP_STATUSES) : next, saved: null };
}

const SOURCE_COLORS = ['#4285f4', '#ea4335', '#34a853', '#fbbc04', '#a142f4', '#00acc1', '#ff7043', '#8d6e63'];

export interface CalendarPaneProps {
  /**
   * Optional host lookup by attendee/organizer email (as given by the event). A returned `name` wins
   * over the event displayName; an avatar renders only when `photoUrl` is returned. Absent = unchanged.
   */
  resolveContact?: (email: string) => { name?: string; photoUrl?: string } | undefined;
  theme?: 'system' | 'light' | 'dark';
  sources: Source[];
  controller: CalendarController;
  selectedRsvpStatuses: RsvpSelection;
  onRsvpStatusesChange: (next: RsvpSelection) => void;
  renderEventAction?: (event: CalendarEvent) => ReactNode;
  emptyState?: ReactNode;
  sourceNotice?: (source: Source) => ReactNode;
  onClose?: () => void;
  /** Whether Google Calendar is connected. Defaults to `sources.length > 0`. */
  connected?: boolean;
  /** Whether the connection needs reauthorization. Defaults to all sources being 'needs-scope'. */
  needsReauth?: boolean;
  onConnect?: () => void;
  onReconnect?: () => void;
  /** Window name used for the event popup. */
  popupName?: string;
  /**
   * Optional host-provided RSVP writer. When present, the event details overlay shows a
   * "Change RSVP" row. The package never writes to Google itself; the host performs the write.
   * `comment` is the optional trimmed note to the organizer (omitted when empty); hosts may pass it
   * to Google `attendees[].comment`.
   */
  onRsvpChange?: (event: CalendarEvent, status: RsvpStatus, comment?: string) => Promise<void>;
}

export const RSVP_PENDING_TIMEOUT_MS = 60000;

export const RSVP_CHIPS: { status: RsvpStatus; label: string; path: string }[] = [
  {
    status: 'accepted',
    label: 'Accepted',
    path: 'M5 13l4 4L19 7',
  },
  {
    status: 'tentative',
    label: 'Maybe',
    path: 'M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z',
  },
  {
    status: 'declined',
    label: 'Declined',
    path: 'M6 18L18 6M6 6l12 12',
  },
  {
    status: 'needsAction',
    label: 'Unaccepted',
    path: 'M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z',
  },
];

export function RsvpGlyph({ path, size = 16, strokeWidth = 2.2 }: { path: string; size?: number; strokeWidth?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path d={path} stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function RsvpStatusIcon({ status }: { status: CalendarEvent['selfResponseStatus'] }) {
  const glyph = RSVP_CHIPS.find((chip) => chip.status === status) ?? RSVP_CHIPS[3];
  return (
    <span className={`calendar-event-rsvp calendar-event-rsvp--${glyph.status}`} role="img" aria-label={glyph.status} title={glyph.status}>
      <RsvpGlyph path={glyph.path} size={14} strokeWidth={2.4} />
    </span>
  );
}

const DEFAULT_POPUP_NAME = 'notesdiary-cal-event';
const POPUP_W = 560;
const POPUP_H = 760;

function openEventPopup(url: string, popupRef: { current: Window | null }, popupName: string): void {
  const existingPopup = popupRef.current;
  if (existingPopup && !existingPopup.closed) {
    try {
      existingPopup.location = url;
      existingPopup.focus();
      return;
    } catch {
      popupRef.current = null;
    }
  }

  const left = Math.max(0, Math.round((window.screenX ?? 0) + (window.outerWidth - POPUP_W) / 2));
  const top = Math.max(0, Math.round((window.screenY ?? 0) + (window.outerHeight - POPUP_H) / 2));
  const popup = window.open(
    url,
    popupName,
    `popup,width=${POPUP_W},height=${POPUP_H},left=${left},top=${top}`
  );
  if (!popup) {
    window.open(url, '_blank');
    return;
  }
  popupRef.current = popup;
  try {
    popup.opener = null;
  } catch {
    // ignore
  }
  popup.focus();
}

function toIsoDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dayParity(dateKey: string): 'even' | 'odd' {
  const [y, m, d] = dateKey.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000) % 2 === 0 ? 'even' : 'odd';
}

function formatTimeOfDay(dateTime: string): string {
  const d = new Date(dateTime);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export function formatTimeRange(event: CalendarEvent): string {
  const startDateTime = event.start.dateTime;
  const endDateTime = event.end.dateTime;
  if (!startDateTime) return '';
  const start = formatTimeOfDay(startDateTime);
  if (!endDateTime) return start;
  return `${start} – ${formatTimeOfDay(endDateTime)}`;
}

function usableUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  return trimmed === '' ? null : trimmed;
}

export function CalendarPane(props: CalendarPaneProps) {
  const { sources, controller, selectedRsvpStatuses, theme = 'system' } = props;
  const popupName = props.popupName ?? DEFAULT_POPUP_NAME;
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const unsubscribe = controller.subscribe(() => setVersion((v) => v + 1));
    setVersion((v) => v + 1);
    return unsubscribe;
  }, [controller]);
  useEffect(() => {
    if (typeof controller.hydrate === 'function') void Promise.resolve(controller.hydrate()).catch(() => {});
  }, [controller]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const serverEvents = useMemo(() => controller.getEvents(), [controller, version]);
  // Read range provenance from the same publication as the event snapshot.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rangeMetadata = useMemo(() => controller.getEventRangeMetadata?.(), [controller, version]);
  const [overrides, setOverrides] = useState<Map<string, RsvpStatus>>(() => new Map());
  const events = useMemo(
    () =>
      overrides.size === 0
        ? serverEvents
        : serverEvents.map((e) => {
            const o = overrides.get(getCalendarEventKey(e));
            return o ? { ...e, selfResponseStatus: o } : e;
          }),
    [serverEvents, overrides],
  );
  const [rsvpPending, setRsvpPending] = useState(false);
  const [rsvpError, setRsvpError] = useState(false);
  const rsvpPendingRef = useRef(false);
  const rsvpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const detailKeyRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rsvpTimerRef.current) clearTimeout(rsvpTimerRef.current);
    };
  }, []);
  // Server truth wins: a refresh delivering a key clears its override.
  useEffect(() => {
    setOverrides((prev) => {
      if (prev.size === 0) return prev;
      const keys = new Set(serverEvents.map(getCalendarEventKey));
      const next = new Map(prev);
      let changed = false;
      for (const k of prev.keys()) if (keys.has(k)) { next.delete(k); changed = true; }
      return changed ? next : prev;
    });
  }, [serverEvents]);
  const statuses = controller.getSourceStatus();
  const connected = props.connected ?? sources.length > 0;
  const ctrlState =
    typeof controller.getState === 'function'
      ? controller.getState()
      : { loading: false, error: false, deferred: false, lastSyncAt: null };
  const multi = sources.length >= 2;
  const needsScopeSources = sources.filter((s) => statuses[s.id] === 'needs-scope');
  const needsReauth = connected && (props.needsReauth ?? (sources.length > 0 && needsScopeSources.length === sources.length));
  const sourceColor = (id: string) => SOURCE_COLORS[Math.max(0, sources.findIndex((s) => s.id === id)) % SOURCE_COLORS.length];
  const sourceEmail = (id: string) => sources.find((s) => s.id === id)?.email ?? '';
  const [now, setNow] = useState(() => new Date());
  const todayIso = toIsoDate(now);
  const [selectedDay, setSelectedDay] = useState(todayIso);
  const dayHeaderRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const timedEventRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const hasScrolledForEventsRef = useRef(false);
  const paneRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<Window | null>(null);
  const anchorSnapshotRef = useRef<{ anchor: string; offsets: Map<string, number> } | null>(null);
  const didMountRsvpRef = useRef(false);
  const savedRsvpRef = useRef<RsvpSelection | null>(null);
  const [detail, setDetail] = useState<{ snapshot: CalendarEvent; trigger: HTMLElement } | null>(null);
  const detailKey = detail ? getCalendarEventKey(detail.snapshot) : null;
  detailKeyRef.current = detailKey;
  useEffect(() => {
    setRsvpPending(false);
    setRsvpError(false);
  }, [detailKey]);

  function handleRsvpChange(_event: CalendarEvent, status: RsvpStatus, comment?: string) {
    const onRsvpChange = props.onRsvpChange;
    const raw = detail?.snapshot;
    if (!onRsvpChange || !raw || rsvpPendingRef.current) return;
    const key = getCalendarEventKey(raw);
    const rollback = () =>
      setOverrides((m) => {
        if (!m.has(key)) return m;
        const n = new Map(m);
        n.delete(key);
        return n;
      });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (rsvpTimerRef.current) clearTimeout(rsvpTimerRef.current);
      rsvpTimerRef.current = null;
      rsvpPendingRef.current = false;
      if (!mountedRef.current) return;
      if (!ok) rollback();
      if (detailKeyRef.current === key) {
        setRsvpPending(false);
        setRsvpError(!ok);
      }
    };
    rsvpPendingRef.current = true;
    setRsvpPending(true);
    setRsvpError(false);
    setOverrides((m) => new Map(m).set(key, status));
    rsvpTimerRef.current = setTimeout(() => finish(false), RSVP_PENDING_TIMEOUT_MS);
    let p: Promise<void>;
    try {
      p = Promise.resolve(onRsvpChange(raw, status, comment));
    } catch {
      p = Promise.reject(new Error('rsvp failed'));
    }
    p.then(() => finish(true), () => finish(false));
  }

  function closeDetail(returnFocus: boolean) {
    const trigger = detail?.trigger;
    setDetail(null);
    if (returnFocus && trigger) trigger.focus();
  }

  // Refresh with the same key updates the snapshot; a vanished key keeps the last snapshot.
  useEffect(() => {
    if (detailKey === null) return;
    const fresh = serverEvents.find((e) => getCalendarEventKey(e) === detailKey);
    if (fresh) setDetail((d) => (d && d.snapshot !== fresh ? { ...d, snapshot: fresh } : d));
  }, [serverEvents, detailKey]);

  const selectionSignature = sources
    .map((s) => `${s.id}:${[...controller.getSelectedIds(s.id)].sort().join(',')}`)
    .join('|');
  const rsvpSignature = [...selectedRsvpStatuses].sort().join(',');
  const [legacyRange, setLegacyRange] = useState<{
    controller: CalendarController; selection: string; dates: string[]; excluded: Set<string>;
  } | null>(null);
  const activeLegacyRange = legacyRange?.controller === controller && legacyRange.selection === selectionSignature
    ? legacyRange : null;
  useEffect(() => {
    // Old controllers cannot identify pre-mount extras. Track only successful loads in this pane,
    // and forget manual-only identities once they leave the available snapshot.
    setLegacyRange((previous) => {
      if (!previous) return previous;
      if (previous.controller !== controller || previous.selection !== selectionSignature) return null;
      const available = new Set(serverEvents.map(getCalendarEventKey));
      const excluded = new Set([...previous.excluded].filter((key) => available.has(key)));
      return excluded.size === previous.excluded.size ? previous : { ...previous, excluded };
    });
  }, [controller, selectionSignature, serverEvents]);
  const [loadingDay, setLoadingDay] = useState<string | null>(null);
  const dayLoadRef = useRef<object | null>(null);
  const [loadedDay, setLoadedDay] = useState<string | null>(null);
  useEffect(() => {
    setLoadingDay(null);
    setLoadedDay(null);
    return () => { dayLoadRef.current = null; };
  }, [controller, selectionSignature, rsvpSignature]);
  const didMountFilterRef = useRef(false);
  useEffect(() => {
    if (!didMountFilterRef.current) {
      didMountFilterRef.current = true;
      return;
    }
    setDetail(null);
  }, [selectionSignature, rsvpSignature]);

  function renderTitle(event: CalendarEvent) {
    const titleSpan = <span className="calendar-event-title">{event.summary}</span>;
    if (usableUrl(event.htmlLink) !== null) {
      return (
        <a
          className="calendar-event-title-link"
          href={event.htmlLink}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
              e.preventDefault();
              openDetail(e, event);
            }
          }}
        >
          {titleSpan}
        </a>
      );
    }
    return (
      <button type="button" className="calendar-event-title-link" onClick={(e) => openDetail(e, event)}>
        {titleSpan}
      </button>
    );
  }

  function openDetail(e: { currentTarget: HTMLElement }, event: CalendarEvent) {
    setDetail({ snapshot: event, trigger: e.currentTarget });
  }

  useEffect(() => {
    if (selectedRsvpStatuses.size !== 1 || !selectedRsvpStatuses.has('needsAction')) {
      savedRsvpRef.current = null;
    }
  }, [selectedRsvpStatuses]);

  const displayRange = useMemo(() => {
    const window = getCandidateWindow(now);
    const start = new Date(window.start).getTime();
    const cap = new Date(window.end).getTime();
    const candidateKeys = rangeMetadata ? new Set(rangeMetadata.candidateEvents.map(getCalendarEventKey)) : null;
    const candidates = events.filter((event) => candidateKeys
      ? candidateKeys.has(getCalendarEventKey(event))
      : !activeLegacyRange?.excluded.has(getCalendarEventKey(event)) && overlapsEventWindow(event, start, cap));
    const end = getFutureHorizon(candidates, selectedRsvpStatuses, now).endExclusive.getTime();
    const automaticKeys = new Set(candidates.map(getCalendarEventKey));
    const requestedDays = (rangeMetadata?.loadedDateKeys ?? activeLegacyRange?.dates ?? []).map((key) => {
      const [year, month, day] = key.split('-').map(Number);
      return [new Date(year, month - 1, day).getTime(), new Date(year, month - 1, day + 1).getTime()];
    });
    const seen = new Set<string>();
    const displayedEvents = events.filter((event) => {
      const key = getCalendarEventKey(event);
      const automatic = automaticKeys.has(key) && overlapsEventWindow(event, start, end);
      const manual = requestedDays.some(([dayStart, dayEnd]) => overlapsEventWindow(event, dayStart, dayEnd));
      if (seen.has(key) || (!automatic && !manual)) return false;
      seen.add(key);
      return true;
    });
    return { displayedEvents, startDateKey: toIsoDate(new Date(start)), endDateKey: toIsoDate(new Date(end - 1)) };
  }, [events, rangeMetadata, activeLegacyRange, selectedRsvpStatuses, now]);
  const { displayedEvents } = displayRange;
  // Count the same display union before RSVP filtering; detail-only exemptions never contribute.
  const unacceptedCount = useMemo(
    () => displayedEvents.filter((event) => event.selfResponseStatus === 'needsAction').length,
    [displayedEvents],
  );

  const filteredEvents = useMemo(
    () => {
      const visible = new Set(filterByRsvp(displayedEvents, selectedRsvpStatuses));
      const seen = new Set<string>();
      return events.filter((e) => {
        const key = getCalendarEventKey(e);
        if (seen.has(key) || (!visible.has(e) && key !== detailKey)) return false;
        seen.add(key);
        return true;
      });
    },
    [events, displayedEvents, selectedRsvpStatuses, detailKey]
  );

  const calendarsByKey = useMemo(() => {
    const map = new Map<string, ReturnType<CalendarController['getCalendars']>[number]>();
    for (const s of sources) for (const c of controller.getCalendars(s.id)) map.set(`${s.id}\u0000${c.id}`, c);
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, controller, version]);

  const currentEventKeys = useMemo(() => {
    const ids = new Set<string>();
    for (const event of filteredEvents) {
      if (isEventCurrent(event, now)) {
        ids.add(getCalendarEventKey(event));
      }
    }
    return ids;
  }, [filteredEvents, now]);
  const nextUpcomingEvent = findNextUpcomingEvent(filteredEvents, now);
  const dayGroups = groupByDay(filteredEvents, todayIso);
  const displayedGroupSignature = dayGroups.map((group) => `${group.dateKey}:${group.events.map(getCalendarEventKey).join(',')}`).join('|');
  const selectedEventKey = currentEventKeys.values().next().value ??
    (nextUpcomingEvent ? getCalendarEventKey(nextUpcomingEvent) : undefined);

  function captureAnchorSnapshot() {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const scrollRect = scrollEl.getBoundingClientRect();
    const offsets = new Map<string, number>();
    let anchor: string | undefined;
    for (const [dateKey, header] of dayHeaderRefs.current) {
      const rect = header.getBoundingClientRect();
      offsets.set(dateKey, rect.top - scrollRect.top);
      if (rect.bottom > scrollRect.top && (anchor === undefined || dateKey < anchor)) anchor = dateKey;
    }
    anchorSnapshotRef.current = anchor === undefined ? null : { anchor, offsets };
  }

  // Keep the visible date stable when filtering or asynchronous publications change groups.
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const onScroll = () => captureAnchorSnapshot();
    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollEl.removeEventListener('scroll', onScroll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    if (!didMountRsvpRef.current) {
      didMountRsvpRef.current = true;
      return;
    }
    const scrollEl = scrollRef.current;
    const snap = anchorSnapshotRef.current;
    if (!scrollEl || !snap) return;
    const keys = Array.from(dayHeaderRefs.current.keys()).sort();
    const target =
      (dayHeaderRefs.current.has(snap.anchor) ? snap.anchor : undefined) ??
      keys.find((k) => k > snap.anchor && snap.offsets.has(k)) ??
      keys.reverse().find((k) => k < snap.anchor && snap.offsets.has(k));
    const header = target ? dayHeaderRefs.current.get(target) : undefined;
    if (target && header) {
      const delta = header.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - snap.offsets.get(target)!;
      if (delta !== 0) scrollEl.scrollTop += delta;
    }
    captureAnchorSnapshot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayedGroupSignature]);

  function handleToggle(status: RsvpStatus) {
    const selection = nextRsvpSelection(selectedRsvpStatuses, status, savedRsvpRef.current);
    savedRsvpRef.current = selection.saved;
    props.onRsvpStatusesChange(selection.next);
  }
  const eventDays = new Set(dayGroups.filter((group) => group.events.length > 0).map((group) => group.dateKey));

  useLayoutEffect(() => {
    if (!loadedDay) return;
    setLoadedDay(null);
    if (!eventDays.has(loadedDay)) return;
    setSelectedDay(loadedDay);
    dayHeaderRefs.current.get(loadedDay)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [loadedDay, eventDays]);

  function selectDay(dateKey: string) {
    const min = displayRange.startDateKey;
    const max = displayRange.endDateKey;
    if (!eventDays.has(dateKey) && (dateKey < min || dateKey > max) && typeof controller.loadDay === 'function') {
      if (dayLoadRef.current) return;
      const request = {};
      const preRequestKeys = new Set(controller.getEvents().map(getCalendarEventKey));
      dayLoadRef.current = request;
      setLoadingDay(dateKey);
      const finish = (ok: boolean) => {
        if (!mountedRef.current || dayLoadRef.current !== request) return;
        dayLoadRef.current = null;
        setLoadingDay(null);
        if (ok) {
          if (!rangeMetadata) {
            const [year, month, day] = dateKey.split('-').map(Number);
            const start = new Date(year, month - 1, day).getTime();
            const end = new Date(year, month - 1, day + 1).getTime();
            const availableEvents = controller.getEvents();
            setLegacyRange((previous) => {
              const sameSelection = previous?.controller === controller && previous.selection === selectionSignature;
              const excluded = new Set(sameSelection ? previous.excluded : []);
              for (const event of availableEvents) {
                const key = getCalendarEventKey(event);
                if (!preRequestKeys.has(key) && overlapsEventWindow(event, start, end)) excluded.add(key);
              }
              const hasEvents = availableEvents.some((event) => overlapsEventWindow(event, start, end));
              return { controller, selection: selectionSignature,
                dates: [...new Set([...(sameSelection ? previous.dates : []), ...(hasEvents ? [dateKey] : [])])], excluded };
            });
          }
          // Re-read controller truth even when legacy subscriptions do not emit.
          setVersion((v) => v + 1);
          setLoadedDay(dateKey);
        }
      };
      try {
        Promise.resolve(controller.loadDay(dateKey)).then(() => finish(true), () => finish(false));
      } catch {
        finish(false);
      }
      return;
    }
    const days = [...eventDays].sort();
    const target = eventDays.has(dateKey) ? dateKey :
      days.find((day) => day > dateKey) ?? days.reverse().find((day) => day < dateKey);
    if (!target) return;
    setSelectedDay(target);
    const header = dayHeaderRefs.current.get(target);
    if (header && typeof header.scrollIntoView === 'function') {
      header.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function scrollToToday(behavior: ScrollBehavior = 'auto') {
    const todayEl = dayHeaderRefs.current.get(todayIso);
    if (todayEl && typeof todayEl.scrollIntoView === 'function') {
      todayEl.scrollIntoView({ behavior, block: 'start' });
    }
  }

  function recenter(behavior: ScrollBehavior) {
    const el = selectedEventKey ? timedEventRefs.current.get(selectedEventKey) : undefined;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior, block: 'center' });
      return;
    }

    scrollToToday(behavior);
  }

  const recenterRef = useRef(recenter);
  recenterRef.current = recenter;
  const idleRecenteredRef = useRef(false);

  useEffect(() => {
    let idleTimeoutId: ReturnType<typeof setTimeout>;

    function fireIdle() {
      recenterRef.current('smooth');
      idleRecenteredRef.current = true;
    }

    function onActivity() {
      if (idleRecenteredRef.current) {
        idleRecenteredRef.current = false;
      }
      clearTimeout(idleTimeoutId);
      idleTimeoutId = setTimeout(fireIdle, 30000);
    }

    window.addEventListener('mousemove', onActivity);
    window.addEventListener('keydown', onActivity);
    window.addEventListener('click', onActivity);
    window.addEventListener('scroll', onActivity, { passive: true });
    window.addEventListener('touchstart', onActivity, { passive: true });

    onActivity();

    return () => {
      window.removeEventListener('mousemove', onActivity);
      window.removeEventListener('keydown', onActivity);
      window.removeEventListener('click', onActivity);
      window.removeEventListener('scroll', onActivity);
      window.removeEventListener('touchstart', onActivity);
      clearTimeout(idleTimeoutId);
    };
  }, []);

  useEffect(() => {
    if (events.length === 0) {
      hasScrolledForEventsRef.current = false;
      return;
    }
    if (hasScrolledForEventsRef.current) return;
    recenterRef.current('auto');
    hasScrolledForEventsRef.current = true;
  }, [events, todayIso]);

  useEffect(() => {
    const clock = new Date();
    const nowMs = clock.getTime();
    let nextBoundaryMs = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate() + 1).getTime();
    // Include hidden candidates: their ends can change which occurrence is the 100th.
    for (const event of events) {
      const bounds = getEventBounds(event);
      if (!bounds) continue;
      for (const boundary of [bounds.start, bounds.end]) {
        if (boundary > nowMs) nextBoundaryMs = Math.min(nextBoundaryMs, boundary);
      }
    }
    const timeoutId = setTimeout(() => setNow(new Date()), Math.max(1, Math.min(2147483647, nextBoundaryMs - nowMs)));
    return () => clearTimeout(timeoutId);
  }, [events, now]);

  useLayoutEffect(() => {
    if (idleRecenteredRef.current) recenterRef.current('smooth');
  }, [now]);

  useEffect(() => {
    const chipsEl = chipsRef.current;
    const paneEl = paneRef.current;
    const scrollEl = scrollRef.current;
    if (!chipsEl || !paneEl || !scrollEl) return;
    const stripEl = paneEl.querySelector<HTMLElement>('.calendar-weekstrip');
    const ribbons = Array.from(scrollEl.querySelectorAll<HTMLElement>('.calendar-day-ribbon'));
    function updateRibbonWindows() {
      const viewport = scrollEl!.getBoundingClientRect();
      const chipsBottom = chipsEl!.getBoundingClientRect().bottom;
      const stripBottom = stripEl?.getBoundingClientRect().bottom ?? chipsBottom;
      for (const ribbon of ribbons) {
        const bounds = ribbon.getBoundingClientRect();
        const header = ribbon.parentElement?.previousElementSibling;
        const headerBottom = header?.getBoundingClientRect().bottom ?? chipsBottom;
        const top = Math.max(bounds.top, viewport.top, chipsBottom, stripBottom, headerBottom);
        const bottom = Math.min(bounds.bottom, viewport.bottom);
        ribbon.style.setProperty('--calendar-ribbon-window-top', `${Math.min(bounds.height, Math.max(0, top - bounds.top))}px`);
        ribbon.style.setProperty('--calendar-ribbon-window-height', `${Math.max(0, bottom - top)}px`);
      }
    }
    // Observe layout inputs only: the absolutely positioned window cannot resize them.
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === scrollEl) {
          paneEl.style.setProperty('--calendar-scroll-height', `${entry.target.getBoundingClientRect().height}px`);
        } else if (entry.target === stripEl) {
          const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
          paneEl.style.setProperty('--weekstrip-height', `${height}px`);
        } else if (entry.target === chipsEl) {
          // contentRect excludes padding; the sticky day-header offset needs the
          // chip row's full border-box height (chips have vertical padding).
          const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
          paneEl.style.setProperty('--chip-row-height', `${height}px`);
        }
      }
      updateRibbonWindows();
    });
    observer.observe(scrollEl);
    observer.observe(chipsEl);
    if (stripEl) observer.observe(stripEl);
    for (const header of dayHeaderRefs.current.values()) observer.observe(header);
    for (const ribbon of ribbons) observer.observe(ribbon);
    scrollEl.addEventListener('scroll', updateRibbonWindows, { passive: true });
    updateRibbonWindows();
    return () => {
      observer.disconnect();
      scrollEl.removeEventListener('scroll', updateRibbonWindows);
    };
  }, [connected, needsReauth, filteredEvents, todayIso, theme]);

  if (!connected) {
    return (
      <div className="calendar-pane" data-calendar-theme={theme}>
        <div className="calendar-pane-prompt">
          {props.emptyState ?? (
            <>
              <p>Not connected to Google Calendar.</p>
              <button className="calendar-connect-button" onClick={props.onConnect}>
                Connect Google Calendar
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  if (needsReauth) {
    return (
      <div className="calendar-pane" data-calendar-theme={theme}>
        <div className="calendar-pane-prompt">
          {props.sourceNotice && needsScopeSources.length > 0 ? (
            needsScopeSources.map((s) => <div key={s.id}>{props.sourceNotice?.(s)}</div>)
          ) : (
            <>
              <p>Calendar connection needs reauthorization.</p>
              <button className="calendar-connect-button" onClick={props.onReconnect}>
                Reconnect to restore sync
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const sourcesWithEvents = new Set(filteredEvents.map((e) => e.sourceId));
  const hasErrorWithoutEvents = sources.some((s) => statuses[s.id] === 'error' && !sourcesWithEvents.has(s.id));
  const calendarSources = sources.filter((s) => controller.getCalendars(s.id).length > 0);
  const error = hasErrorWithoutEvents || (ctrlState.error && filteredEvents.length === 0);
  const loading = ctrlState.loading && filteredEvents.length === 0;

  const emptyStateText = 'No matching events in the displayed date range';

  const showCalendarSelector = calendarSources.length > 0;

  return (
    <div className={`calendar-pane${showCalendarSelector ? ' calendar-pane--has-footer' : ''}`} data-calendar-theme={theme} ref={paneRef}>
      <div className="calendar-pane-scroll" ref={scrollRef}>
      <div className="calendar-rsvp-chips" ref={chipsRef}>
        <div className="calendar-rsvp-chip-group" role="group" aria-label="RSVP Status Filters">
          {RSVP_CHIPS.map((chip) => (
            <button
              key={chip.status}
              type="button"
              className={`calendar-rsvp-chip${selectedRsvpStatuses.has(chip.status) ? ' selected' : ''}`}
              aria-pressed={selectedRsvpStatuses.has(chip.status)}
              aria-label={chip.status === 'needsAction' ? `${chip.label} (${unacceptedCount})` : chip.label}
              title={chip.status === 'needsAction' ? `${chip.label} (${unacceptedCount})` : chip.label}
              onClick={() => handleToggle(chip.status)}
            >
              <RsvpGlyph path={chip.path} />
              {chip.status === 'needsAction' && unacceptedCount > 0 && (
                <span className="calendar-rsvp-chip-badge" aria-hidden="true">
                  {unacceptedCount > 99 ? '99+' : unacceptedCount}
                </span>
              )}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="calendar-today-btn"
          aria-label="Scroll to today"
          title="Scroll to today"
           onClick={() => { setSelectedDay(todayIso); recenter('smooth'); }}
        >
          Today
        </button>
        {props.onClose && (
          <button type="button" className="calendar-close-btn" aria-label="Close" onClick={props.onClose}>
            ×
          </button>
        )}
      </div>

      <WeekStrip today={now} selected={selectedDay} eventDays={eventDays} loading={ctrlState.loading} loadingDay={loadingDay}
        displayStartDateKey={displayRange.startDateKey} displayEndDateKey={displayRange.endDateKey} onSelect={selectDay} />

      {needsScopeSources.map((s) => (
        <div key={s.id}>{props.sourceNotice?.(s)}</div>
      ))}
      {error && (
        <div className="empty-state calendar-empty-state" role="alert">
          <p>Couldn't load calendar events. Try again shortly.</p>
        </div>
      )}
      {!(error && filteredEvents.length === 0) && (
        <div className="calendar-day-groups">
          {dayGroups.map((group) => (
            <div key={group.dateKey} className="calendar-day-group">
              <div
                className="calendar-day-header"
                ref={(el) => {
                  if (el) {
                    dayHeaderRefs.current.set(group.dateKey, el);
                  } else {
                    dayHeaderRefs.current.delete(group.dateKey);
                  }
                }}
              >
                {formatDayHeader(group.dateKey, todayIso)}
              </div>

              {group.events.length > 0 && (
              <div className="calendar-day-body">
              <div
                className="calendar-day-ribbon"
                aria-hidden="true"
                data-parity={dayParity(group.dateKey)}
              >
                <div className="calendar-day-ribbon-window">
                  <span className="calendar-day-ribbon-label">{formatRibbonLabel(group.dateKey)}</span>
                </div>
              </div>
              <div className="calendar-day-events">
              {group.events.map((event) => {
                const eventKey = getCalendarEventKey(event);
                const calendar = calendarsByKey.get(`${event.sourceId}\u0000${event.calendarId}`);
                const showCalendarLabel = calendar && !calendar.primary;
                const organizerLabel = getOrganizerLabel(event, props.resolveContact);
                const showOrganizerLabel = multi
                  ? true
                  : organizerLabel && (!showCalendarLabel || organizerLabel !== calendar.summary);
                const organizerText = multi
                  ? organizerLabel
                    ? `${organizerLabel} · ${sourceEmail(event.sourceId)}`
                    : sourceEmail(event.sourceId)
                  : organizerLabel;
                const rsvpStatus = RSVP_CHIPS.some((chip) => chip.status === event.selfResponseStatus)
                  ? event.selfResponseStatus
                  : 'needsAction';
                if (event.isAllDay) {
                  return (
                    <div key={eventKey} className={`calendar-event-allday calendar-event-row--rsvp-${rsvpStatus}`}>
                      <div className="calendar-event-header">
                        <span className="calendar-event-time">All day</span>
                        <RsvpStatusIcon status={event.selfResponseStatus} />
                      </div>
                      <span className="calendar-event-title-wrap">
                        {renderTitle(event)}
                        {props.renderEventAction?.(event)}
                      </span>
                      {showCalendarLabel && (
                        <span className="calendar-event-calendar">
                          <span className="calendar-event-calendar-dot" style={{ backgroundColor: calendar.backgroundColor }} />
                          {calendar.summary}
                        </span>
                      )}
                      {showOrganizerLabel && (
                        <span className="calendar-event-organizer">
                          {multi && (
                            <span
                              className="calendar-event-source-dot"
                              style={{ backgroundColor: sourceColor(event.sourceId) }}
                            />
                          )}
                          {organizerText}
                        </span>
                      )}
                    </div>
                  );
                }

                return (
                  <div
                     key={eventKey}
                     className={`calendar-event-row${
                       currentEventKeys.has(eventKey) ? ' calendar-event-row--current' : ''
                     }${
                       selectedEventKey === eventKey ? ' calendar-event-row--selected' : ''
                    } calendar-event-row--rsvp-${rsvpStatus}`}
                    ref={(el) => {
                      if (el) {
                         timedEventRefs.current.set(eventKey, el);
                       } else {
                         timedEventRefs.current.delete(eventKey);
                      }
                    }}
                  >
                    <div className="calendar-event-header">
                      <span className="calendar-event-time">{formatTimeRange(event)}</span>
                      <div className="calendar-event-actions">
                        {event.joinUrl && (
                          <a
                            className="calendar-event-join"
                            href={event.joinUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                          >
                            Join
                          </a>
                        )}
                        <RsvpStatusIcon status={event.selfResponseStatus} />
                      </div>
                    </div>
                    <div className="calendar-event-title-wrap">
                      {renderTitle(event)}
                      {props.renderEventAction?.(event)}
                    </div>
                    {showCalendarLabel && (
                      <span className="calendar-event-calendar">
                        <span className="calendar-event-calendar-dot" style={{ backgroundColor: calendar.backgroundColor }} />
                        {calendar.summary}
                      </span>
                    )}
                    {showOrganizerLabel && (
                      <span className="calendar-event-organizer">
                          {multi && (
                            <span
                              className="calendar-event-source-dot"
                              style={{ backgroundColor: sourceColor(event.sourceId) }}
                            />
                          )}
                          {organizerText}
                        </span>
                    )}
                  </div>
                );
              })}
              </div>
              </div>
              )}
            </div>
          ))}
          {loading && <p className="calendar-empty-state-text">Loading calendar…</p>}
          {filteredEvents.length === 0 && !loading && !error && needsScopeSources.length === 0 && <p className="calendar-empty-state-text">{emptyStateText}</p>}
        </div>
      )}
      </div>
      {showCalendarSelector && (
        <footer
          className="calendar-pane-footer"
          onPointerDownCapture={() => {
            // Close without preventDefault/stopPropagation so the footer action proceeds.
            if (detail) setDetail(null);
          }}
        >
          <GroupedCalendarSelector theme={theme} groups={calendarSources.map((s) => ({
              id: s.id,
              calendars: controller.getCalendars(s.id),
              selectedIds: controller.getSelectedIds(s.id),
              onChange: (ids) => {
                void controller.setSelectedIds(s.id, ids);
              },
              heading: multi ? s.email : undefined,
          }))} />
        </footer>
      )}
      {detail && (
        <EventDetails
          event={(() => {
            const o = overrides.get(detailKey as string);
            return o ? { ...detail.snapshot, selfResponseStatus: o } : detail.snapshot;
          })()}
          onRsvpChange={props.onRsvpChange ? handleRsvpChange : undefined}
          resolveContact={props.resolveContact}
          pending={rsvpPending}
          error={rsvpError}
          calendar={calendarsByKey.get(`${detail.snapshot.sourceId}\u0000${detail.snapshot.calendarId}`)}
          sourceLabel={multi ? sourceEmail(detail.snapshot.sourceId) : ''}
          onClose={() => closeDetail(true)}
          onOpenLink={(url) => openEventPopup(url, popupRef, popupName)}
        />
      )}
    </div>
  );
}
