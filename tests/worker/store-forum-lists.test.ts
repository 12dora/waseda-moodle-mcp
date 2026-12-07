/** Migration 0022 and the stored forum discussion lists (store/forum-lists.ts) on real SQLite. */

import { beforeEach, describe, expect, it } from 'vitest';
import type { StoredForumList } from '../../src/core/forum-list-store';
import { createD1Store, type D1Store } from '../../src/worker/store-d1';
import { createTestD1, type TestD1 } from '../helpers/d1-sqlite';

const NOW = Date.UTC(2026, 11, 7, 3, 0);
const DAY = 86_400_000;

const list = (forumCmid: number, over: Partial<StoredForumList> = {}): StoredForumList => ({
  forumCmid,
  numDiscussions: 2,
  complete: true,
  rows: [
    { discussion: 11, subject: 'Topic 11' },
    { discussion: 12, subject: 'Topic 12' },
  ],
  fetchedAt: NOW,
  ...over,
});

const count = (t: TestD1) => (t.sqlite.prepare('SELECT COUNT(*) AS n FROM forum_lists').get() as { n: number }).n;

describe('forum list store', () => {
  let t: TestD1;
  let store: D1Store;
  let userId: number;
  let otherId: number;

  beforeEach(async () => {
    t = createTestD1();
    store = createD1Store(t.db);
    userId = (await store.upsertUser({ moodleUserId: 7001, fullname: 'Taro Yamada', lang: 'ja' })).id;
    otherId = (await store.upsertUser({ moodleUserId: 7002, fullname: 'Hanako Suzuki', lang: 'ja' })).id;
  });

  it('stores lists per user and forum and reads the asked ones back in one query', async () => {
    await store.putForumLists(userId, [list(7001), list(7002, { numDiscussions: 30, complete: false })]);
    await store.putForumLists(otherId, [list(7001, { numDiscussions: 9 })]);
    const got = await store.getForumLists(userId, [7002, 7001, 7999]);
    expect(got.sort((a, b) => a.forumCmid - b.forumCmid)).toEqual([
      list(7001),
      list(7002, { numDiscussions: 30, complete: false }),
    ]);
    expect(await store.getForumLists(userId, [])).toEqual([]);
    expect((await store.getForumLists(otherId, [7001, 7002])).map((l) => l.numDiscussions)).toEqual([9]);
  });

  it('replaces the list of a forum and keeps more than 15 lists in separate statements', async () => {
    await store.putForumLists(userId, [list(7001)]);
    await store.putForumLists(userId, [list(7001, { numDiscussions: 3, fetchedAt: NOW + 5, rows: [] })]);
    const replaced = list(7001, { numDiscussions: 3, fetchedAt: NOW + 5, rows: [] });
    expect(await store.getForumLists(userId, [7001])).toEqual([replaced]);
    const many = Array.from({ length: 20 }, (_, i) => list(8000 + i));
    await store.putForumLists(userId, many);
    expect(
      await store.getForumLists(
        userId,
        many.map((l) => l.forumCmid),
      ),
    ).toHaveLength(20);
    await store.putForumLists(userId, []);
  });

  it('drops one forum, or all forums of the user only', async () => {
    await store.putForumLists(userId, [list(7001), list(7002)]);
    await store.putForumLists(otherId, [list(7001)]);
    await store.dropForumLists(userId, 7001);
    expect((await store.getForumLists(userId, [7001, 7002])).map((l) => l.forumCmid)).toEqual([7002]);
    await store.dropForumLists(userId);
    expect(await store.getForumLists(userId, [7001, 7002])).toEqual([]);
    expect(await store.getForumLists(otherId, [7001])).toHaveLength(1);
  });

  it('skips a row whose stored JSON is not a list', async () => {
    await store.putForumLists(userId, [list(7001), list(7002)]);
    t.sqlite.prepare("UPDATE forum_lists SET rows_json = '{}' WHERE forum_cmid = 7001").run();
    expect((await store.getForumLists(userId, [7001, 7002])).map((l) => l.forumCmid)).toEqual([7002]);
  });

  it('is purged after a day and goes with the account', async () => {
    await store.putForumLists(userId, [list(7001, { fetchedAt: NOW - DAY - 1 }), list(7002)]);
    expect(await store.purgeExpired(NOW)).toMatchObject({ forumLists: 1 });
    expect(count(t)).toBe(1);
    await store.deleteUser(userId);
    expect(count(t)).toBe(0);
  });
});
