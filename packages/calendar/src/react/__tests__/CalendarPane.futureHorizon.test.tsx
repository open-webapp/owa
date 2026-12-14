import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { CalendarPane } from '../CalendarPane.js';
import { createCalendarController } from '../../core/controller.js';
import { createMemoryStorage, identityCrypto, installFakeFetch } from '../../testing/index.js';
import { parseEvents } from '../../core/events.js';
import type { CalendarEvent, RsvpStatus } from '../../core/types.js';
import { createFakeController, makeEvent, SOURCE } from './helpers.js';

function timed(id: string, start = '2026-06-02T10:00:00Z', end = '2026-06-02T11:00:00Z', extra: Partial<CalendarEvent> = {}) {
  return makeEvent({ id, summary: id, calendarId: 'primary', start: { dateTime: start }, end: { dateTime: end }, ...extra });
}
function baseline(count: number) {
  return Array.from({ length: count }, (_, i) => timed(`base-${i + 1}`));
}
function show(events: CalendarEvent[], statuses: RsvpStatus[] = ['accepted', 'tentative']) {
  const sources = [SOURCE, { id: 's2', email: 'other@example.com' }];
  return render(<CalendarPane sources={sources} controller={createFakeController({ sources, events })}
    selectedRsvpStatuses={new Set(statuses)} onRsvpStatusesChange={vi.fn()} />);
}
function cards() {
  return Array.from(document.querySelectorAll('.calendar-event-title'), (node) => node.textContent);
}
const later = () => timed('hundredth', '2026-08-15T09:00:00Z', '2026-08-15T10:00:00Z');
const sibling = () => timed('same-date', '2026-08-15T23:00:00Z', '2026-08-16T00:00:00Z');
const nextDate = () => timed('next-date', '2026-08-16T00:00:00Z', '2026-08-16T01:00:00Z');

