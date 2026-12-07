/** Migration 0021: stored due statuses and announcement mentions (store/due-cache.ts) on real SQLite. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredAnnouncements, StoredDueStatus } from '../../src/core/due-cache-store';
import { createD1Store, type D1Store } from '../../src/worker/store-d1';
import { createTestD1, type TestD1 } from '../helpers/d1-sqlite';

const NOW = Date.UTC(2026, 11, 7, 3, 0);
const DAY = 86_400_000;

const submitted = { status: 'submitted' as const, canContinue: false, submittedAt: null, graded: false, note: null };
const none = { ...submitted, status: 'none' as const, canContinue: true };

const status = (cmid: number, over: Partial<StoredDueStatus> = {}): StoredDueStatus => ({
  cmid,
  kind: 'assign',
  status: submitted,
  checkedAt: NOW,
  gen: 0,
  ...over,
});

const copy = (courseId: number, over: Partial<StoredAnnouncements> = {}): StoredAnnouncements => ({
  courseId,
  mentions: [
    {
      url: 'https://moodle.example.com/mod/forum/discuss.php?d=11',
      subject: 'Report deadline',
      dueMs: NOW + 3 * DAY,
      evidence: 'due 12/10',
      postedMs: NOW - DAY,
    },
  ],
  readAt: NOW,
  ...over,
});

/** Cloudflare D1 binds at most 100 values per statement; node:sqlite allows far more, so the tests enforce it. */
const D1_MAX_BOUND = 100;

/** The test database with D1's bound-value limit; `widest()` is the most values one statement bound so far. */
function d1Limited(t: TestD1): { db: D1Database; widest: () => number } {
  let widest = 0;
  const prepare = (sql: string) => {
    const stmt = t.db.prepare(sql);
    const bind = stmt.bind.bind(stmt);
    return Object.assign(stmt, {
      bind: (...values: unknown[]) => {
        if (values.length > D1_MAX_BOUND) throw new Error(`D1_ERROR: too many SQL variables (${values.length})`);
        widest = Math.max(widest, values.length);
        return bind(...values);
      },
    });
  };
  const db = new Proxy(t.db, { get: (target, prop) => (prop === 'prepare' ? prepare : Reflect.get(target, prop)) });
  return { db, widest: () => widest };
}

