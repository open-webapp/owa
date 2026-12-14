import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCalendarController } from '../controller.js';
import { RefreshDeferredError } from '../fetch.js';
import { parseEvents } from '../events.js';
import type { CryptoAdapter, StorageAdapter } from '../storage.js';
import { createMemoryStorage, identityCrypto, installFakeFetch, type FakeReply } from '../../testing/index.js';

const NOW = new Date('2026-01-31T20:00:00Z');
const coverage = { version: 1, start: '2026-01-01T20:00:00.000Z', end: '2027-02-01T08:00:00.000Z' };
const occurrence = (id: string) => ({
  id, summary: id, recurringEventId: 'series', status: 'confirmed',
  start: { dateTime: '2026-09-01T10:00:00Z' }, end: { dateTime: '2026-09-01T11:00:00Z' },
});
const ok = (body: unknown): FakeReply => ({ status: 200, body });
let restore: () => void;
beforeEach(() => vi.stubEnv('TZ', 'America/Los_Angeles'));
afterEach(() => { restore?.(); vi.unstubAllEnvs(); });

function harness(options: { legacy?: boolean; age?: number; calendars?: string[]; window?: typeof coverage } = {}) {
  const storage = createMemoryStorage();
  const calendars = options.calendars ?? ['primary'];
  storage.rows.set('a', {
    events: parseEvents([occurrence('named-old')], { sourceId: 'a', calendarId: 'primary' }),
    selectedIds: calendars,
    syncState: {
      tokens: { primary: 'OLD' }, lastFullSyncAt: { primary: NOW.getTime() - (options.age ?? 0) },
      ...(!options.legacy && { fullWindowByCalendar: { primary: options.window ?? coverage } }),
    },
  });
  let clock = NOW;
  let deferred = false;
  const make = (adapters: { storage?: StorageAdapter; crypto?: CryptoAdapter } = {}) => createCalendarController({
    sources: [{ id: 'a', email: 'a@x.com' }], storage, crypto: identityCrypto, ...adapters,
    now: () => clock, getToken: async () => { if (deferred) throw new RefreshDeferredError(); return 'access'; },
  });
  const route = (events: (u: URL) => FakeReply) => {
    const fake = installFakeFetch((_req, u) => u.pathname.endsWith('/calendarList')
      ? ok({ items: calendars.map((id) => ({ id, primary: id === 'primary', accessRole: 'owner' })) })
      : events(u));
    restore = fake.restore;
    return fake.log;
  };
  const saved = async () => {
    const row = (await storage.get('a'))!;
    return { events: JSON.parse(row.events as string), sync: JSON.parse(row.syncState as string) };
  };
  return { make, route, saved, storage, setNow: (date: Date) => { clock = date; }, defer: () => { deferred = true; } };
}
function fullBounds(u: URL, end = '2027-02-01T08:00:00Z') {
  expect(u.searchParams.get('timeMin')).toBe('2026-01-01T20:00:00Z');
  expect(u.searchParams.get('timeMax')).toBe(end);
  expect(u.searchParams.get('singleEvents')).toBe('true');
  expect(u.searchParams.has('syncToken')).toBe(false);
}
function incremental(u: URL, token = 'OLD') {
  expect(u.searchParams.get('syncToken')).toBe(token);
  for (const key of ['timeMin', 'timeMax', 'singleEvents']) expect(u.searchParams.has(key)).toBe(false);
}

