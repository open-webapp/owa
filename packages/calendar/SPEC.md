# @open-webapp/calendar SPEC

## Scope

Read-only Google Calendar sync for N accounts ("sources"), local encrypted cache via host adapters, React presentation. No OAuth: the host provides `getToken(sourceId)`.

## Public surface

Package exports: `.`, `./testing`, `./styles.css`.

`.` re-exports: types (`Source`, `RsvpStatus`, `CalendarEvent`, `CalendarEventDateTime`, `CalendarEventAttendee`, `CalendarInfo`, `ParseContext`), events helpers (`DEFAULT_RSVP_STATUSES`, `reconcileSelectedCalendarIds`, `filterCalendarsByName`, `getCalendarEventKey`, `summarizeCalendarSelection`, `isAllDay`, `getRollingWindow`, `filterByRsvp`, `getOrganizerLabel`, `isEventCurrent`, `findNextUpcomingEvent`, `groupByDay`, `formatDayHeader`, `formatRibbonLabel`, `DayGroup`, `deriveSelfResponseStatus`, `extractJoinUrl`, `parseEvent`, `parseEvents`), storage types (`SyncState`, `StorageRow`, `StorageAdapter`, `CryptoAdapter`), fetch (`CalendarFetchError`, `fetchCalendarList`, `fetchEvents`, `EventsPage`, `RefreshDeferredError`, `isRefreshDeferredError`), `syncCalendar`, `reconcileSelection`, `applyChanges`, controller (`createCalendarController`, `CalendarController`, `CalendarControllerOptions`, `CalendarControllerState`, `SourceStatus`), UI (`CalendarPane`, `CalendarPaneProps`, `RsvpSelection`, `CalendarSelector`).

`./testing`: `runStorageAdapterContract`, `StorageContractHarness`, `LEGACY_EVENT`, `createMemoryStorage`, `identityCrypto`, `installFakeFetch`/`FakeReply`. Requires optional peer `vitest`.

0.18.0 also exports the types `CalendarFullWindow` (storage coverage) and `CalendarEventRangeMetadata` (optional controller getter). Candidate/date/horizon helpers remain internal.

## Controller invariants

1. `refresh()` and `hydrate()` never reject. Each source is refreshed independently and concurrently.
2. `hydrate()` loads stored rows and publishes cached events before any network call; an offline refresh keeps known cache, without proving completeness. Concurrent hydration/refresh/selection/day-load operations await a shared per-source load promise.
3. `getEvents()` intentionally broadens in 0.18.0: RSVP-agnostic selected-calendar candidates in `sources` order, with valid bounds overlapping now-30 elapsed days through the exclusive year cap, unioned with explicit day results and deduplicated by source/calendar/event identity. It is not the pane's displayed subset. References are stable between publishes; each publish rebuilds the snapshot.
4. Persistence is best effort; failure never affects in-memory state.
5. Rows: `events` and `syncState` encrypted JSON strings; `selectedIds` plain. Reads accept plain legacy values (0.1.0 rows included); corrupt/undecryptable data yields empty state.
6. Selection: stored selection filtered to existing calendars on refresh; if empty, primary (else first). Primary is not forced.
7. `setSelectedIds(id, ids)` ignores an empty list (at least one calendar stays selected), persists, notifies, and runs a pass for newly added calendars. It does not drop events or tokens of deselected calendars; they are retained and hidden by the read-time filter.
8. `clearSelectedIds(id)` sets the selection to the primary calendar (else first).
9. Default selection before any refresh is primary.
10. Pruning: on refresh, stored events whose end is strictly before now-30d are removed.
11. `loadDay(dateKey)` synchronizes a requested local day even outside the automatic range/year cap. Extra-day data is memory-only, never persisted, and cleared by `refresh()` or controller recreation; `retryDeferred()` retains it. Extra-only events never supply the automatic 100th; automatic duplicates count once. Successful sources/calendars can contribute despite another failing.
12. Optional `getEventRangeMetadata?(): CalendarEventRangeMetadata` returns `{ candidateEvents: readonly CalendarEvent[]; loadedDateKeys: readonly string[] }`, published alongside events with stable references between publishes. Candidates exclude extra-only events; date keys describe completed nonempty explicit loads. Metadata is not persisted. Existing controllers need not add this method.