describe('CalendarPane automatic future horizon', () => {
  const originalTZ = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = 'UTC';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  });

  it('extends 99 baseline matches through the complete 100th date', () => {
    show([...baseline(99), later(), sibling(), nextDate()]);
    expect(screen.queryByText('hundredth')).not.toBeNull();
    expect(screen.queryByText('same-date')).not.toBeNull();
    expect(screen.queryByText('next-date')).toBeNull();
    expect(cards()).toHaveLength(101);
  });

  it.each([100, 101, 140])('retains all %i dense baseline IDs without extending', (count) => {
    show([...baseline(count), later()]);
    expect(cards()).toEqual(Array.from({ length: count }, (_, i) => `base-${i + 1}`));
    expect(screen.queryByText('hundredth')).toBeNull();
  });

  it.each([0, 99])('shows all %i available matches when the year is sparse', (count) => {
    show([...baseline(count), timed('anniversary', '2027-06-01T23:00:00Z', '2027-06-02T00:00:00Z'),
      timed('outside-cap', '2027-06-02T00:00:00Z', '2027-06-02T01:00:00Z')]);
    expect(screen.queryByText('anniversary')).not.toBeNull();
    expect(screen.queryByText('outside-cap')).toBeNull();
    expect(cards()).toHaveLength(count + 1);
  });

  it('renders no cards for an empty snapshot', () => {
    show([]);
    expect(cards()).toEqual([]);
    expect(screen.getByText('No matching events in the displayed date range', { exact: true })).toBeVisible();
    expect(screen.queryByText(/next 30 days/i)).not.toBeInTheDocument();
  });

  it('keeps a named past-only card without empty or loading replacement', () => {
    show([timed('Past planning session', '2026-05-20T10:00:00Z', '2026-05-20T11:00:00Z')]);
    expect(screen.getByRole('link', { name: 'Past planning session' })).toBeVisible();
    expect(screen.queryByText('No matching events in the displayed date range')).not.toBeInTheDocument();
    expect(screen.queryByText('Loading calendar…')).not.toBeInTheDocument();
  });

  it('keeps a cached card and partial-failure alert during a refresh', () => {
    const sources = [SOURCE, { id: 's2', email: 'other@example.com' }];
    const controller = createFakeController({ sources,
      events: [timed('Cached future planning', '2026-08-15T09:00:00Z', '2026-08-15T10:00:00Z')],
      status: { s1: 'ok', s2: 'error' }, state: { error: true, loading: true } });
    render(<CalendarPane sources={sources} controller={controller}
      selectedRsvpStatuses={new Set(['accepted'])} onRsvpStatusesChange={vi.fn()} />);
    expect(screen.getByRole('link', { name: 'Cached future planning' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load calendar events. Try again shortly.");
    expect(screen.queryByText('No matching events in the displayed date range')).not.toBeInTheDocument();
    expect(screen.queryByText('Loading calendar…')).not.toBeInTheDocument();
  });

  it('counts literal unanswered IDs only inside the accepted display range, before RSVP filtering', async () => {
    const invite = (id: string, date: string) => timed(id, `${date}T10:00:00Z`, `${date}T11:00:00Z`, { selfResponseStatus: 'needsAction' });
    const events = [...baseline(100), invite('past-invite', '2026-05-20'), invite('near-invite-1', '2026-06-03'),
      invite('near-invite-2', '2026-07-01'), invite('hidden-invite-1', '2026-07-02'), invite('hidden-invite-2', '2026-08-01')];
    const fake = installFakeFetch((_req, url) => ({ status: 200, body: url.pathname.endsWith('/calendarList')
      ? { items: [{ id: 'primary', primary: true, accessRole: 'owner' }] }
      : { items: events.map((e) => ({ ...e, attendees: [{ self: true, responseStatus: e.selfResponseStatus }] })), nextSyncToken: 'done' } }));
    try {
      const controller = createCalendarController({ sources: [SOURCE], storage: createMemoryStorage(), crypto: identityCrypto,
        getToken: async () => 'token', now: () => new Date() });
      function Host() {
        const [selected, setSelected] = useState<Set<RsvpStatus>>(new Set(['accepted']));
        return <CalendarPane sources={[SOURCE]} controller={controller} selectedRsvpStatuses={selected} onRsvpStatusesChange={setSelected} />;
      }
      render(<Host />);
      await act(async () => { await controller.refresh(); });
      const badge = screen.getByRole('button', { name: 'Unaccepted (3)' });
      expect(badge.querySelector('.calendar-rsvp-chip-badge')?.textContent).toBe('3');
      expect(cards()).toHaveLength(100);
      fireEvent.click(screen.getByRole('button', { name: 'Toggle calendar weeks' }));
      expect(screen.getByRole('button', { name: '2026-07-01' })).toHaveAttribute('data-outside-window', 'false');
      expect(screen.getByRole('button', { name: '2026-07-02' })).toHaveAttribute('data-outside-window', 'true');
      const requests = fake.log.length;
      fireEvent.click(badge);
      expect(cards()).toEqual(['past-invite', 'near-invite-1', 'near-invite-2', 'hidden-invite-1', 'hidden-invite-2']);
      expect(screen.getByRole('button', { name: 'Unaccepted (5)' }).querySelector('.calendar-rsvp-chip-badge')?.textContent).toBe('5');
      expect(screen.getByRole('button', { name: '2026-07-02' })).toHaveAttribute('data-outside-window', 'false');
      fireEvent.click(screen.getByRole('button', { name: 'Unaccepted (5)' }));
      expect(screen.getByRole('button', { name: 'Unaccepted (3)' }).querySelector('.calendar-rsvp-chip-badge')?.textContent).toBe('3');
      expect(cards()).toHaveLength(100);
      expect(fake.log).toHaveLength(requests);
    } finally { fake.restore(); }
  });

  it.each([0, 99, 100, 137])('renders an exact accessible unanswered count of %i with a capped visual badge', (count) => {
    const invites = baseline(count).map((e) => ({ ...e, selfResponseStatus: 'needsAction' as const }));
    show([...invites, ...(invites[0] ? [{ ...invites[0] }] : []),
      timed('outside-invite', '2027-06-02T10:00:00Z', '2027-06-02T11:00:00Z', { selfResponseStatus: 'needsAction' })], ['needsAction']);
    const button = screen.getByRole('button', { name: `Unaccepted (${count})` });
    expect(button).toHaveAttribute('title', `Unaccepted (${count})`);
    expect(button.querySelector('.calendar-rsvp-chip-badge')?.textContent ?? null).toBe(count === 0 ? null : count > 99 ? '99+' : '99');
  });

  it('uses the sparse anniversary cap for empty strip dates too', () => {
    show([]);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle calendar weeks' }));
    expect(screen.getByRole('button', { name: '2026-08-01' })).toHaveAttribute('data-outside-window', 'false');
  });

  it.each(['2026-07-05', '2027-07-05'])('loads nondisplayed %s through the strip, retries failure, and excludes extras from the automatic target', async (date) => {
    const candidates = [...baseline(99), later(), nextDate()];
    // Keep the automatic end at Aug 15; the cached July invite is filtered out,
    // so use a dense baseline for the in-year navigation variant.
    if (date === '2026-07-05') candidates.push(timed('base-100'),
      timed('cached-invite', '2026-07-05T10:00:00Z', '2026-07-05T11:00:00Z', { selfResponseStatus: 'needsAction' }));
    const requested = timed('requested-invite', `${date}T10:00:00Z`, `${date}T11:00:00Z`, { selfResponseStatus: 'needsAction' });
    const requestedAccepted = timed('requested-accepted', `${date}T12:00:00Z`, `${date}T13:00:00Z`);
    let fail = true;
    let dayRequests = 0;
    const fake = installFakeFetch((_req, url) => {
      if (url.pathname.endsWith('/calendarList')) return { status: 200, body: { items: [{ id: 'primary', primary: true, accessRole: 'owner' }, { id: 'other', accessRole: 'owner' }] } };
      const manual = url.searchParams.get('timeMin') === `${date}T00:00:00Z`;
      if (manual) {
        dayRequests++;
        if (fail) return { status: 503, body: { error: { message: 'offline' } } };
      }
      const events = manual ? [requested, requestedAccepted] : url.pathname.includes('/other/') ? [] : candidates;
      return { status: 200, body: { items: events.map((e) => ({ ...e, attendees: [{ self: true, responseStatus: e.selfResponseStatus }] })), nextSyncToken: 'ok' } };
    });
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: 0, toJSON() {} });
    try {
      const controller = createCalendarController({ sources: [SOURCE], storage: createMemoryStorage(), crypto: identityCrypto,
        getToken: async () => 'token', now: () => new Date() });
      function Host() {
        const [selected, setSelected] = useState<Set<RsvpStatus>>(new Set(['accepted']));
        return <CalendarPane sources={[SOURCE]} controller={controller} selectedRsvpStatuses={selected} onRsvpStatusesChange={setSelected} />;
      }
      render(<Host />);
      await act(async () => { await controller.refresh(); });
      expect(cards()).toHaveLength(100);
      fireEvent.click(screen.getByRole('button', { name: 'Toggle calendar weeks' }));
      const grid = document.querySelector('.calendar-weekstrip-weeks') as HTMLElement;
      for (let i = 0; !screen.queryByRole('button', { name: date }) && i < 12; i++) {
        grid.scrollTop = 10000;
        fireEvent.scroll(grid);
      }
      const control = screen.getByRole('button', { name: date });
      expect(control).toHaveAttribute('data-outside-window', 'true');
      await act(async () => { fireEvent.click(control); });
      expect(dayRequests).toBe(1);
      expect(cards()).toHaveLength(100);
      expect(screen.getByRole('button', { name: 'Unaccepted (0)' })).toBeInTheDocument();
      expect(control).toHaveAttribute('data-outside-window', 'true');
      fail = false;
      await act(async () => { fireEvent.click(control); });
      expect(dayRequests).toBe(2);
      expect(screen.getByText('requested-accepted')).toBeInTheDocument();
      expect(control).toHaveAttribute('data-outside-window', 'false');
      // July's cached unanswered candidate also joins the explicitly requested date.
      const count = date === '2026-07-05' ? 2 : 1;
      expect(screen.getByRole('button', { name: `Unaccepted (${count})` }).querySelector('.calendar-rsvp-chip-badge')?.textContent).toBe(String(count));
      expect(cards()).not.toContain('next-date');
      fireEvent.click(screen.getByRole('button', { name: /^Unaccepted/ }));
      expect(cards()).toContain('requested-invite');
      // Returning to accepted restores the same automatic boundary.
      fireEvent.click(screen.getByRole('button', { name: /^Unaccepted/ }));
      expect(cards()).not.toContain('next-date');
      await act(async () => { await controller.setSelectedIds(SOURCE.id, ['other']); });
      expect(cards()).toEqual([]);
      expect(screen.getByRole('button', { name: 'Unaccepted (0)' })).toBeInTheDocument();
    } finally { geometry.mockRestore(); fake.restore(); }
  });

  it('counts ended past and explicit overlapping unanswered occurrences once', () => {
    const past = timed('past-invite', '2026-05-20T10:00:00Z', '2026-05-20T11:00:00Z', { selfResponseStatus: 'needsAction' });
    const controller = createFakeController({ sources: [SOURCE], events: [...baseline(100), past, { ...past }] });
    controller.getEventRangeMetadata = () => ({ candidateEvents: [...baseline(100), past], loadedDateKeys: ['2026-05-20'] });
    render(<CalendarPane sources={[SOURCE]} controller={controller} selectedRsvpStatuses={new Set(['accepted'])} onRsvpStatusesChange={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Unaccepted (1)' }).querySelector('.calendar-rsvp-chip-badge')?.textContent).toBe('1');
  });

  it('uses candidate metadata for counting and unions loaded dates, including dates beyond the cap', () => {
    const candidates = [...baseline(99), later(), nextDate()];
    const extra = timed('manual-only', '2026-07-10T10:00:00Z', '2026-07-10T11:00:00Z');
    const outside = timed('manual-outside', '2027-07-10T10:00:00Z', '2027-07-10T11:00:00Z');
    const controller = createFakeController({ sources: [SOURCE], events: [...candidates, extra, outside] });
    controller.getEventRangeMetadata = () => ({ candidateEvents: candidates, loadedDateKeys: ['2026-07-10', '2027-07-10'] });
    render(<CalendarPane sources={[SOURCE]} controller={controller} selectedRsvpStatuses={new Set(['accepted'])} onRsvpStatusesChange={vi.fn()} />);
    expect(cards()).toContain('hundredth');
    expect(cards()).toContain('manual-only');
    expect(cards()).toContain('manual-outside');
    expect(cards()).not.toContain('next-date');
  });

  it('updates the boundary when an ongoing event ends without a controller publication', async () => {
    show([...baseline(99), timed('ending', '2026-06-01T11:00:00Z', '2026-06-01T12:00:01Z'), later(), nextDate()]);
    expect(cards()).not.toContain('hundredth');
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(cards()).toContain('ending');
    expect(cards()).toContain('hundredth');
    expect(cards()).not.toContain('next-date');
  });

  it('updates the local anniversary cap and all-day counts at midnight', async () => {
    vi.setSystemTime(new Date('2026-06-01T23:59:59Z'));
    show([timed('new-cap-date', '2027-06-02T10:00:00Z', '2027-06-02T11:00:00Z'),
      timed('all-day-ending', undefined, undefined, { isAllDay: true, start: { date: '2026-06-01' }, end: { date: '2026-06-02' } })]);
    expect(cards()).not.toContain('new-cap-date');
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(cards()).toContain('new-cap-date');
    expect(screen.getByText('all-day-ending').closest('.calendar-day-group')?.querySelector('.calendar-day-header')?.textContent).toBe('Monday');
    expect(screen.getByRole('button', { name: '2026-06-02' })).toHaveAttribute('aria-current', 'date');
  });

  it('recounts an exclusive all-day end and expires the past edge at local midnight', async () => {
    process.env.TZ = 'Asia/Kolkata';
    vi.setSystemTime(new Date('2026-06-01T23:59:59+05:30'));
    show([...baseline(99), later(), nextDate(),
      timed('all-day-last-second', undefined, undefined, { isAllDay: true, start: { date: '2026-06-01' }, end: { date: '2026-06-02' } }),
      timed('past-expiring', '2026-05-02T23:00:00+05:30', '2026-05-03T00:00:00+05:30')]);
    expect(cards()).not.toContain('hundredth');
    expect(cards()).toContain('past-expiring');
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(cards()).toContain('hundredth');
    expect(cards()).not.toContain('next-date');
    expect(cards()).toContain('all-day-last-second');
    expect(cards()).not.toContain('past-expiring');
  });

  it('renders paginated Google far candidates and toggles RSVP boundaries without another request', async () => {
    const accepted = [...baseline(100), later(), sibling(), nextDate()];
    const invites = [timed('invite-far', '2026-08-20T10:00:00Z', '2026-08-20T11:00:00Z', { selfResponseStatus: 'needsAction' })];
    const raw = (events: CalendarEvent[]) => events.map((e) => ({ ...e, attendees: [{ self: true, email: SOURCE.email, responseStatus: e.selfResponseStatus }] }));
    const fake = installFakeFetch((_req, url) => ({ status: 200, body: url.pathname.endsWith('/calendarList')
      ? { items: [{ id: 'primary', primary: true, accessRole: 'owner' }] }
      : url.searchParams.has('pageToken')
        ? { items: raw([...accepted.slice(99), ...invites]), nextSyncToken: 'done' }
        : { items: raw(accepted.slice(0, 99)), nextPageToken: 'page-2' } }));
    try {
      const controller = createCalendarController({ sources: [SOURCE], storage: createMemoryStorage(), crypto: identityCrypto,
        getToken: async () => 'token', now: () => new Date() });
      function Host() {
        const [selected, setSelected] = useState<Set<RsvpStatus>>(new Set(['accepted']));
        return <CalendarPane sources={[SOURCE]} controller={controller} selectedRsvpStatuses={selected} onRsvpStatusesChange={setSelected} />;
      }
      render(<Host />);
      await act(async () => { await controller.refresh(); });
      expect(cards()).toHaveLength(100);
      expect(cards()).not.toContain('hundredth');
      const requests = fake.log.length;
      fireEvent.click(screen.getByRole('button', { name: /^Unaccepted/ }));
      expect(cards()).toEqual(['invite-far']);
      fireEvent.click(screen.getByRole('button', { name: /^Unaccepted/ }));
      expect(cards()).toHaveLength(100);
      await act(async () => { await controller.setSelectedIds(SOURCE.id, ['primary']); });
      expect(fake.log).toHaveLength(requests);
      // A server update removes one baseline match, revealing the complete far date.
      accepted[0].selfResponseStatus = 'declined';
      await act(async () => { await controller.refresh(); });
      expect(cards()).toContain('hundredth');
      expect(cards()).toContain('same-date');
      expect(cards()).not.toContain('next-date');
      expect(screen.queryByText(/syncing/i)).toBeNull();
    } finally { fake.restore(); }
  });

  it('honors an externally empty RSVP set without invoking the host callback', () => {
    const onChange = vi.fn();
    render(<CalendarPane sources={[SOURCE]} controller={createFakeController({ sources: [SOURCE], events: [...baseline(100), later()] })}
      selectedRsvpStatuses={new Set()} onRsvpStatusesChange={onChange} />);
    expect(cards()).toEqual([]);
    expect(screen.getByText('No matching events in the displayed date range', { exact: true })).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('restores the visible date offset after filter and asynchronous publication change displayed groups', () => {
    let events = [timed('early'), { ...later(), selfResponseStatus: 'tentative' as const }];
    const controller = createFakeController({ sources: [SOURCE] });
    let notify = () => {};
    controller.getEvents = () => events;
    controller.subscribe = (listener) => { notify = listener; return () => {}; };
    const props = { sources: [SOURCE], controller, selectedRsvpStatuses: new Set<RsvpStatus>(['accepted', 'tentative']), onRsvpStatusesChange: vi.fn() };
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = document.querySelector('.calendar-pane-scroll') as HTMLElement | null;
      const index = Array.from(document.querySelectorAll('.calendar-day-header')).indexOf(this);
      const top = index < 0 ? 0 : index * 100 - (scroll?.scrollTop ?? 0);
      return { top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: top, toJSON() {} };
    });
    try {
      const view = render(<CalendarPane {...props} />);
      const scroll = document.querySelector('.calendar-pane-scroll') as HTMLElement;
      scroll.scrollTop = 200;
      fireEvent.scroll(scroll);
      view.rerender(<CalendarPane {...props} selectedRsvpStatuses={new Set(['tentative'])} />);
      expect(scroll.scrollTop).toBe(100);
      events = [timed('new-earlier', '2026-06-03T10:00:00Z', '2026-06-03T11:00:00Z', { selfResponseStatus: 'tentative' }), ...events];
      act(() => notify());
      expect(scroll.scrollTop).toBe(200);
      expect(screen.getByText('hundredth')).toBeInTheDocument();
    } finally { geometry.mockRestore(); }
  });

  it('preserves an explicit-date anchor when a publication expands the automatic horizon before it', () => {
    let events = [...baseline(100), later(), nextDate()];
    let notify = () => {};
    const controller = createFakeController({ sources: [SOURCE] });
    controller.getEvents = () => events;
    controller.getEventRangeMetadata = () => ({ candidateEvents: events, loadedDateKeys: ['2026-08-16'] });
    controller.subscribe = (listener) => { notify = listener; return () => {}; };
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = document.querySelector('.calendar-pane-scroll') as HTMLElement | null;
      const index = Array.from(document.querySelectorAll('.calendar-day-header')).indexOf(this);
      const top = index < 0 ? 0 : index * 100 - (scroll?.scrollTop ?? 0);
      return { top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: top, toJSON() {} };
    });
    try {
      render(<CalendarPane sources={[SOURCE]} controller={controller} selectedRsvpStatuses={new Set(['accepted'])} onRsvpStatusesChange={vi.fn()} />);
      expect(cards()).not.toContain('hundredth');
      const scroll = document.querySelector('.calendar-pane-scroll') as HTMLElement;
      const anchor = screen.getByText('next-date').closest('.calendar-day-group')!.querySelector('.calendar-day-header')!;
      scroll.scrollTop = 200;
      fireEvent.scroll(scroll);
      expect(anchor.getBoundingClientRect().top).toBe(0);
      events = events.slice(1);
      act(() => notify());
      expect(cards()).toContain('hundredth');
      expect(scroll.scrollTop).toBe(300);
      expect(anchor.getBoundingClientRect().top).toBe(0);
    } finally { geometry.mockRestore(); }
  });

  it('real refresh clears explicit dates while failed refresh retains cached cards and effective statuses', async () => {
    const candidates = [...baseline(99), later(), nextDate()];
    const storage = createMemoryStorage();
    storage.rows.set(SOURCE.id, { events: candidates, selectedIds: ['primary'] });
    let offline = false;
    const fake = installFakeFetch((_req, url) => {
      if (offline) return { status: 503, body: { error: { message: 'offline' } } };
      if (url.pathname.endsWith('/calendarList')) return { status: 200, body: { items: [{ id: 'primary', primary: true, accessRole: 'owner' }] } };
      const manual = url.searchParams.get('timeMin') === '2026-07-05T00:00:00Z';
      const events = manual ? [timed('requested-card', '2026-07-05T10:00:00Z', '2026-07-05T11:00:00Z')] : candidates;
      return { status: 200, body: { items: events.map((e) => ({ ...e, attendees: [{ self: true, responseStatus: 'accepted' }] })), nextSyncToken: 'token' } };
    });
    try {
      const controller = createCalendarController({ sources: [SOURCE], storage, crypto: identityCrypto,
        getToken: async () => 'token', now: () => new Date() });
      render(<CalendarPane sources={[SOURCE]} controller={controller} selectedRsvpStatuses={new Set(['accepted'])} onRsvpStatusesChange={vi.fn()} />);
      await act(async () => { await controller.hydrate(); });
      fireEvent.click(screen.getByRole('button', { name: 'Toggle calendar weeks' }));
      await act(async () => { await controller.loadDay('2026-07-05'); });
      expect(cards()).toContain('requested-card');
      expect(cards()).toContain('hundredth');
      expect(cards()).not.toContain('next-date');
      await act(async () => { await controller.refresh(); });
      expect(cards()).not.toContain('requested-card');
      expect(cards()).toContain('hundredth');
      offline = true;
      await act(async () => { await controller.refresh(); });
      expect(cards()).toHaveLength(100);
      expect(screen.getByText('hundredth').closest('.calendar-event-row')).toHaveClass('calendar-event-row--rsvp-accepted');
      expect(controller.getSourceStatus()[SOURCE.id]).toBe('error');
      expect(screen.queryByText('Loading calendar…')).toBeNull();
    } finally { fake.restore(); }
  });

  it('recomputes selected source/calendar candidates and recenters on an ongoing event', async () => {
    const other = { id: 's2', email: 'other@example.com' };
    const source1 = [...baseline(100).map((e, i) => ({ ...e, calendarId: i >= 98 ? 'work' : 'primary' })),
      timed('ongoing', '2026-06-01T11:00:00Z', '2026-06-01T13:00:00Z')];
    const source2 = [later(), nextDate()].map((e) => ({ ...e, sourceId: other.id, calendarId: 'work' }));
    let selected = [...source1, ...source2];
    let notify = () => {};
    const controller = createFakeController({ sources: [SOURCE, other] });
    controller.getEvents = () => selected;
    controller.getEventRangeMetadata = () => ({ candidateEvents: selected, loadedDateKeys: [] });
    controller.subscribe = (listener) => { notify = listener; return () => {}; };
    let calendarIds = ['primary', 'work'];
    controller.getSelectedIds = (id) => id === SOURCE.id ? calendarIds : ['work'];
    controller.setSelectedIds = vi.fn(async (_id, ids) => {
      calendarIds = ids;
      selected = [...source1.filter((e) => ids.includes(e.calendarId!)), ...source2];
      notify();
    });
    const props = { sources: [SOURCE, other], controller, selectedRsvpStatuses: new Set<RsvpStatus>(['accepted']), onRsvpStatusesChange: vi.fn() };
    const view = render(<CalendarPane {...props} />);
    expect(cards()).not.toContain('hundredth');
    const ongoing = screen.getByText('ongoing').closest('.calendar-event-row') as HTMLElement;
    const scroll = vi.fn();
    ongoing.scrollIntoView = scroll;
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to today' }));
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    await act(async () => { await controller.setSelectedIds(SOURCE.id, ['primary']); });
    expect(cards()).toContain('hundredth');
    expect(cards()).not.toContain('next-date');
    selected = source2;
    view.rerender(<CalendarPane {...props} sources={[other]} />);
    act(() => notify());
    expect(cards()).toEqual(['hundredth', 'next-date']);
    view.unmount();
    await act(async () => { vi.advanceTimersByTime(86400000); });
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('retains the far boundary and RSVP styling when only one real account refresh fails', async () => {
    const other = { id: 's2', email: 'other@example.com' };
    const storage = createMemoryStorage();
    const cached = baseline(99);
    storage.rows.set(SOURCE.id, { events: cached, selectedIds: ['primary'] });
    storage.rows.set(other.id, { events: [later(), nextDate()].map((e) => ({ ...e, sourceId: other.id })), selectedIds: ['primary'] });
    const fake = installFakeFetch((_req, url) => ({ status: 200, body: url.pathname.endsWith('/calendarList')
      ? { items: [{ id: 'primary', primary: true, accessRole: 'owner' }] }
      : { items: cached.map((e) => ({ ...e, attendees: [{ self: true, responseStatus: 'accepted' }] })), nextSyncToken: 'ok' } }));
    try {
      const controller = createCalendarController({ sources: [SOURCE, other], storage, crypto: identityCrypto,
        getToken: async (sourceId) => { if (sourceId === other.id) throw new Error('offline account'); return 'token'; }, now: () => new Date() });
      render(<CalendarPane sources={[SOURCE, other]} controller={controller} selectedRsvpStatuses={new Set(['accepted'])} onRsvpStatusesChange={vi.fn()} />);
      await act(async () => { await controller.hydrate(); await controller.refresh(); });
      expect(cards()).toHaveLength(100);
      expect(cards()).toContain('hundredth');
      expect(cards()).not.toContain('next-date');
      expect(screen.getByText('hundredth').closest('.calendar-event-row')).toHaveClass('calendar-event-row--rsvp-accepted');
      expect(controller.getSourceStatus()).toEqual({ [SOURCE.id]: 'ok', [other.id]: 'error' });
      expect(screen.queryByRole('alert')).toBeNull();
    } finally { fake.restore(); }
  });

  it('includes the whole date when the 100th starts exactly at the baseline edge', () => {
    show([...baseline(99), timed('edge', '2026-07-01T12:00:00Z', '2026-07-01T13:00:00Z'),
      timed('edge-evening', '2026-07-01T23:00:00Z', '2026-07-02T00:00:00Z'),
      timed('following', '2026-07-02T00:00:00Z', '2026-07-02T01:00:00Z')]);
    expect(screen.queryByText('edge')).not.toBeNull();
    expect(screen.queryByText('edge-evening')).not.toBeNull();
    expect(screen.queryByText('following')).toBeNull();
  });

  it.each([false, true])('deduplicates occurrence keys and ignores source order (reverse=%s)', (reverse) => {
    const occurrence = timed('series_20260602');
    const items = [...baseline(97), occurrence, { ...occurrence },
      timed('series_20260603', undefined, undefined, { sourceId: 's2' }), later(), sibling(), nextDate()];
    show(reverse ? items.reverse() : items);
    expect(screen.queryByText('hundredth')).not.toBeNull();
    expect(screen.queryByText('same-date')).not.toBeNull();
    expect(screen.queryByText('next-date')).toBeNull();
    expect(screen.queryAllByText('series_20260602')).toHaveLength(1);
  });

  it('counts the same ID in separate calendars independently', () => {
    show([...baseline(98), timed('shared'), timed('shared', undefined, undefined, { calendarId: 'work' }), later()]);
    expect(screen.queryAllByText('shared')).toHaveLength(2);
    expect(screen.queryByText('hundredth')).toBeNull();
  });

  it('renders a repeated reference to the same occurrence only once', () => {
    const repeated = timed('repeated');
    show([...baseline(98), repeated, repeated, later(), nextDate()]);
    expect(screen.queryAllByText('repeated')).toHaveLength(1);
    expect(screen.queryByText('hundredth')).not.toBeNull();
    expect(screen.queryByText('next-date')).toBeNull();
  });

  it('retains the strict baseline edge when 100 matches already qualify', () => {
    show([...baseline(100), timed('baseline-end', '2026-07-01T12:00:00Z', '2026-07-01T13:00:00Z'),
      timed('baseline-overlap', '2026-07-01T11:59:00Z', '2026-07-01T13:00:00Z')]);
    expect(screen.queryByText('baseline-end')).toBeNull();
    expect(screen.queryByText('baseline-overlap')).not.toBeNull();
    expect(cards()).toHaveLength(101);
  });

  it('shows all 99 sparse year matches without manufacturing a 100th', () => {
    show([...baseline(98), timed('only-far', '2027-05-20T10:00:00Z', '2027-05-20T11:00:00Z')]);
    expect(screen.queryByText('only-far')).not.toBeNull();
    expect(cards()).toHaveLength(99);
  });

  it('counts only initial selected RSVP statuses', () => {
    show([...baseline(99), timed('declined', undefined, undefined, { selfResponseStatus: 'declined' }),
      timed('unanswered', undefined, undefined, { selfResponseStatus: 'needsAction' }),
      { ...later(), selfResponseStatus: 'tentative' }, sibling(), nextDate()]);
    expect(screen.queryByText('declined')).toBeNull();
    expect(screen.queryByText('unanswered')).toBeNull();
    expect(screen.queryByText('hundredth')).not.toBeNull();
    expect(screen.queryByText('next-date')).toBeNull();
  });

  it('counts ongoing events once, retains past cards, and does not count end==now', () => {
    show([...baseline(97), timed('ongoing', '2026-05-31T10:00:00Z', '2026-06-02T10:00:00Z'),
      timed('today-all-day', undefined, undefined, { isAllDay: true, start: { date: '2026-06-01' }, end: { date: '2026-06-02' } }),
      timed('just-ended', '2026-06-01T11:00:00Z', '2026-06-01T12:00:00Z'),
      timed('past', '2026-05-20T10:00:00Z', '2026-05-20T11:00:00Z'), later(), sibling(), nextDate()]);
    for (const id of ['ongoing', 'today-all-day', 'just-ended', 'past', 'hundredth', 'same-date']) {
      expect(screen.queryByText(id)).not.toBeNull();
    }
    expect(screen.queryByText('next-date')).toBeNull();
  });

  it('does not let cancelled or malformed records displace the valid 100th', () => {
    const parsed = parseEvents([{ id: 'cancelled', status: 'cancelled', start: { dateTime: '2026-06-02T10:00:00Z' } }], { sourceId: 's1', calendarId: 'primary' });
    show([...baseline(99), ...parsed, timed('bad-start', 'garbage'), timed('bad-end', undefined, 'garbage'),
      timed('backwards', '2026-06-02T10:00:00Z', '2026-06-02T09:00:00Z'), later(), sibling(), nextDate()]);
    expect(screen.queryByText('cancelled')).toBeNull();
    expect(screen.queryByText('hundredth')).not.toBeNull();
    expect(screen.queryByText('next-date')).toBeNull();
  });

  it('keeps strict past overlap independent of the future target', () => {
    show([...baseline(99), later(), nextDate(),
      timed('past-edge', '2026-05-02T11:00:00Z', '2026-05-02T12:00:00Z'),
      timed('past-overlap', '2026-05-01T12:00:00Z', '2026-05-02T12:00:01Z')]);
    expect(screen.queryByText('past-edge')).toBeNull();
    expect(screen.queryByText('past-overlap')).not.toBeNull();
    expect(screen.queryByText('hundredth')).not.toBeNull();
    expect(screen.queryByText('next-date')).toBeNull();
  });

  it.each([
    ['America/Los_Angeles', '2026-01-15T12:00:00-08:00', '2026-01-16T10:00:00-08:00', '2026-03-08T00:30:00-08:00', '2026-03-08T23:59:00-07:00', '2026-03-09T00:00:00-07:00'],
    ['America/Los_Angeles', '2026-09-15T12:00:00-07:00', '2026-09-16T10:00:00-07:00', '2026-11-01T00:30:00-07:00', '2026-11-01T23:59:00-08:00', '2026-11-02T00:00:00-08:00'],
    ['Asia/Kolkata', '2026-06-01T12:00:00+05:30', '2026-06-02T10:00:00+05:30', '2026-08-15T00:30:00+05:30', '2026-08-15T23:59:00+05:30', '2026-08-16T00:00:00+05:30'],
    ['America/Los_Angeles', '2026-11-01T12:00:00-08:00', '2026-11-02T10:00:00-08:00', '2026-12-31T00:30:00-08:00', '2026-12-31T23:59:00-08:00', '2027-01-01T00:00:00-08:00'],
  ])('includes the whole 100th local date in %s from %s', (tz, clock, base, first, late, midnight) => {
    process.env.TZ = tz;
    vi.setSystemTime(new Date(clock));
    show([...Array.from({ length: 99 }, (_, i) => timed(`local-base-${i + 1}`, base, base.replace('10:00', '11:00'))),
      timed('local-hundredth', first, late), timed('local-late', late, midnight),
      timed('local-next-midnight', midnight, midnight.replace('00:00', '01:00'))]);
    expect(screen.queryByText('local-hundredth')).not.toBeNull();
    expect(screen.queryByText('local-late')).not.toBeNull();
    expect(screen.queryByText('local-next-midnight')).toBeNull();
  });

  it.each([
    ['America/Los_Angeles', '2024-02-29T23:30:00-08:00', '2025-02-28T23:59:00-08:00', '2025-03-01T00:00:00-08:00'],
    ['Asia/Kolkata', '2024-02-29T00:30:00+05:30', '2025-02-28T23:59:00+05:30', '2025-03-01T00:00:00+05:30'],
    ['America/Los_Angeles', '2023-03-01T00:30:00-08:00', '2024-03-01T23:59:00-08:00', '2024-03-02T00:00:00-08:00'],
    ['Asia/Kolkata', '2026-12-31T23:30:00+05:30', '2027-12-31T23:59:00+05:30', '2028-01-01T00:00:00+05:30'],
  ])('caps at the complete clamped anniversary in %s from %s', (tz, clock, late, midnight) => {
    process.env.TZ = tz;
    vi.setSystemTime(new Date(clock));
    show([timed('anniversary-late', late, midnight),
      timed('anniversary-next-midnight', midnight, midnight.replace('00:00', '01:00'))]);
    expect(screen.queryByText('anniversary-late')).not.toBeNull();
    expect(screen.queryByText('anniversary-next-midnight')).toBeNull();
  });

  it.each([
    ['America/Los_Angeles', '2026-03-08T00:30:00-08:00', '2026-03-09T00:00:00-07:00'],
    ['Asia/Kolkata', '2026-03-08T00:30:00+05:30', '2026-03-09T00:00:00+05:30'],
  ])('counts local ongoing all-day spans once with exclusive ends in %s', (tz, clock, tomorrow) => {
    process.env.TZ = tz;
    vi.setSystemTime(new Date(clock));
    const allDay = (id: string, start: string, end: string) => timed(id, undefined, undefined,
      { isAllDay: true, start: { date: start }, end: { date: end } });
    show([...Array.from({ length: 97 }, (_, i) => timed(`march-base-${i + 1}`, tomorrow, tomorrow.replace('00:00', '01:00'))),
      allDay('multi-day', '2026-03-06', '2026-03-10'), allDay('today', '2026-03-08', '2026-03-09'),
      allDay('ended-midnight', '2026-03-07', '2026-03-08'),
      allDay('invalid-date', '2026-02-30', '2026-03-09'),
      allDay('invalid-end', '2026-03-08', '2026-03-32'),
      allDay('missing-end', '2026-03-08', ''),
      allDay('far-hundredth', '2026-05-10', '2026-05-11'),
      allDay('far-next-date', '2026-05-11', '2026-05-12')]);
    for (const id of ['multi-day', 'today', 'ended-midnight', 'far-hundredth']) expect(screen.queryByText(id)).not.toBeNull();
    expect(screen.queryByText('far-next-date')).toBeNull();
    expect(screen.queryByText('invalid-date')).toBeNull();
    expect(screen.queryByText('invalid-end')).toBeNull();
    expect(screen.queryByText('missing-end')).toBeNull();
    const today = screen.getByText('today').closest('.calendar-day-group');
    expect(today?.querySelector('.calendar-day-header')?.textContent).toBe('Today · Sunday');
  });
});
