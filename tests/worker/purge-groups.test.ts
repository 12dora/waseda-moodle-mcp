import { beforeEach, describe, expect, it } from 'vitest';
import { InvocationBudget } from '../../src/core/budget';
import { meterD1 } from '../../src/worker/metered-d1';
import { AUDIT_RETENTION_MS, PURGE_GROUP_COUNT } from '../../src/worker/store/logs';
import { createD1Store, type D1Store } from '../../src/worker/store-d1';
import { createTestD1, type TestD1 } from '../helpers/d1-sqlite';

/** The retention purge is split into groups; one hourly cron run purges one of them (index.ts). */
const NOW = 10 * AUDIT_RETENTION_MS;
const MAX_GROUP_QUERIES = 3;

let t: TestD1;
let store: D1Store;
let userId: number;

const rows = (table: string): number =>
  (t.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

beforeEach(async () => {
  t = createTestD1();
  store = createD1Store(t.db);
  userId = (await store.upsertUser({ moodleUserId: 1001, fullname: 'Taro Yamada', lang: 'ja' })).id;
});

describe('purge groups', () => {
  it('fit into the 24 hourly runs of a day', () => {
    expect(PURGE_GROUP_COUNT).toBeGreaterThan(1);
    expect(PURGE_GROUP_COUNT).toBeLessThanOrEqual(24);
  });

  it('cover every table exactly once: the groups together equal the full sweep', async () => {
    const all = Object.keys(await store.purgeExpired(NOW)).sort();
    const perGroup: string[] = [];
    for (let g = 0; g < PURGE_GROUP_COUNT; g++) perGroup.push(...Object.keys(await store.purgeExpired(NOW, g)));
    expect(perGroup.sort()).toEqual(all);
    expect(new Set(perGroup).size).toBe(perGroup.length);
  });

  it('send at most 3 D1 queries each (a batch counts one per statement)', async () => {
    for (let g = 0; g < PURGE_GROUP_COUNT; g++) {
      const counter = new InvocationBudget(1000, 1000);
      await createD1Store(meterD1(t.db, counter)).purgeExpired(NOW, g);
      const spent = 1000 - counter.queries;
      expect(spent, `group ${g}`).toBeGreaterThan(0);
      expect(spent, `group ${g}`).toBeLessThanOrEqual(MAX_GROUP_QUERIES);
    }
  });

  it('purge only their own tables, and the group index wraps around', async () => {
    const groupOf = new Map<string, number>();
    for (let g = 0; g < PURGE_GROUP_COUNT; g++) {
      for (const key of Object.keys(await store.purgeExpired(NOW, g))) groupOf.set(key, g);
    }
    const auditGroup = groupOf.get('audit') as number;
    const handoffGroup = groupOf.get('handoffs') as number;
    expect(auditGroup).not.toBe(handoffGroup);

    await store.audit({ userId, at: NOW - AUDIT_RETENTION_MS - 1, actor: 'x', action: 'old', detail: null });
    await store.putHandoff({ codeHash: 'old', payloadEnc: 'x', createdAt: 1, expiresAt: NOW - 1 });
    await store.purgeExpired(NOW, auditGroup);
    expect(rows('audit')).toBe(0);
    expect(rows('handoffs')).toBe(1); // another group's table is left alone
    await store.purgeExpired(NOW, handoffGroup + 5 * PURGE_GROUP_COUNT);
    expect(rows('handoffs')).toBe(0);
    await store.putHandoff({ codeHash: 'old2', payloadEnc: 'x', createdAt: 1, expiresAt: NOW - 1 });
    await store.purgeExpired(NOW, handoffGroup - PURGE_GROUP_COUNT); // a negative index wraps too
    expect(rows('handoffs')).toBe(0);
  });
});