## Deferred refresh

- `RefreshDeferredError`, or any error with `deferred: true`, marks a pass as deferred (`isRefreshDeferredError`).
- A deferred pass is quiet: no status change, no error flag, no immediate retry. `getState().deferred` is `true`.
- `retryDeferred()` re-runs a pass.

## getState

`getState()` returns `{ loading, error, deferred, lastSyncAt }`:

- `loading`: a pass is in flight.
- `error`: true only when every selected calendar (across sources) errored and `getEvents()` is empty.
- `deferred`: last pass was deferred.
- `lastSyncAt`: max per-source ms epoch of the last pass, or `null`.

## sourceStatus

| Event | Status |
| --- | --- |
| successful refresh (or some calendars succeed, none with scope error) | `ok` |
| 403 containing `insufficientPermissions` | `needs-scope` |
| 401, other 403, other HTTP, parse error, unexpected exception | `error` (when all targeted calendars failed) |
| network failure | unchanged (cached events retained) |
| deferred pass | unchanged |

Initial: `ok` for every source.

## Sync

- Public `getRollingWindow(now)` remains now-30d .. now+30d in elapsed time, with ISO timestamps. Candidate sync uses a separate range: now-30 elapsed days through the exclusive local midnight after next year's anniversary date, with Feb 29 clamped to Feb 28. API times omit milliseconds.
- Full sync when: no `syncToken`, no `lastFullSyncAt`, full-sync age >24h, or stored coverage does not enclose the requested candidate range at the current version. Advancing local cap dates therefore require renewal. Uses `singleEvents=true`, `timeMin/timeMax`, `maxResults=250`, all pages without a 100-item early stop.
- Incremental otherwise: `syncToken` plus pagination only (no time params); changes applied by event id; cancelled removed. Token presence alone does not establish coverage.
- 410 (`CalendarFetchError.kind === 'gone'`): fall back to full windowed sync.
- All pages complete before replacing a calendar's events/token/full-sync timestamp/coverage. A failed later page cannot advance coverage or publish half a calendar. A failed calendar is retried once immediately (deferred errors excluded); its previous data/token/coverage survive, subject to normal pruning. Other calendars/sources can succeed independently; there is no all-source transaction.
- `CalendarFetchError.kind`: `network | auth | scope | gone | http`.
- Year candidates increase initial/full-sync traffic and cache size; valid incremental coverage and local RSVP recalculation avoid fetching per chip change.

## Event key

`getCalendarEventKey(event)` = `${sourceId}:${calendarId}:${eventId}` (e.g. `src1:calA:ev1`). This is the one intentional divergence from notesdiary (`calA:ev1`), kept by decision for multi-source.

## Adapter contract

`StorageAdapter` and `CryptoAdapter` as in README. `runStorageAdapterContract(factory)` is the normative test suite; a host adapter must pass it. Harness fields: `storage`, `crypto`, optional `seedRaw`, `wrongKeyCrypto`, `encryptedFixture`, `corruptRow`.

Optional `SyncState.fullWindowByCalendar?: Record<string, CalendarFullWindow>` records completed full coverage; `CalendarFullWindow = { version: 1; start: string; end: string }`. It is inside the existing encrypted sync-state payload, written with events and tokens in one best-effort per-source row. Legacy plain/encrypted rows still hydrate immediately. Missing, unknown or insufficient coverage forces a full online expansion even with a fresh legacy token; failed expansion preserves prior coverage. Adapter method signatures are unchanged.

## Automatic displayed range

