/**
 * The Store's stored due-list reads (migrations/0021_due_status_cache.sql): submission statuses
 * (services/submission/status-cache.ts) and announcement mentions (services/sweep/announce-store.ts).
 */

import type { DueSubmission } from './types';

export type StatusKind = 'assign' | 'quiz' | 'questionnaire' | 'forum';

/** One activity's status as a listing read it; `status` null = tombstone (the user's own write changed it). */
export interface StoredDueStatus {
  cmid: number;
  kind: StatusKind;
  status: DueSubmission | null;
  /** Epoch ms when the read started (or the write that made the tombstone ran); only the age limit uses it. */
  checkedAt: number;
  /**
   * Write generation (migration 0021). Assignment / quiz / questionnaire rows: the row's generation as the listing
   * read it before reading Moodle (0 = no row). Forum rows: the forum mark's generation then. The forum mark (cmid 0):
   * how often the user posted through this service.
   */
  gen: number;
}

/** A deadline found in an announcement (the discussion's subject plus its first post). */
export interface StoredMention {
  /** Link to the discussion. */
  url: string;
  subject: string;
  /** The deadline, epoch ms. */
  dueMs: number;
  evidence: string;
  /** When the discussion was posted, epoch ms. */
  postedMs: number;
}

/** One course's mentions; an empty list = read, nothing found (or no announcement forum). */
export interface StoredAnnouncements {
  courseId: number;
  mentions: readonly StoredMention[];
  /** Epoch ms of the read. */
  readAt: number;
}

/**
 * Worker only: the local entry has none (every read is then live). Callers treat a missing method and a failing one
 * alike for reads; the status tombstones are retried once (services/submission/status-cache.ts).
 */
export interface DueCacheMethods {
  /** Every status row of the user, tombstones and the forum mark included (one query). */
  getDueStatuses?(userId: number): Promise<StoredDueStatus[]>;
  /**
   * A listing's live reads. A forum row replaces one with an older mark gen, or with the same gen and an older
   * `checkedAt`; any other row only while the stored row's gen is still `row.gen` (a missing row counts as 0), so an
   * invalidation since the listing's read keeps its tombstone, and then only a tombstone or an older read. At most 100
   * bound values per statement (16 rows), all in one batch.
   */
  putDueStatuses?(userId: number, rows: readonly StoredDueStatus[]): Promise<void>;
  /**
   * Tombstone for `cmid` (cmid 0: the forum mark) and its gen + 1; always applies (no clock comparison). A new
   * non-forum row starts at a random gen ≥ 1, so a row the daily purge removed never reuses an old gen.
   */
  invalidateDueStatus?(userId: number, target: { cmid: number; kind: StatusKind }, at: number): Promise<void>;
  /** The user's announcement rows read at or after `since` (one query). */
  getAnnouncements?(userId: number, since: number): Promise<StoredAnnouncements[]>;
  /** Inserts or replaces the rows (a newer read wins). At most 100 bound values per statement (25 rows), one batch. */
  putAnnouncements?(userId: number, rows: readonly StoredAnnouncements[]): Promise<void>;
}