describe('persisted year candidate coverage', () => {
  it('hydrates encrypted legacy far events before gated refresh, updates known events and reloads', async () => {
    const h = harness({ legacy: true });
    const row = h.storage.rows.get('a')!;
    row.events = JSON.stringify(row.events);
    row.syncState = JSON.stringify(row.syncState);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const fake = installFakeFetch((_req, u) => {
      if (u.pathname.endsWith('/calendarList')) return ok({ items: [{ id: 'primary', primary: true }] });
      fullBounds(u);
      return ok({ items: [{ ...occurrence('named-old'), summary: 'updated' }, occurrence('new-far')], nextSyncToken: 'NEW' });
    });
    restore = fake.restore;
    const fetch = globalThis.fetch;
    let requested = false;
    globalThis.fetch = async (...args) => { requested = true; await pending; return fetch(...args); };
    const c = h.make();
    const seen: string[][] = [];
    c.subscribe(() => seen.push(c.getEvents().map((e) => e.id)));
    await c.hydrate();
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old']);
    expect(c.getEvents()).toBe(c.getEvents());
    expect(fake.log).toHaveLength(0);
    const refreshing = c.refresh();
    await vi.waitFor(() => expect(requested).toBe(true));
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old']);
    expect(c.getEvents()).toBe(c.getEvents());
    release();
    await refreshing;
    expect(c.getEvents().map((e) => [e.id, e.summary])).toEqual([['named-old', 'updated'], ['new-far', 'new-far']]);
    expect(seen[0]).toEqual(['named-old']);
    expect(seen.at(-1)).toEqual(['named-old', 'new-far']);
    expect(c.getEvents()).toBe(c.getEvents());
    const recreated = h.make();
    await recreated.hydrate();
    expect(recreated.getEvents()).toEqual(c.getEvents());
  });

  it('retains far deselected candidates and restores them before reselect network resolves', async () => {
    const h = harness({ calendars: ['primary', 'B'] });
    h.storage.rows.get('a')!.events = [
      ...parseEvents([occurrence('primary-far')], { sourceId: 'a', calendarId: 'primary' }),
      ...parseEvents([occurrence('B-far')], { sourceId: 'a', calendarId: 'B' }),
    ];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const fake = installFakeFetch((_req, u) => {
      return u.pathname.endsWith('/calendarList')
        ? ok({ items: [{ id: 'primary', primary: true }, { id: 'B' }] })
        : ok({ items: [occurrence('B-far')], nextSyncToken: 'B-NEW' });
    });
    restore = fake.restore;
    const fetch = globalThis.fetch;
    let requested = false;
    globalThis.fetch = async (...args) => { requested = true; await pending; return fetch(...args); };
    const c = h.make();
    await c.hydrate();
    await c.setSelectedIds('a', ['primary']);
    expect(c.getEvents().map((e) => e.id)).toEqual(['primary-far']);
    const recreated = h.make();
    await recreated.hydrate();
    const reselect = recreated.setSelectedIds('a', ['primary', 'B']);
    await vi.waitFor(() => expect(requested).toBe(true));
    expect(recreated.getEvents().map((e) => e.id)).toEqual(['primary-far', 'B-far']);
    release();
    await reselect;
    expect(fake.log.filter((r) => r.url.includes('/primary/events'))).toHaveLength(0);
    expect(recreated.getEvents().map((e) => e.id)).toEqual(['primary-far', 'B-far']);
  });

  it('keeps duplicate IDs from separate sources in source order with stable repeated reads', async () => {
    const storage = createMemoryStorage();
    for (const sourceId of ['b', 'a']) storage.rows.set(sourceId, {
      events: parseEvents([occurrence('same')], { sourceId, calendarId: 'primary' }), selectedIds: ['primary'],
    });
    const c = createCalendarController({ sources: [{ id: 'b', email: 'b@x' }, { id: 'a', email: 'a@x' }],
      storage, crypto: identityCrypto, now: () => NOW, getToken: async () => 'access' });
    await c.hydrate();
    expect(c.getEvents().map((e) => [e.sourceId, e.id])).toEqual([['b', 'same'], ['a', 'same']]);
    expect(c.getEvents()).toBe(c.getEvents());
  });

  it('publishes requested extra days without persisting them with year candidates', async () => {
    const h = harness();
    h.route((u) => {
      if (u.searchParams.has('syncToken')) {
        incremental(u);
        return ok({ items: [], nextSyncToken: 'NEW' });
      }
      expect(u.searchParams.get('timeMin')).toBe('2027-03-01T08:00:00Z');
      expect(u.searchParams.get('timeMax')).toBe('2027-03-02T08:00:00Z');
      return ok({ items: [{ ...occurrence('extra'), start: { date: '2027-03-01' }, end: { date: '2027-03-02' } }], nextSyncToken: 'DAY-TOKEN' });
    });
    const c = h.make();
    await c.hydrate();
    await c.loadDay('2027-03-01');
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old', 'extra']);
    expect(c.getEvents()).toBe(c.getEvents());
    const metadata = c.getEventRangeMetadata?.();
    expect(metadata?.candidateEvents.map((e) => e.id)).toEqual(['named-old']);
    expect(metadata?.loadedDateKeys).toEqual(['2027-03-01']);
    expect(c.getEventRangeMetadata?.()).toBe(metadata);
    expect(c.getEventRangeMetadata?.()?.candidateEvents).toBe(metadata?.candidateEvents);
    expect(c.getEventRangeMetadata?.()?.loadedDateKeys).toBe(metadata?.loadedDateKeys);
    await c.setSelectedIds('a', ['primary']); // persist with an extra day currently published
    const recreated = h.make();
    await recreated.hydrate();
    expect(recreated.getEvents().map((e) => e.id)).toEqual(['named-old']);
    expect(recreated.getEventRangeMetadata?.()?.loadedDateKeys).toEqual([]);
    expect((await h.saved()).sync.tokens.primary).toBe('OLD');
    expect((await h.saved()).sync.fullWindowByCalendar.primary).toEqual(coverage);
    await recreated.refresh(); // a day token must never replace the durable year token
    const seen: { events: string[]; days: readonly string[] }[] = [];
    c.subscribe(() => seen.push({ events: c.getEvents().map((e) => e.id), days: c.getEventRangeMetadata?.()?.loadedDateKeys ?? [] }));
    await c.refresh();
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old']);
    expect(seen[0]).toEqual({ events: ['named-old'], days: [] });
  });

  it('retains extras through retryDeferred, excludes in-year extra-only IDs from candidates and hides deselected extras', async () => {
    const h = harness({ calendars: ['primary', 'B'] });
    h.route((u) => ok({ items: [occurrence(u.pathname.includes('/B/') ? 'B-extra-only' : 'extra-only')] }));
    const c = h.make();
    await c.hydrate();
    await c.loadDay('2026-09-01');
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old', 'extra-only', 'B-extra-only']);
    expect(c.getEventRangeMetadata?.()?.candidateEvents.map((e) => e.id)).toEqual(['named-old']);
    h.defer();
    await c.retryDeferred();
    expect(c.getEventRangeMetadata?.()?.loadedDateKeys).toEqual(['2026-09-01']);
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old', 'extra-only', 'B-extra-only']);
    await c.setSelectedIds('a', ['primary']);
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old', 'extra-only']);
    expect(c.getEventRangeMetadata?.()?.candidateEvents.map((e) => e.id)).toEqual(['named-old']);
    expect((await h.saved()).events.map((e: { id: string }) => e.id)).toEqual(['named-old']);
  });

  it('does not republish an in-flight manual day after refresh clears it', async () => {
    const h = harness();
    h.route((u) => u.searchParams.has('syncToken')
      ? ok({ items: [], nextSyncToken: 'NEW' })
      : ok({ items: [{ ...occurrence('stale-extra'), start: { date: '2027-03-01' }, end: { date: '2027-03-02' } }] }));
    const fetch = globalThis.fetch;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let requested = false;
    globalThis.fetch = async (...args) => {
      const input = args[0];
      const url = input instanceof Request ? input.url : input;
      if (new URL(url).searchParams.has('timeMin')) { requested = true; await pending; }
      return fetch(...args);
    };
    const c = h.make();
    await c.hydrate();
    const loading = c.loadDay('2027-03-01');
    await vi.waitFor(() => expect(requested).toBe(true));
    await c.refresh();
    release();
    await loading;
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old']);
    expect(c.getEventRangeMetadata?.()?.loadedDateKeys).toEqual([]);
    await c.loadDay('2027-03-01');
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old', 'stale-extra']);
    expect(c.getEventRangeMetadata?.()?.loadedDateKeys).toEqual(['2027-03-01']);
  });

  it('uses validated local all-day bounds for reads and past pruning, retaining deselected future IDs', async () => {
    const h = harness();
    const raw = (id: string, start: string, end: string) => ({ id, start: { date: start }, end: { date: end } });
    h.storage.rows.get('a')!.events = parseEvents([
      raw('past', '2025-12-30', '2025-12-31'), raw('overlap', '2026-01-01', '2026-01-02'),
      raw('invalid', '2026-02-30', '2026-03-02'), raw('reversed', '2026-03-02', '2026-03-01'),
      raw('cap-day', '2027-01-31', '2027-02-01'), raw('beyond-cap', '2027-02-01', '2027-02-02'),
    ], { sourceId: 'a', calendarId: 'primary' }).concat(parseEvents([occurrence('retained')], { sourceId: 'a', calendarId: 'B' }));
    h.route((u) => { incremental(u); return ok({ items: [], nextSyncToken: 'NEW' }); });
    const c = h.make();
    await c.hydrate();
    expect(c.getEvents().map((e) => e.id)).toEqual(['overlap', 'cap-day']);
    expect(c.getEventRangeMetadata?.()?.candidateEvents.map((e) => e.id)).toEqual(['overlap', 'cap-day']);
    await c.refresh();
    expect(c.getEvents().map((e) => e.id)).toEqual(['overlap', 'cap-day']);
    const recreated = h.make();
    await recreated.hydrate();
    h.defer();
    await recreated.setSelectedIds('a', ['primary', 'B']);
    expect(recreated.getEvents().map((e) => e.id)).toEqual(['retained', 'overlap', 'cap-day']);
    expect((await h.saved()).events.map((e: { id: string }) => e.id)).not.toContain('past');
  });

  it.each(['events-encryption', 'sync-encryption', 'put'] as const)('%s rejection preserves new memory and old durable events/coverage', async (failure) => {
    const h = harness({ window: { ...coverage, version: 0 } });
    h.route((u) => { fullBounds(u); return ok({ items: [occurrence('new-far')], nextSyncToken: 'NEW' }); });
    const oldRow = structuredClone(h.storage.rows.get('a'));
    let encryptions = 0;
    const crypto = { ...identityCrypto, encrypt: async (value: string) => {
      encryptions++;
      if (encryptions === (failure === 'events-encryption' ? 1 : failure === 'sync-encryption' ? 2 : -1)) throw new Error('encrypt failed');
      return value;
    } };
    const storage = { ...h.storage, put: async (id: string, row: Parameters<StorageAdapter['put']>[1]) => {
      if (failure === 'put') throw new Error('put failed before mutation');
      await h.storage.put(id, row);
    } };
    const c = h.make({ storage, crypto });
    await c.refresh();
    expect(c.getEvents().map((e) => e.id)).toEqual(['new-far']);
    expect(c.getState()).toMatchObject({ loading: false, error: false });
    expect(c.getEvents()).toBe(c.getEvents());
    expect(h.storage.rows.get('a')).toEqual(oldRow);
    const recreated = h.make();
    await recreated.hydrate();
    expect(recreated.getEvents().map((e) => e.id)).toEqual(['named-old']);
    await recreated.refresh(); // old coverage remains unknown: full renewal, not incremental
    expect(recreated.getEvents().map((e) => e.id)).toEqual(['new-far']);
  });

  it('offline cap renewal retains encrypted far events across reload and retries full literal next-day bounds', async () => {
    const h = harness();
    h.setNow(new Date('2026-02-01T08:01:00Z'));
    let offline = true;
    const fake = installFakeFetch((_req, u) => {
      if (offline) return 'network-error';
      if (u.pathname.endsWith('/calendarList')) return ok({ items: [{ id: 'primary', primary: true }] });
      expect(u.searchParams.get('timeMin')).toBe('2026-01-02T08:01:00Z');
      expect(u.searchParams.get('timeMax')).toBe('2027-02-02T08:00:00Z');
      expect(u.searchParams.has('syncToken')).toBe(false);
      return ok({ items: [occurrence('renewed')], nextSyncToken: 'NEW' });
    });
    restore = fake.restore;
    const c = h.make();
    await c.refresh();
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old']);
    expect(c.getState().error).toBe(false);
    expect((await h.saved()).sync.fullWindowByCalendar.primary).toEqual(coverage);
    const recreated = h.make();
    await recreated.hydrate();
    expect(recreated.getEvents().map((e) => e.id)).toEqual(['named-old']);
    offline = false;
    await recreated.refresh();
    expect(recreated.getEvents().map((e) => e.id)).toEqual(['renewed']);
  });

  it('all failed selected calendars with empty cache retain the existing public error', async () => {
    const h = harness({ calendars: ['primary', 'B'] });
    h.storage.rows.get('a')!.events = [];
    h.route(() => ({ status: 500 }));
    const c = h.make();
    await c.refresh();
    expect(c.getEvents()).toEqual([]);
    expect(c.getState()).toMatchObject({ error: true, loading: false });
    expect(c.getSourceStatus()).toEqual({ a: 'error' });
  });

  it('expands legacy fresh tokens across all pages, publishes recurring candidates, and recreates with the final token', async () => {
    const h = harness({ legacy: true });
    const log = h.route((u) => {
      if (u.searchParams.has('syncToken')) { incremental(u, 'FINAL'); return ok({ items: [], nextSyncToken: 'NEXT' }); }
      fullBounds(u);
      return u.searchParams.has('pageToken')
        ? ok({ items: [occurrence('last-recurring')], nextSyncToken: 'FINAL' })
        : ok({ items: Array.from({ length: 101 }, (_, i) => occurrence(`recurring-${i}`)), nextPageToken: 'page-2' });
    });
    const c = h.make();
    const snapshots: string[][] = [];
    c.subscribe(() => snapshots.push(c.getEvents().map((e) => e.id)));
    await c.refresh();
    expect(c.getEvents()).toHaveLength(102);
    expect(snapshots.at(-1)).toContain('last-recurring');
    expect(log.filter((r) => r.url.includes('/events'))).toHaveLength(2);
    for (const req of log.filter((r) => r.url.includes('/events'))) fullBounds(new URL(req.url));
    const saved = await h.saved();
    expect(saved.events).toHaveLength(102);
    expect(saved.sync.fullWindowByCalendar.primary).toEqual(coverage);
    expect(saved.sync.tokens.primary).toBe('FINAL');
    const recreated = h.make();
    await recreated.hydrate();
    expect(recreated.getEvents()).toHaveLength(102);
    await recreated.refresh();
    expect(recreated.getEvents()).toHaveLength(102);
    expect((await h.saved()).sync.tokens.primary).toBe('NEXT');
  });

  it('uses token-only requests for current coverage', async () => {
    const h = harness();
    const log = h.route((u) => { incremental(u); return ok({ items: [], nextSyncToken: 'NEW' }); });
    const c = h.make();
    await c.refresh();
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old']);
    expect((await h.saved()).sync.fullWindowByCalendar.primary).toEqual(coverage);
    expect((await h.saved()).sync.tokens.primary).toBe('NEW');
    incremental(new URL(log.find((r) => r.url.includes('/events'))!.url));
  });

  it.each(['stale', '410'] as const)('%s full fetch uses literal year bounds on every page', async (reason) => {
    const h = harness({ age: reason === 'stale' ? 25 * 3600_000 : 0 });
    const log = h.route((u) => {
      if (u.searchParams.has('syncToken')) { incremental(u); return { status: 410 }; }
      fullBounds(u);
      return u.searchParams.has('pageToken') ? ok({ items: [occurrence('final')], nextSyncToken: 'FINAL' })
        : ok({ items: [], nextPageToken: 'page-2' });
    });
    await h.make().refresh();
    expect(log.filter((r) => r.url.includes('/events'))).toHaveLength(reason === '410' ? 3 : 2);
    const eventRequests = log.filter((r) => r.url.includes('/events'));
    for (const req of eventRequests.slice(reason === '410' ? 1 : 0)) fullBounds(new URL(req.url));
    expect((await h.saved()).sync.tokens.primary).toBe('FINAL');
  });

  it('renews coverage when the local cap date advances despite a fresh full timestamp', async () => {
    const h = harness();
    h.setNow(new Date('2026-02-01T08:01:00Z'));
    h.route((u) => {
      expect(u.searchParams.get('timeMax')).toBe('2027-02-02T08:00:00Z');
      expect(u.searchParams.has('syncToken')).toBe(false);
      return ok({ items: [], nextSyncToken: 'ROLLED' });
    });
    await h.make().refresh();
    expect((await h.saved()).sync.fullWindowByCalendar.primary.end).toBe('2027-02-02T08:00:00.000Z');
  });

  it('page-two failure retries the old token and retains old events/coverage while another calendar succeeds', async () => {
    const oldCoverage = { ...coverage, version: 0 };
    const h = harness({ calendars: ['primary', 'B'], window: oldCoverage, age: 3600_000 });
    let recovering = false;
    const log = h.route((u) => {
      if (u.pathname.includes('/B/')) return ok({ items: [occurrence('B-success')], nextSyncToken: 'B-NEW' });
      // Unknown coverage must force a full fetch even though OLD is fresh.
      fullBounds(u);
      if (!u.searchParams.has('pageToken')) return ok({ items: [occurrence('half-replacement')], nextPageToken: 'page-2' });
      return recovering ? ok({ items: [occurrence('complete')], nextSyncToken: 'COMPLETE' }) : { status: 500 };
    });
    const c = h.make();
    await c.refresh();
    expect(c.getEvents().map((e) => e.id).sort()).toEqual(['B-success', 'named-old']);
    expect(log.filter((r) => r.url.includes('/primary/events'))).toHaveLength(4);
    const saved = await h.saved();
    expect(saved.events.map((e: { id: string }) => e.id).sort()).toEqual(['B-success', 'named-old']);
    expect(saved.sync.tokens).toEqual({ primary: 'OLD', B: 'B-NEW' });
    expect(saved.sync.fullWindowByCalendar.primary).toEqual(oldCoverage);
    expect(saved.sync.lastFullSyncAt.primary).toBe(NOW.getTime() - 3600_000);
    expect(saved.sync.fullWindowByCalendar.B).toEqual(coverage);
    recovering = true;
    // Keep B out of the recovery pass so this assertion focuses on primary's retry.
    const recreated = h.make();
    await recreated.hydrate();
    await recreated.setSelectedIds('a', ['primary']);
    await recreated.refresh();
    expect(recreated.getEvents().map((e) => e.id).sort()).toEqual(['complete', 'half-replacement']);
    expect((await h.saved()).sync.tokens.primary).toBe('COMPLETE');
  });

  it('recreated controller retries the old incremental token after a later-page failure', async () => {
    const h = harness();
    let fail = true;
    const log = h.route((u) => {
      incremental(u);
      return u.searchParams.has('pageToken')
        ? fail ? { status: 500 } : ok({ items: [], nextSyncToken: 'COMPLETE' })
        : ok({ items: [occurrence('partial')], nextPageToken: 'page-2' });
    });
    await h.make().refresh();
    expect((await h.saved()).sync.tokens.primary).toBe('OLD');
    expect((await h.saved()).events.map((e: { id: string }) => e.id)).toEqual(['named-old']);
    fail = false;
    await h.make().refresh();
    expect(log.filter((r) => r.url.includes('/events'))).toHaveLength(6);
    expect((await h.saved()).sync.fullWindowByCalendar.primary).toEqual(coverage);
    expect((await h.saved()).sync.tokens.primary).toBe('COMPLETE');
    for (const req of log.filter((r) => r.url.includes('/events'))) incremental(new URL(req.url));
  });

  it('deferred refresh quietly preserves coverage and cached candidates', async () => {
    const h = harness();
    const log = h.route(() => { throw new Error('unexpected request'); });
    h.defer();
    const c = h.make();
    await c.refresh();
    expect(log).toHaveLength(0);
    expect(c.getState()).toMatchObject({ deferred: true, error: false });
    expect(c.getSourceStatus()).toEqual({ a: 'ok' });
    expect(c.getEvents().map((e) => e.id)).toEqual(['named-old']);
    expect((await h.saved()).sync.fullWindowByCalendar.primary).toEqual(coverage);
  });
});
