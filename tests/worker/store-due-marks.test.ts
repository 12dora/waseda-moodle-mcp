/** Migration 0019 and the manual due marks (store/due-marks.ts) on real SQLite. */

import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_DUE_MARKS } from '../../src/core/services/due-marks';
import { createD1Store, type D1Store } from '../../src/worker/store-d1';
import { createTestD1, type TestD1 } from '../helpers/d1-sqlite';

const COPY = { body: { items: [] }, createdAt: 1 };
const copies = (t: TestD1, userId: number) =>
  (t.sqlite.prepare('SELECT COUNT(*) AS n FROM console_cache WHERE user_id = ?').get(userId) as { n: number }).n;
const rows = (t: TestD1) => (t.sqlite.prepare('SELECT COUNT(*) AS n FROM due_marks').get() as { n: number }).n;

describe('due marks store', () => {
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

  it('stores, replaces and deletes one mark per user and key', async () => {
    await store.putDueMark(userId, { key: 'cm:5001', state: 'done', markedAt: 10 });
    await store.putDueMark(userId, { key: 'tx:1k2j3h', state: 'not_mine', markedAt: 11 });
    await store.putDueMark(userId, { key: 'cm:5001', state: 'not_mine', markedAt: 12 });
    await store.putDueMark(otherId, { key: 'cm:5001', state: 'done', markedAt: 13 });
    const mine = await store.listDueMarks(userId);
    expect(mine.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
      { key: 'cm:5001', state: 'not_mine', markedAt: 12 },
      { key: 'tx:1k2j3h', state: 'not_mine', markedAt: 11 },
    ]);
    expect(await store.deleteDueMark(userId, 'cm:5001')).toBe(true);
    expect(await store.deleteDueMark(userId, 'cm:5001')).toBe(false);
    expect((await store.listDueMarks(userId)).map((m) => m.key)).toEqual(['tx:1k2j3h']);
    expect(await store.listDueMarks(otherId)).toEqual([{ key: 'cm:5001', state: 'done', markedAt: 13 }]);
  });

  it('rejects an unknown state and an unknown user', () => {
    const insert = t.sqlite.prepare('INSERT INTO due_marks (user_id, item_key, state, marked_at) VALUES (?, ?, ?, ?)');
    expect(() => insert.run(userId, 'cm:1', 'maybe', 1)).toThrow();
    expect(() => insert.run(9999, 'cm:1', 'done', 1)).toThrow();
  });

  it('drops the console copies of that user on every change', async () => {
    await store.putConsoleCache(userId, '/api/due?', COPY);
    await store.putConsoleCache(otherId, '/api/due?', COPY);
    await store.putDueMark(userId, { key: 'cm:5001', state: 'done', markedAt: 10 });
    expect(copies(t, userId)).toBe(0);
    expect(copies(t, otherId)).toBe(1);
    await store.putConsoleCache(userId, '/api/due?', COPY);
    await store.deleteDueMark(userId, 'cm:5001');
    expect(copies(t, userId)).toBe(0);
  });

  it(`keeps the newest ${MAX_DUE_MARKS} marks of a user`, async () => {
    for (let i = 1; i <= MAX_DUE_MARKS; i++) {
      await store.putDueMark(userId, { key: `cm:${i}`, state: 'done', markedAt: i });
    }
    await store.putDueMark(otherId, { key: 'cm:1', state: 'done', markedAt: 0 });
    await store.putDueMark(userId, { key: 'cm:9999', state: 'not_mine', markedAt: MAX_DUE_MARKS + 1 });
    const keys = (await store.listDueMarks(userId)).map((m) => m.key);
    expect(keys).toHaveLength(MAX_DUE_MARKS);
    expect(keys).toContain('cm:9999');
    expect(keys).not.toContain('cm:1'); // the oldest
    expect(await store.listDueMarks(otherId)).toHaveLength(1);
  });

  it('are deleted with the account', async () => {
    await store.putDueMark(userId, { key: 'cm:5001', state: 'done', markedAt: 10 });
    await store.putDueMark(otherId, { key: 'cm:5001', state: 'done', markedAt: 10 });
    await store.deleteUser(userId);
    expect(rows(t)).toBe(1);
  });
});
