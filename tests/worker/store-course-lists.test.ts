/** Migration 0020 and the course list copies (store/course-lists.ts) on real SQLite. Invented data. */

import { beforeEach, describe, expect, it } from 'vitest';
import { createD1Store, type D1Store } from '../../src/worker/store-d1';
import { createTestD1, type TestD1 } from '../helpers/d1-sqlite';

const rows = (t: TestD1) => (t.sqlite.prepare('SELECT COUNT(*) AS n FROM course_lists').get() as { n: number }).n;

describe('course list store', () => {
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

  it('stores parts separately: a part left out keeps its stored value', async () => {
    expect(await store.getCourseList(userId)).toBeNull();
    await store.putCourseList(userId, { access: { json: '[[301,5]]', at: 10 } });
    expect(await store.getCourseList(userId)).toEqual({
      courses: null,
      coursesAt: null,
      access: '[[301,5]]',
      accessAt: 10,
    });
    await store.putCourseList(userId, { courses: { json: '[{"id":301}]', at: 11 } });
    await store.putCourseList(userId, { courses: { json: '[{"id":302}]', at: 12 }, access: { json: '[]', at: 12 } });
    await store.putCourseList(otherId, { courses: { json: '[]', at: 13 } });
    expect(await store.getCourseList(userId)).toEqual({
      courses: '[{"id":302}]',
      coursesAt: 12,
      access: '[]',
      accessAt: 12,
    });
    expect(rows(t)).toBe(2);
  });

  it("deletes one user's copy, and every copy of a deleted account", async () => {
    await store.putCourseList(userId, { courses: { json: '[]', at: 1 } });
    await store.putCourseList(otherId, { courses: { json: '[]', at: 1 } });
    await store.deleteCourseList(otherId);
    await store.deleteCourseList(otherId); // nothing left: no error
    expect(await store.getCourseList(otherId)).toBeNull();
    await store.deleteUser(userId);
    expect(rows(t)).toBe(0);
  });
});