- The pane retains strict overlap with the past lower bound and the exact baseline end `now + 30 * 24h`. If >=100 eligible occurrences start before that end, keep the baseline and every matching overlap, even >100; do not round its end to midnight.
- Otherwise extend through the complete local start date of the chronological 100th eligible occurrence, ending at the following local midnight, never before baseline or after the year cap. Fewer than 100 known through the cap means use the cap and show available matches, without claiming exhaustive availability offline or after partial sync.
- Eligible: selected calendars/sources, active RSVP membership after optimistic overrides, valid ordered start/end, end strictly after now. Ongoing timed events and today's all-day events qualify; ended retained past events do not. All-day bounds are local midnights with exclusive end. Sort by start instant, deduplicate source/calendar/event keys; recurring instances and copies on different calendars count separately. Open-detail exemptions are display-only.
- Explicit loaded dates form a separate displayed union, filtered by RSVP, without extending the automatic target. Strip bounds/dimming follow the displayed range rather than the cached year. Unaccepted counts effective `needsAction` in the displayed union (past and extras included), deduplicated before RSVP filtering; hidden year candidates/detail-only retention do not contribute. Badge never feeds the horizon; retain zero, `99+` and full accessible counts.
- Example (UTC local): June 1, 2026 at 12:00 has a July 1 at 12:00 baseline. With 99 qualifying baseline matches and the 100th on July 5, include all matching July 5 events, exclude July 6 automatically, and keep later candidates cached. With 140 baseline matches, show all 140 and retain July 1 at 12:00. Cap: June 2, 2027 at 00:00.
- Legacy controllers without metadata use supplied in-cap events as known candidates and pane-tracked explicit requests; pre-mount manual results cannot be distinguished. No new mandatory method/prop. Empty copy: `No matching events in the displayed date range`.
- Host owns refresh cadence, token acquisition, storage/encryption and RSVP writes; the pane recalculates on effective RSVP, selection, candidate and clock changes without fetching on chip changes.

## UI contract

`CalendarPane` and `CalendarSelector` props as in README.

