/** Stored due-list reads: submission statuses and announcement mentions (migration 0021, core/due-cache-store.ts). */

import type {
  DueCacheMethods,
  StatusKind,
  StoredAnnouncements,
  StoredDueStatus,
  StoredMention,
} from '../../core/due-cache-store';
import type { DueSubmission } from '../../core/types';
import { parseJson, toJson } from './rows';

interface StatusRaw {
  cmid: number;
  kind: string;
  status_json: string | null;
  checked_at: number;
  gen: number;
}

interface AnnouncementRaw {
  course_id: number;
  mentions_json: string;
  read_at: number;
}

/** D1 binds at most 100 values per statement. */
const D1_MAX_BOUND = 100;
/** Bound values per row of each multi-row INSERT. */
const STATUS_ROW_VALUES = 6;
const ANNOUNCE_ROW_VALUES = 4;
/** A new non-forum tombstone's gen: random, so a row the daily purge deleted never gets its old gen back. */
const GEN_SEED_RANGE = 1e12;

const KINDS: ReadonlySet<string> = new Set<StatusKind>(['assign', 'quiz', 'questionnaire', 'forum']);

const isStatus = (v: unknown): v is DueSubmission =>
  typeof v === 'object' && v !== null && typeof (v as { status?: unknown }).status === 'string';

function toStatus(r: StatusRaw): StoredDueStatus[] {
  if (!KINDS.has(r.kind)) return [];
  const base = { cmid: r.cmid, kind: r.kind as StatusKind, checkedAt: r.checked_at, gen: r.gen };
  if (r.status_json === null) return [{ ...base, status: null }];
  const status = parseJson<unknown>(r.status_json, null);
  return isStatus(status) ? [{ ...base, status }] : [];
}

const isMention = (v: unknown): v is StoredMention => {
  const m = v as Partial<StoredMention> | null;
  return (
    typeof m === 'object' &&
    m !== null &&
    typeof m.url === 'string' &&
    typeof m.subject === 'string' &&
    typeof m.dueMs === 'number' &&
    typeof m.evidence === 'string' &&
    typeof m.postedMs === 'number'
  );
};

function toAnnouncements(r: AnnouncementRaw): StoredAnnouncements[] {
  const list = parseJson<unknown>(r.mentions_json, null);
  if (!Array.isArray(list) || !list.every(isMention)) return [];
  return [{ courseId: r.course_id, mentions: list, readAt: r.read_at }];
}

/** Rows split so that no statement binds more than D1_MAX_BOUND values (status rows: 16, copies: 25). */
function chunks<T>(rows: readonly T[], valuesPerRow: number): T[][] {
  const size = Math.floor(D1_MAX_BOUND / valuesPerRow);
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

export function dueCacheMethods(db: D1Database): Required<DueCacheMethods> {
  return {
    async getDueStatuses(userId) {
      const { results } = await db
        .prepare('SELECT cmid, kind, status_json, checked_at, gen FROM due_statuses WHERE user_id = ?')
        .bind(userId)
        .all<StatusRaw>();
      return results.flatMap(toStatus);
    },

    async putDueStatuses(userId, rows) {
      // forum rows: a newer mark gen wins, at the same gen the later read; other rows only while the gen the listing
      // read is still stored (an invalidation since then keeps its tombstone), and the later read wins over a live row
      const statements = chunks(rows, STATUS_ROW_VALUES).map((chunk) =>
        db
          .prepare(
            `INSERT INTO due_statuses (user_id, cmid, kind, status_json, checked_at, gen)
             VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}
             ON CONFLICT(user_id, cmid) DO UPDATE SET kind = excluded.kind, status_json = excluded.status_json,
               checked_at = excluded.checked_at, gen = excluded.gen
             WHERE (excluded.kind = 'forum' AND (excluded.gen > due_statuses.gen
                 OR (excluded.gen = due_statuses.gen AND excluded.checked_at >= due_statuses.checked_at)))
               OR (excluded.kind != 'forum' AND due_statuses.gen = excluded.gen
                 AND (due_statuses.status_json IS NULL OR excluded.checked_at >= due_statuses.checked_at))`,
          )
          .bind(
            ...chunk.flatMap((r) => [
              userId,
              r.cmid,
              r.kind,
              r.status === null ? null : toJson(r.status),
              r.checkedAt,
              r.gen,
            ]),
          ),
      );
      if (statements.length > 0) await db.batch(statements);
    },

    async invalidateDueStatus(userId, target, at) {
      // the forum mark (cmid 0) is never purged, so it simply counts; other rows are purged after a day and must not
      // restart at a gen a listing that read the purged row still carries
      const seed = target.cmid === 0 ? 1 : 1 + Math.floor(Math.random() * GEN_SEED_RANGE);
      await db
        .prepare(
          `INSERT INTO due_statuses (user_id, cmid, kind, status_json, checked_at, gen) VALUES (?, ?, ?, NULL, ?, ?)
           ON CONFLICT(user_id, cmid) DO UPDATE SET status_json = NULL, checked_at = excluded.checked_at,
             gen = due_statuses.gen + 1`,
        )
        .bind(userId, target.cmid, target.kind, at, seed)
        .run();
    },

    async getAnnouncements(userId, since) {
      const { results } = await db
        .prepare(
          'SELECT course_id, mentions_json, read_at FROM announcement_mentions WHERE user_id = ? AND read_at >= ?',
        )
        .bind(userId, since)
        .all<AnnouncementRaw>();
      return results.flatMap(toAnnouncements);
    },

    async putAnnouncements(userId, rows) {
      const statements = chunks(rows, ANNOUNCE_ROW_VALUES).map((chunk) =>
        db
          .prepare(
            `INSERT INTO announcement_mentions (user_id, course_id, mentions_json, read_at)
             VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}
             ON CONFLICT(user_id, course_id) DO UPDATE SET mentions_json = excluded.mentions_json,
               read_at = excluded.read_at
             WHERE excluded.read_at >= announcement_mentions.read_at`,
          )
          .bind(...chunk.flatMap((r) => [userId, r.courseId, toJson(r.mentions), r.readAt])),
      );
      if (statements.length > 0) await db.batch(statements);
    },
  };
}