const count = (t: TestD1, table: string) =>
  (t.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('due cache store', () => {
  let t: TestD1;
  let store: D1Store;
  let widest: () => number;
  let userId: number;
  let otherId: number;

  beforeEach(async () => {
    t = createTestD1();
    const limited = d1Limited(t);
    widest = limited.widest;
    store = createD1Store(limited.db);
    userId = (await store.upsertUser({ moodleUserId: 7001, fullname: 'Taro Yamada', lang: 'ja' })).id;
    otherId = (await store.upsertUser({ moodleUserId: 7002, fullname: 'Hanako Suzuki', lang: 'ja' })).id;
  });

  it("stores statuses per user and activity and reads all of a user's rows in one query", async () => {
    await store.putDueStatuses(userId, [status(7201), status(7301, { kind: 'quiz', checkedAt: NOW - 20 * 60_000 })]);
    await store.putDueStatuses(otherId, [status(7201, { status: none })]);
    const all = await store.getDueStatuses(userId);
    expect(all.sort((a, b) => a.cmid - b.cmid)).toEqual([
      status(7201),
      status(7301, { kind: 'quiz', checkedAt: NOW - 20 * 60_000 }),
    ]);
    expect(await store.getDueStatuses(otherId)).toEqual([status(7201, { status: none })]);
  });

  it('an invalidation always wins (no clock comparison); a listing that read the older gen cannot write back', async () => {
    await store.putDueStatuses(userId, [status(7201, { status: none, checkedAt: NOW + 5_000 })]); // a clock ahead
    await store.invalidateDueStatus(userId, { cmid: 7201, kind: 'assign' }, NOW); // the user's own write
    expect(await store.getDueStatuses(userId)).toEqual([status(7201, { status: null, gen: 1 })]);
    await store.putDueStatuses(userId, [status(7201, { status: none, checkedAt: NOW + 9_000, gen: 0 })]);
    expect(await store.getDueStatuses(userId)).toEqual([status(7201, { status: null, gen: 1 })]);
    // a listing that read the tombstone (gen 1) stores the new answer
    await store.putDueStatuses(userId, [status(7201, { checkedAt: NOW + 1, gen: 1 })]);
    expect(await store.getDueStatuses(userId)).toEqual([status(7201, { checkedAt: NOW + 1, gen: 1 })]);
    // a tombstone for a cmid without a row is gen 1, so a listing that saw no row (gen 0) is refused too
    await store.invalidateDueStatus(userId, { cmid: 7202, kind: 'questionnaire' }, NOW);
    await store.putDueStatuses(userId, [status(7202, { kind: 'questionnaire', gen: 0 })]);
    const tomb = (await store.getDueStatuses(userId)).find((r) => r.cmid === 7202);
    expect(tomb).toMatchObject({ status: null });
    expect(tomb?.gen).toBeGreaterThanOrEqual(1);
  });

  it('at the same gen a later read wins over a live row; an older one is refused (whatever the order of writes)', async () => {
    await store.putDueStatuses(userId, [status(7201, { checkedAt: NOW + 2_000 })]); // refresh=true, started later
    await store.putDueStatuses(userId, [status(7201, { status: none, checkedAt: NOW })]); // a slow listing ends later
    expect(await store.getDueStatuses(userId)).toEqual([status(7201, { checkedAt: NOW + 2_000 })]);
    await store.putDueStatuses(userId, [status(7201, { status: none, checkedAt: NOW + 3_000 })]);
    expect(await store.getDueStatuses(userId)).toEqual([status(7201, { status: none, checkedAt: NOW + 3_000 })]);
  });

  it('forum rows carry the mark gen they read: a newer gen wins, an older one never replaces it', async () => {
    await store.invalidateDueStatus(userId, { cmid: 0, kind: 'forum' }, NOW);
    await store.invalidateDueStatus(userId, { cmid: 0, kind: 'forum' }, NOW);
    await store.putDueStatuses(userId, [status(7501, { kind: 'forum', gen: 1, status: none })]);
    await store.putDueStatuses(userId, [status(7501, { kind: 'forum', gen: 2, checkedAt: NOW - 1 })]); // newer gen
    await store.putDueStatuses(userId, [status(7501, { kind: 'forum', gen: 1, status: none, checkedAt: NOW + 9 })]);
    await store.putDueStatuses(userId, [status(7501, { kind: 'forum', gen: 2, status: none, checkedAt: NOW - 5 })]);
    const rows = await store.getDueStatuses(userId);
    expect(rows.find((r) => r.cmid === 0)).toMatchObject({ gen: 2, status: null }); // the mark counts posts
    expect(rows.find((r) => r.cmid === 7501)).toEqual(status(7501, { kind: 'forum', gen: 2, checkedAt: NOW - 1 }));
    await store.putDueStatuses(userId, [status(7501, { kind: 'forum', gen: 2, status: none, checkedAt: NOW })]);
    expect((await store.getDueStatuses(userId)).find((r) => r.cmid === 7501)).toMatchObject({ status: none });
  });

  it('binds at most 100 values per statement (D1): 16 status rows, 25 copies; skips unreadable rows', async () => {
    const many = Array.from({ length: 45 }, (_, i) => status(8000 + i));
    await store.putDueStatuses(userId, many);
    expect(await store.getDueStatuses(userId)).toHaveLength(45);
    expect(widest()).toBe(16 * 6);
    await store.putAnnouncements(
      userId,
      Array.from({ length: 60 }, (_, i) => copy(99000 + i)),
    );
    expect(await store.getAnnouncements(userId, 0)).toHaveLength(60);
    expect(widest()).toBe(25 * 4);
    t.sqlite.prepare("UPDATE due_statuses SET status_json = '{' WHERE cmid = 8000").run();
    t.sqlite.prepare("UPDATE due_statuses SET kind = 'lesson' WHERE cmid = 8001").run();
    expect(await store.getDueStatuses(userId)).toHaveLength(43);
    await store.putDueStatuses(userId, []);
  });

  it('stores announcement copies per course, a newer read replacing an older one', async () => {
    await store.putAnnouncements(userId, [copy(99101), copy(99102, { mentions: [], readAt: NOW - 3 * 3_600_000 })]);
    await store.putAnnouncements(otherId, [copy(99101, { mentions: [] })]);
    expect(await store.getAnnouncements(userId, NOW - 2 * 3_600_000)).toEqual([copy(99101)]);
    expect((await store.getAnnouncements(userId, 0)).map((r) => r.courseId).sort()).toEqual([99101, 99102]);
    await store.putAnnouncements(userId, [copy(99101, { mentions: [], readAt: NOW - 1 })]); // older: kept out
    expect(await store.getAnnouncements(userId, NOW)).toEqual([copy(99101)]);
    await store.putAnnouncements(userId, [copy(99101, { mentions: [], readAt: NOW + 5 })]);
    expect(await store.getAnnouncements(userId, NOW)).toEqual([copy(99101, { mentions: [], readAt: NOW + 5 })]);
    t.sqlite.prepare('UPDATE announcement_mentions SET mentions_json = \'[{"url":1}]\' WHERE course_id = 99102').run();
    expect((await store.getAnnouncements(userId, 0)).map((r) => r.courseId)).toEqual([99101]);
  });

  it('the guard itself refuses a statement binding more than 100 values', () => {
    const wide = d1Limited(t).db.prepare('SELECT 1');
    expect(() => wide.bind(...Array.from({ length: 101 }, () => 1))).toThrow(/too many SQL variables/);
  });

  it('a tombstone after the purge removed the row never reuses its gen, so an older listing stays refused', async () => {
    await store.putDueStatuses(userId, [status(7201, { checkedAt: NOW - 2 * DAY })]);
    await store.invalidateDueStatus(userId, { cmid: 7201, kind: 'assign' }, NOW - 2 * DAY); // a write on day 1
    const before = (await store.getDueStatuses(userId))[0]?.gen; // a slow listing read this gen on day 2
    expect(before).toBe(1);
    await store.purgeExpired(NOW); // removes the day-old row
    expect(count(t, 'due_statuses')).toBe(0);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    await store.invalidateDueStatus(userId, { cmid: 7201, kind: 'assign' }, NOW); // another write on day 2
    await store.putDueStatuses(userId, [status(7201, { status: none, gen: before })]); // the listing ends
    const rows = await store.getDueStatuses(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: null });
    expect(rows[0]?.gen).not.toBe(before);
  });

  it('purges statuses after a day and copies after two days; account deletion removes both', async () => {
    await store.putDueStatuses(userId, [status(7201, { checkedAt: NOW - DAY - 1 }), status(7202)]);
    await store.invalidateDueStatus(userId, { cmid: 0, kind: 'forum' }, NOW - 3 * DAY); // the mark stays
    await store.putAnnouncements(userId, [copy(1, { readAt: NOW - 2 * DAY - 1 }), copy(2, { readAt: NOW - DAY })]);
    expect(await store.purgeExpired(NOW)).toMatchObject({ dueStatuses: 1, announcements: 1 });
    expect(count(t, 'due_statuses')).toBe(2);
    expect(count(t, 'announcement_mentions')).toBe(1);
    await store.deleteUser(userId);
    expect(count(t, 'due_statuses')).toBe(0);
    expect(count(t, 'announcement_mentions')).toBe(0);
  });
});