- Accepted, Maybe and Declined independently toggle current supplied membership. Unaccepted (O) is exclusive: selecting it enters O mode, and clearing it restores an internal non-persisted saved selection. Accepted, Maybe or Declined clicks exit O mode and update that independent membership. O is pressed iff needsAction is selected; unanswered events follow that membership within calendar/window filters. Defaults are accepted/tentative. Removing the last independent status returns those defaults. Explicit empty or other non-conforming host sets remain unnormalized, without callbacks on rerender.
- Ribbon labels center in the actual intersection: top = max(ribbon top, viewport top, measured chip bottom, that day's header bottom); bottom = min(ribbon bottom, viewport bottom). Empty intersections have zero height. This covers empty Today before an event day and short ribbons, updating on scroll, resize, rendered-content and mounted theme changes.
- CalendarPane renders a week strip. Its active day reuses the existing scoped active/focus palette-token highlight. `onClose`, when supplied, renders a close control that calls the callback. The strip hooks are `.calendar-week-strip`, `.calendar-week-strip-day`, and `.calendar-week-strip-day--active`.

- Both accept `theme?: 'system' | 'light' | 'dark'`; omitted/`undefined` means `'system'`. System follows OS/browser color-scheme changes live; explicit modes ignore OS changes.
- A mounted prop change applies without remounting or resetting dropdown open/query/focus/keyboard-active state, calendar selection or current RSVP selection, and without theme-induced callbacks or controller refreshes.
- Every pane return state uses the requested mode, forwarded to every internal selector. Standalone selectors resolve their own mode, including system inside an opposite-theme ancestor. Adjacent/nested roots remain independent.
- Theme-picker UI, preference persistence and custom slot styling belong to the host; theme is not controller/storage state.

- `CalendarPane` gains `connected?` (default `sources.length > 0`), `needsReauth?` (default: all sources `needs-scope`), `onConnect?`, `onReconnect?`.
- `emptyState` replaces the built-in not-connected block; `sourceNotice` renders per `needs-scope` source.
- Multi-source (2+ sources): events colored per source, email shown.
- CalendarPane has one footer combobox opening a shared searchable dropdown, grouped under account headings for multiple sources. Clear resets only its account to primary (else first); filtered Select all adds only that account's matches, retaining existing selections. Each account keeps its last selected calendar, including a non-primary selection. Calendar IDs shared across accounts remain independent.
- Exported standalone CalendarSelector retains its single-list props and behavior, including filtered Select all, Clear and last-selection protection.
- Pane selector geometry is a breaking visual contract in 0.10.0: its upward dropdown is trigger-left aligned, constrained to the pane's 16px horizontal content inset, and may shrink below its normal 220px minimum when that inset requires it (320px remains the normal maximum). While open, the full popup is limited to the nearest pane/viewport intersection above the trigger after the preserved 6px clearance; fixed controls remain reachable and the listbox shrinks and scrolls, retaining its 240px cap when space permits. Open geometry updates for pane/root and window resize, scrolling, query/group/theme layout changes, and cleans up on close/unmount. This does not change pane root height, footer allocation, public props, callbacks, selection, data, or standalone placement/sizing.
- Plain left click on an event title opens an in-pane event details overlay (0.13.0, redesigned 0.14.0): a bottom sheet with `role="dialog"` and `aria-modal="true"`. Top to bottom: a top row (time or "All day", Join when `joinUrl`, read-only RSVP status, close), the title, an Organizer row (`(you)` when `organizer.self`), the calendar/source line with location, the plain-text description, Invitees, Change RSVP, and "Open in Google Calendar" (shown only when `htmlLink` is present).
- Invitees (0.14.0): heading `Invitees (N)` with N the total attendee count; summary of `yes`/`maybe`/`awaiting`/`no` counts with zero buckets omitted (unknown status counts as awaiting; empty list gives ""); order organizer, self, accepted, tentative, needsAction, declined, then name (display name, else email) case-insensitively; an organizer who is self appears once, first; `Organizer` and `(you)` tags; at most 10 rows, with a `Show all N` / `Show fewer` toggle (`aria-expanded`).
- Hidden rows (0.14.0): no attendees or only self hides Invitees and Change RSVP; no self attendee (not invited) shows Invitees and hides Change RSVP; Change RSVP shows only when `onRsvpChange` is provided and the user is invited. The Organizer row shows whenever an organizer label exists.
- Change RSVP (0.14.0): optional `onRsvpChange?: (event, status, note?: string) => Promise<void>` on `CalendarPane`. Host-owned write; the package never writes to Google and adds no scopes. Choosing a radio only selects (no write); a note input (max 500) and Send appear, and Send calls the prop once with the trimmed note or `undefined` (0.15.0). The host passes the note to Google `attendees[].comment` with `sendUpdates`; only the organizer sees it. Re-clicking the saved status or Escape in the note field cancels; Retry resends status and note. Radiogroup of Yes (accepted), Maybe (tentative), No (declined), with arrow-key movement. Optimistic: overlay and card show the new status at once, options are disabled while pending. On rejection, a synchronous throw, or no settle within `RSVP_PENDING_TIMEOUT_MS` (60000 ms), the override rolls back and the inline error "Couldn't update RSVP. Retry" shows (Retry resends the last status). The override clears when a refresh delivers that event. A late result after timeout is ignored. A pending write continues to time out after the overlay closes.
- Filter interaction (0.14.0): if the new status is hidden by the RSVP filter, the overlay stays open; the card leaves the list only after the overlay closes. The existing rule that changing RSVP filter chips or selection closes the overlay is unchanged.
- Footer-safe (0.14.0): with a rendered footer (`.calendar-pane--has-footer`), the backdrop and sheet end at the footer's top edge (`bottom: var(--calendar-footer-height)`); the footer is visible, undimmed and clickable. Clicking the footer closes the overlay and the footer action still proceeds; focus return to the title is skipped when the footer action takes focus. Sheet max-height is 80% of the area above the footer.
- Close with Escape, the X button and backdrop clicks. Focus is trapped while open and returns to the title on close. There is no opt-out prop.
- The `popupName` window (`window.open(htmlLink, popupName)`, falling back to `_blank`) opens only from the overlay's link. Modified clicks (ctrl/cmd/shift/alt/middle) on a title keep native new-tab behavior. Events without `htmlLink` open the overlay only.
- Timed meeting headers show time on the left and a right-aligned `[Join] [RSVP glyph]` pair with a 4px gap, followed by title and organizer. Join is shown iff `joinUrl` is truthy and retains its URL, `_blank`, `noopener noreferrer` and click propagation stop. Without Join, the RSVP glyph stays right aligned. The pair stays together when the header wraps on narrow layouts.
- Built-in copy is fixed: see README "Built-in copy".

- Each day group has a 16px `aria-hidden` vertical ribbon left of its events showing a rotated `Mmm D` label (no year, no Today/Tomorrow; `formatRibbonLabel`); ribbons alternate between two tones by day parity (`data-parity="even|odd"`, days since 1970 of the date key mod 2), stable across scroll, filter and month boundaries. Today is not flagged on the ribbon. "Today" is the browser-local date. The RSVP bar is a 3px right border on event rows. Sticky day headers show `Today · {weekday}`, `Tomorrow · {weekday}`, otherwise `{weekday}` using the date key's full English weekday without timezone shifts or a year suffix. Tomorrow recognition crosses month/year boundaries. Header layout and vertical ribbon styling are unchanged.

## Styling

Join uses exactly the RSVP glyph's status foreground, background and border for accepted/tentative/needsAction/declined in light, dark and system modes. Both have a compact 24px outer height, 1px solid border and 4px radius; Join has intrinsic text-fitting width and 8px horizontal padding. Hover underlines Join without changing its status palette; keyboard focus shows a 2px theme-focus outline with 2px offset.

The event details overlay uses `.calendar-event-details` (backdrop, stopping at the footer's top edge when `.calendar-pane--has-footer` is set) and `.calendar-event-details-sheet` (bottom sheet, max 80% of the area above the footer, internal scroll). Layout hooks: `-toprow`, `-time`, `-header`, `-title`, `-close`, `-body`, `-organizer`, `-calendar`, `-location`, `-description`, `-invitees` (`h3`, `-invitee-summary`, `ul`/`li`), `-tag`, `-rsvp` (`[role='radiogroup']`, `[role='radio']`, `-rsvp-status`), `-open`. Both use the pane's palette tokens and follow its `theme`.

`./styles.css` is standalone. Each `.calendar-pane` and `.calendar-selector` root has `data-calendar-theme` and resets the full semantic palette, including scoped native-control `color-scheme`. Light defaults, explicit-dark overrides and system-only dark media rules preserve the existing palette while preventing opposite-theme ancestor leakage. No document/body attributes or global theme state are changed. Built-in prompts, errors, loading/empty states, events, RSVP chips/badge, footer and selector controls are covered; hosts style their own `emptyState`, `sourceNotice` and `renderEventAction` content. Variables: `--calendar-footer-height`, `--chip-row-height` (optional host overrides), `--calendar-day-ribbon-a` / `--calendar-day-ribbon-b` (alternating day ribbon colours by parity), `--rsvp-bar` (internal). Ribbon labels use measured bounds instead of the former `--calendar-day-header-height` offset. No required host variables.

The selector-trigger exception retains its padded, rounded 36px-minimum trigger, decorative 12px chevron, themed surface/hover/keyboard focus, full accessible name with visual ellipsis, default 64px footer and 6px upward-dropdown clearance. The 0.10.0 pane-only popup correction replaces the older fixed right-alignment/minimum-width geometry with the approved trigger-left, pane-inset, available-height behavior above; standalone geometry is unchanged.

The user-approved action-only visual exception applies to `.calendar-selector-actions > button` (Done, Select all and Clear), in standalone and grouped footer selectors. Resting background is transparent, border is zero, shadow is none, font is inherited, color uses `--calendar-selector-text` and cursor is pointer. Hover uses `--calendar-hover`; pointer focus has no decorative outline, and keyboard `:focus-visible` uses a 2px solid `--calendar-focus` outline with 2px offset. Action padding, row flex layout and 8px gap/top/bottom margins, footer/dropdown geometry, trigger/search/option styling and other native-control defaults remain unchanged. Selection semantics, account isolation, callbacks, keyboard behavior and Done/Escape focus return are preserved.

## Versioning

0.18.0 is a BREAKING pre-1.0 minor: `getEvents()` broadens to year candidates plus explicit days, and the pane uses an RSVP-dependent automatic horizon. Optional getter/coverage metadata preserves existing host calls, props and adapter method signatures. Old rows still read; missing coverage requires full online expansion. Public `getRollingWindow` remains ±30 days. See README's current release note for the complete range/count/cache contract.

Independent semver; tag `calendar-v<version>` publishes. Approved changes to frozen observable visual contracts also require a breaking pre-1.0 minor bump.

Independent semver; tag `calendar-v<version>` publishes. Breaking changes to exports, row shapes, selection semantics or status semantics require a major (0.x: minor) bump. 0.2.0 is a BREAKING minor (selection semantics, cache/storage row fields, pane behavior); 0.1.0 rows still read.

0.4.0 is a BREAKING pre-1.0 minor for the requested observable pane UI change from per-account footer triggers to one grouped selector; standalone selector compatibility is preserved.

0.5.0 is an additive minor for optional component themes, with no migration or breaking behavior change. The default remains OS-selected styling.

0.9.0 is a BREAKING pre-1.0 minor for the user-approved replacement of frozen native dropdown-action appearance with flat themed Done, Select all and Clear. Other visual, interaction, API and storage contracts remain intact; no data migration is required.

0.16.0 is an additive, non-breaking minor: Optional `resolveContact?: (email: string) => { name?: string; photoUrl?: string } | undefined` on `CalendarPane`: in the event details overlay, a returned `name` wins over the event `displayName` (and email) on invitee rows and the organizer row, and the organizer label in list rows resolves the same way (via `getOrganizerLabel(event, resolveContact?)`, "You" kept when `organizer.self` and nothing resolves, multi-source rows keep the `· <account email>` suffix); a 20px round avatar `img` renders only when `photoUrl` is returned, in the overlay only (list rows never render avatars). The host normalizes emails; the package passes the email as given by the event. Absent prop or `undefined` result leaves output unchanged. Calendar has no dependency on `@open-webapp/contacts`; hosts wire any lookup. No migration is required.

0.17.0 is an additive, non-breaking minor: `loadDay(dateKey)` adds a requested day to the controller's current in-memory snapshot without persisting extra-day data. CalendarPane adds a week strip whose active day reuses existing active/focus palette tokens, plus a rendered `onClose` control. No migration is required.

0.15.0 is an additive, non-breaking minor: `onRsvpChange` gains an optional third `note` argument, and choosing a status no longer writes until Send is pressed. The overlay top row drops the RSVP glyph. No migration is required.

0.14.0 is an additive, non-breaking minor. It adds the redesigned event details overlay layout, the Invitees section, the optional `onRsvpChange` host-owned RSVP write with optimistic update and rollback, footer-safe overlay geometry and the `--calendar-footer-height` use. Existing props, return values, storage rows and contract tests are unchanged; no migration is required.

0.13.0 is a BREAKING pre-1.0 minor. Title clicks open the in-pane event details overlay instead of the `popupName` window, which is now reached only through the overlay's link. `CalendarEvent` gains optional `location`, `description` and `attendees` (`CalendarEventAttendee`), so existing rows still read. No storage migration is required.

0.10.0 is a BREAKING pre-1.0 minor for the user-approved CalendarPane selector-popup geometry correction: trigger-left placement, pane-relative adaptive width and pane/viewport-relative available height replace the prior fixed right-aligned/minimum-width behavior. The 64px default footer, 36px-minimum trigger, 6px upward clearance, standalone selector geometry, public API, selection/data contracts and storage schema remain unchanged; no migration is required.
