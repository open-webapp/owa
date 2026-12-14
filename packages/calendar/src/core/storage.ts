import type { CalendarEvent } from './types.js';

/** Candidate bounds established by a completed full sync. */
export interface CalendarFullWindow {
  version: 1;
  start: string;
  end: string;
}

export interface SyncState {
  /** Per-calendar incremental sync tokens. */
  tokens: Record<string, string>;
  /** Per-calendar ms epoch of last full sync (optional; absent on 0.1.0 rows). */
  lastFullSyncAt?: Record<string, number>;
  /** Absent/unknown coverage requires a full candidate expansion, even with a fresh token. */
  fullWindowByCalendar?: Record<string, CalendarFullWindow>;
  /** ms epoch of last successful sync pass (optional; absent on 0.1.0 rows). */
  lastSyncAt?: number;
}

/** Persisted per-source row. `events` is an encrypted JSON string when written by the controller. */
export interface StorageRow {
  events: CalendarEvent[] | string | unknown[];
  syncState: SyncState | string | null | unknown;
  selectedIds: string[];
}

export interface StorageAdapter {
  get(sourceId: string): Promise<StorageRow | null>;
  put(sourceId: string, row: StorageRow): Promise<void>;
  delete(sourceId: string): Promise<void>;
  clear(sourceId: string): Promise<void>;
}

export interface CryptoAdapter {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}
