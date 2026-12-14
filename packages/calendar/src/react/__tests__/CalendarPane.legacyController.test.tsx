import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CalendarPane } from '../CalendarPane.js';
import { createFakeController, makeEvent, SOURCE } from './helpers.js';

describe('CalendarPane with 0.1.0-style controller', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-06-01T12:00:00Z')); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });
  it('renders events when controller lacks getState and hydrate', () => {
    const full = createFakeController({ sources: [SOURCE], events: [makeEvent({ id: 'l1', summary: 'Legacy event' })] });
    const { getState, hydrate, retryDeferred, ...legacy } = full as any;
    void getState; void hydrate; void retryDeferred;
    render(
      <CalendarPane
        {...({ sources: [SOURCE], controller: legacy, selectedRsvpStatuses: new Set(['accepted', 'tentative', 'needsAction']), onRsvpStatusesChange: vi.fn() } as any)}
      />,
    );
    expect(screen.getByText('Legacy event')).toBeInTheDocument();
  });

  it('unions successful non-emitting manual loads without counting new manual-only identities; retains pre-request candidates across RSVP changes', async () => {
    const event = (id: string, day: string) => makeEvent({ id, summary: id, calendarId: 'primary', start: { dateTime: `${day}T10:00:00Z` }, end: { dateTime: `${day}T11:00:00Z` } });
    let events = [...Array.from({ length: 99 }, (_, i) => event(`base-${i}`, '2026-06-02')),
      event('original-on-manual-date', '2026-07-02'), event('later-candidate', '2026-08-15')];
    const controller = createFakeController({ sources: [SOURCE] });
    controller.getEvents = () => events;
    controller.loadDay = vi.fn(async () => { events = [...events, event('manual-only', '2026-07-05')]; });
    controller.subscribe = () => () => {};
    const props = { sources: [SOURCE], controller, selectedRsvpStatuses: new Set<'accepted'>(['accepted']), onRsvpStatusesChange: vi.fn() };
    const view = render(<CalendarPane {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle calendar weeks' }));
    fireEvent.click(screen.getByRole('button', { name: '2026-07-05' }));
    await act(async () => {});
    expect(screen.getByText('manual-only')).toBeInTheDocument();
    expect(screen.getByText('original-on-manual-date')).toBeInTheDocument();
    expect(screen.queryByText('later-candidate')).not.toBeInTheDocument();
    view.rerender(<CalendarPane {...props} selectedRsvpStatuses={new Set(['tentative'])} />);
    expect(screen.queryByText('manual-only')).not.toBeInTheDocument();
    view.rerender(<CalendarPane {...props} />);
    expect(screen.getByText('manual-only')).toBeInTheDocument();
    expect(controller.loadDay).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale load completion after replacing a non-emitting legacy controller', async () => {
    let resolve!: () => void;
    const events = Array.from({ length: 100 }, (_, i) => makeEvent({ id: `base-${i}`, start: { dateTime: '2026-06-02T10:00:00Z' }, end: { dateTime: '2026-06-02T11:00:00Z' } }));
    const old = createFakeController({ sources: [SOURCE], events, loadDay: () => new Promise<void>((r) => { resolve = r; }) });
    old.subscribe = () => () => {};
    const props = { sources: [SOURCE], controller: old, selectedRsvpStatuses: new Set<'accepted'>(['accepted']), onRsvpStatusesChange: vi.fn() };
    const view = render(<CalendarPane {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle calendar weeks' }));
    fireEvent.click(screen.getByRole('button', { name: '2026-07-05' }));
    const replacement = createFakeController({ sources: [SOURCE], events: [makeEvent({ id: 'new', summary: 'Replacement', start: { dateTime: '2026-06-02T10:00:00Z' }, end: { dateTime: '2026-06-02T11:00:00Z' } })] });
    view.rerender(<CalendarPane {...props} controller={replacement} />);
    await act(async () => { resolve(); });
    expect(screen.getByText('Replacement')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '2026-07-05' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps pre-request candidates on a manually requested date and unions overlapping multi-day additions', async () => {
    const event = (id: string, start: string, end: string) => makeEvent({ id, summary: id, calendarId: 'primary', start: { dateTime: start }, end: { dateTime: end } });
    let events = [...Array.from({ length: 99 }, (_, i) => event(`base-${i}`, '2026-06-02T10:00:00Z', '2026-06-02T11:00:00Z')),
      ...Array.from({ length: 100 }, (_, i) => ({ ...event(`tentative-${i}`, '2026-06-02T10:00:00Z', '2026-06-02T11:00:00Z'), selfResponseStatus: 'tentative' as const })),
      event('pre-request', '2026-07-05T10:00:00Z', '2026-07-05T11:00:00Z'),
      event('later', '2026-08-15T10:00:00Z', '2026-08-15T11:00:00Z')];
    const controller = createFakeController({ sources: [SOURCE] });
    controller.getEvents = () => events;
    controller.subscribe = () => () => {};
    controller.loadDay = vi.fn(async () => { events = [...events,
      event('overlaps-request', '2026-07-04T10:00:00Z', '2026-07-06T11:00:00Z')]; });
    const props = { sources: [SOURCE], controller, selectedRsvpStatuses: new Set<'tentative'>(['tentative']), onRsvpStatusesChange: vi.fn() };
    const view = render(<CalendarPane {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle calendar weeks' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '2026-07-05' })); });
    view.rerender(<CalendarPane {...props} selectedRsvpStatuses={new Set(['accepted'])} />);
    expect(screen.getByText('pre-request')).toBeInTheDocument();
    expect(screen.getByText('overlaps-request')).toBeInTheDocument();
    expect(screen.queryByText('later')).not.toBeInTheDocument();
    expect(controller.loadDay).toHaveBeenCalledWith('2026-07-05');
  });
});
