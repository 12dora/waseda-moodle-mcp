import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvocationBudget } from '../../src/core/budget';
import type { CredentialPatch, ServiceContext } from '../../src/core/context';
import { NeedsReconnect } from '../../src/core/errors';
import { CRON_LIST_MAX_AGE_MS } from '../../src/core/services/course-list';
import { resolveScope } from '../../src/core/services/scope';
import { CRON_ANNOUNCE_CALLS, sweepAnnouncements } from '../../src/core/services/sweep/announce-store';
import { CRON_MAX_AGE_MS, refreshSnapshots } from '../../src/core/services/sweep/refresh';
import { getRuntime } from '../../src/worker/context';
import type { Env } from '../../src/worker/env';
import { meterD1 } from '../../src/worker/metered-d1';
import { resetSiteFlagMemory } from '../../src/worker/site-flag';
import { createD1Store, type D1Store } from '../../src/worker/store-d1';
import { runCourseSweep, SWEEP_CALL_BUDGET, SWEEP_MAX_USERS, SWEEP_START_QUERIES } from '../../src/worker/sweep-cron';
import { createTestD1 } from '../helpers/d1-sqlite';
import { MemoryKV } from '../helpers/memory-kv';
import { course } from '../services/sweep/helpers';

vi.mock('../../src/core/services/sweep/refresh', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/services/sweep/refresh')>()),
  refreshSnapshots: vi.fn(),
}));
vi.mock('../../src/core/services/scope', () => ({ resolveScope: vi.fn() }));
// the announcement part has its own tests (services/sweep/announce-store.test.ts); here only its place in the run
vi.mock('../../src/core/services/sweep/announce-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/services/sweep/announce-store')>()),
  sweepAnnouncements: vi.fn(),
}));

const MASTER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 3)));
const STATS = { checked: 0, stale: 0, checkedAt: null };
const COURSE = course(1);
const autoScope = (...courses: Array<ReturnType<typeof course>>) => ({
  mode: 'auto' as const,
  mine: new Set([COURSE.id]),
  courses,
});

let env: Env;
let store: D1Store;
let moodleCalls: number;
const seen: ServiceContext[] = [];
/** moodleUserId -> how many Moodle calls the fake sweep makes (or an error to throw instead). */
let plan: Map<number, number | Error>;
/** moodleUserId -> how many large courses the fake sweep reports as refetched. */
let largePlan: Map<number, number>;
/** What the queue stamp of each user was while its refresh ran. */
let stampDuringRun: Array<number | null>;

async function addUser(moodleUserId: number, status: 'active' | 'invalid' = 'active', lastSeenAt?: number) {
  const user = await store.upsertUser({ moodleUserId, fullname: `User ${moodleUserId}`, lang: 'en' });
  if (lastSeenAt !== undefined) await store.touchUser(user.id, lastSeenAt);
  const rt = await getRuntime(env);
  await store.putCredential({
    userId: user.id,
    tokenEnc: await rt.key.encrypt('t'.repeat(32)),
    privateTokenEnc: null,
    tokenHash: `h${moodleUserId}`,
    tokenHint: 'tttt',
    status,
    connectedVia: 'paste',
    connectedAt: 1,
    lastOkAt: Date.now(), // fresh: no lastOkAt write races the assertions
    lastError: null,
  });
  return user;
}

beforeEach(async () => {
  const { db } = createTestD1();
  env = {
    DB: db,
    OAUTH_KV: new MemoryKV().asKV(),
    ASSETS: {} as Fetcher,
    MASTER_KEY,
    PUBLIC_URL: 'https://wasemoodle.example.com',
  } as Env;
  store = createD1Store(db);
  // the users below connect with an app token, which works while the mobile web service is on
  resetSiteFlagMemory();
  await store.putSiteState('mobile_service', '1', Date.now());
  moodleCalls = 0;
  seen.length = 0;
  plan = new Map();
  largePlan = new Map();
  stampDuringRun = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      moodleCalls++;
      return Response.json({});
    }),
  );
  vi.mocked(resolveScope).mockReset().mockResolvedValue(autoScope(COURSE));
  vi.mocked(sweepAnnouncements).mockReset().mockResolvedValue(undefined);
  vi.mocked(refreshSnapshots)
    .mockReset()
    .mockImplementation(async (ctx, _courses, opts) => {
      seen.push(ctx);
      const stamp = await env.DB.prepare('SELECT last_swept_at AS t FROM users WHERE id = ?')
        .bind(ctx.user.id)
        .first<{ t: number | null }>();
      stampDuringRun.push(stamp?.t ?? null);
      const step = plan.get(ctx.user.moodleUserId) ?? 0;
      const api = await ctx.moodle();
      if (step instanceof Error) {
        // large parses done before the throw
        if (opts.tally) opts.tally.large = largePlan.get(ctx.user.moodleUserId) ?? 0;
        throw step;
      }
      // distinct params: the client memoises identical reads
      for (let i = 0; i < step; i++) await api.call('core_webservice_get_site_info', { i });
      return { snapshots: new Map(), stats: STATS, refreshed: 0, large: largePlan.get(ctx.user.moodleUserId) ?? 0 };
    });
});

afterEach(() => vi.unstubAllGlobals());

describe('runCourseSweep', () => {
  it('sweeps users with an active credential as a read-only system caller, least recently swept first', async () => {
    const stale = await addUser(1001);
    const fresh = await addUser(1002);
    await addUser(1003, 'invalid');
    await store.markSwept(fresh.id, 5);
    await store.markSwept(stale.id, 1);

    const summary = await runCourseSweep(env);

    expect(summary).toEqual({ swept: 2, skipped: 0, failed: 0, calls: 0 });
    expect(seen.map((c) => c.user.moodleUserId)).toEqual([1001, 1002]);
    expect(seen[0]).toMatchObject({ mode: 'worker', source: 'Scheduled sweep', scopes: ['moodle:read'] });
    expect(refreshSnapshots).toHaveBeenCalledWith(expect.anything(), [COURSE], {
      maxCalls: 12,
      maxFull: 2,
      maxLarge: 1,
      maxAgeMs: CRON_MAX_AGE_MS,
      rememberScope: false,
      unknownIsLarge: true,
      tally: { large: 0 },
    });
  });

  it('resolves the scope without syllabus fetches or the calendar call, before the sweep uses it', async () => {
    await addUser(1001);
    await runCourseSweep(env);
    // the cron re-reads (and stores) a course list copy older than 30 min: the next hour's tools find it fresh
    expect(resolveScope).toHaveBeenCalledWith(seen[0], {
      syllabusLookup: false,
      calendarSignal: false,
      listMaxAgeMs: CRON_LIST_MAX_AGE_MS,
    });
    expect(vi.mocked(resolveScope).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(refreshSnapshots).mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('stamps last_swept_at for every attempted user, failures included, and rotates the queue', async () => {
    const a = await addUser(1001);
    const b = await addUser(1002);
    plan.set(1001, new Error('boom'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runCourseSweep(env);
    err.mockRestore();
    expect(seen.map((c) => c.user.id)).toEqual([a.id, b.id]);
    const row = (id: number) =>
      env.DB.prepare('SELECT last_swept_at AS t FROM users WHERE id = ?').bind(id).first<{ t: number }>();
    expect((await row(a.id))?.t).toBeGreaterThan(0);
    expect((await row(b.id))?.t).toBeGreaterThan(0);
    seen.length = 0;
    await store.markSwept(a.id, 1); // a is now the least recently swept
    await runCourseSweep(env);
    expect(seen.map((c) => c.user.id)).toEqual([a.id, b.id]);
  });

  it('visits at most 20 users per run', async () => {
    for (let i = 0; i < 23; i++) await addUser(2000 + i);
    const summary = await runCourseSweep(env);
    expect(summary.swept).toBe(SWEEP_MAX_USERS);
    expect(refreshSnapshots).toHaveBeenCalledTimes(20);
  });

  it('does not count the sweep as the user being active, nor in the usage statistics', async () => {
    const u = await addUser(1001, 'active', 1);
    await runCourseSweep(env);
    expect((await store.getUser(u.id))?.lastSeenAt).toBe(1);
    expect(seen.every((ctx) => ctx.usage === undefined)).toBe(true);
    const counted = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM usage_counts WHERE metric != 'signups'", // signups: the test's account setup
    ).first<{ n: number }>();
    expect(counted?.n).toBe(0);
  });

  it('skips users who need to reconnect and survives other failures', async () => {
    await addUser(1001);
    await addUser(1002);
    await addUser(1003);
    plan.set(1001, new NeedsReconnect());
    plan.set(1002, new Error('boom'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const summary = await runCourseSweep(env);

    expect(summary).toMatchObject({ swept: 1, skipped: 1, failed: 1 });
    expect(seen.map((c) => c.user.moodleUserId)).toEqual([1001, 1002, 1003]);
    expect(err).toHaveBeenCalledWith('sweep failed:', 'Error'); // name only, never the message
    err.mockRestore();
  });

  it('spends at most 44 Moodle calls in total and stops once the budget is gone', async () => {
    for (const id of [1001, 1002, 1003, 1004]) {
      await addUser(id);
      plan.set(id, 20);
    }
    const summary = await runCourseSweep(env);
    // user 1: 20, user 2: 20, user 3 gets the remaining 4 -> below the per-user minimum, so it never starts
    expect(summary).toEqual({ swept: 2, skipped: 0, failed: 0, calls: 40 });
    expect(moodleCalls).toBe(40);
    expect(seen).toHaveLength(2);
    expect(SWEEP_CALL_BUDGET).toBeLessThan(45);
  });

  it('hands each user only the calls that are left and aborts when a client runs dry', async () => {
    for (const id of [1001, 1002, 1003]) {
      await addUser(id);
      plan.set(id, 30);
    }
    const summary = await runCourseSweep(env);
    // user 1 spends 30; user 2 has 14 left and hits BudgetExceeded on its 15th call -> run ends, user 3 untouched
    expect(moodleCalls).toBe(SWEEP_CALL_BUDGET);
    expect(summary.calls).toBe(SWEEP_CALL_BUDGET);
    expect(summary.swept).toBe(1);
    expect(seen).toHaveLength(2);
  });

  it('spends only what the credential keepalive left of the invocation budget', async () => {
    for (const id of [1001, 1002]) {
      await addUser(id);
      plan.set(id, 20);
    }
    const budget = new InvocationBudget(25, 45);
    const summary = await runCourseSweep(env, undefined, budget);
    // user 1: 20; user 2 would start with 5 left -> below the per-user minimum
    expect(summary).toEqual({ swept: 1, skipped: 0, failed: 0, calls: 20 });
    expect(budget.moodle).toBe(5); // the clients charged the shared budget
    // too few D1 queries left for a user: the listing plus MIN_QUERIES_PER_USER (16 since PA + PD) is one more
    const dry = new InvocationBudget(44, SWEEP_START_QUERIES - 1);
    expect(SWEEP_START_QUERIES).toBe(17);
    const metered = { ...env, DB: meterD1(env.DB, dry) }; // as in runScheduled: the listing is charged too
    expect(await runCourseSweep(metered, undefined, dry)).toEqual({ swept: 0, skipped: 0, failed: 0, calls: 0 });
    expect(dry.queries).toBe(SWEEP_START_QUERIES - 1); // not even the user listing ran
  });

  it('does nothing when no user has a usable credential', async () => {
    await addUser(1001, 'invalid');
    expect(await runCourseSweep(env)).toEqual({ swept: 0, skipped: 0, failed: 0, calls: 0 });
    expect(refreshSnapshots).not.toHaveBeenCalled();
  });

  it('stamps the user before its refresh runs', async () => {
    await addUser(1001);
    await runCourseSweep(env);
    expect(stampDuringRun).toHaveLength(1);
    expect(stampDuringRun[0]).toBeGreaterThan(0);
  });

  it('puts a user whose run was killed mid-sweep at the back of the queue for the next run', async () => {
    const heavy = await addUser(1001);
    const other = await addUser(1002);
    vi.mocked(refreshSnapshots).mockImplementationOnce(() => new Promise(() => undefined)); // the isolate dies here
    void runCourseSweep(env);
    await vi.waitFor(() => expect(refreshSnapshots).toHaveBeenCalledTimes(1));
    seen.length = 0;
    await runCourseSweep(env);
    expect(seen.map((c) => c.user.id)).toEqual([other.id, heavy.id]);
  });

  it('shares ONE large-fetch budget across the whole invocation', async () => {
    for (const id of [1001, 1002, 1003]) await addUser(id);
    largePlan.set(1001, 1);
    await runCourseSweep(env);
    const limits = vi.mocked(refreshSnapshots).mock.calls.map((c) => c[2].maxLarge);
    expect(limits).toEqual([1, 0, 0]);
  });

  it('charges the large budget even when the refresh throws after a large parse', async () => {
    for (const id of [1001, 1002]) await addUser(id);
    plan.set(1001, new Error('boom'));
    largePlan.set(1001, 1);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runCourseSweep(env);
    err.mockRestore();
    expect(vi.mocked(refreshSnapshots).mock.calls.map((c) => c[2].maxLarge)).toEqual([1, 0]);
  });

  it('keeps the large budget when a user refetched nothing large', async () => {
    for (const id of [1001, 1002]) await addUser(id);
    await runCourseSweep(env);
    expect(vi.mocked(refreshSnapshots).mock.calls.map((c) => c[2].maxLarge)).toEqual([1, 1]);
  });

  it('sweeps the cheap scope plus the courses of the last interactive call, in auto mode', async () => {
    const u = await addUser(1001);
    await store.setScopeCourseIds(u.id, [3, 2]);
    vi.mocked(resolveScope).mockResolvedValue(autoScope(COURSE, course(2), course(3), course(4)));
    await runCourseSweep(env);
    expect(vi.mocked(refreshSnapshots).mock.calls[0]?.[1].map((c) => c.id)).toEqual([1, 2, 3]);
  });

  it('ignores the remembered courses once the user confirmed a selection', async () => {
    const u = await addUser(1001);
    await store.setScopeCourseIds(u.id, [2]);
    vi.mocked(resolveScope).mockResolvedValue({ ...autoScope(COURSE, course(2)), mode: 'mine' });
    await runCourseSweep(env);
    expect(vi.mocked(refreshSnapshots).mock.calls[0]?.[1].map((c) => c.id)).toEqual([1]);
  });

  it('ignores remembered courses the user is no longer enrolled in', async () => {
    const u = await addUser(1001);
    await store.setScopeCourseIds(u.id, [99]);
    await runCourseSweep(env);
    expect(vi.mocked(refreshSnapshots).mock.calls[0]?.[1].map((c) => c.id)).toEqual([1]);
  });

  it('reads announcements after the refresh, with its snapshots and what the budget still allows', async () => {
    await addUser(1001);
    const snaps = new Map([[1, { v: 1 as const, s: [], x: [] }]]);
    vi.mocked(refreshSnapshots).mockImplementationOnce(async (ctx) => {
      const api = await ctx.moodle();
      for (let i = 0; i < 40; i++) await api.call('core_webservice_get_site_info', { i });
      return { snapshots: snaps, stats: STATS, refreshed: 0, large: 0 };
    });
    await runCourseSweep(env);
    // 44 - 40 spent: fewer calls than a full announcement read
    expect(sweepAnnouncements).toHaveBeenCalledWith(expect.anything(), [COURSE], {
      snapshots: snaps,
      maxCalls: 4,
    });
    expect(CRON_ANNOUNCE_CALLS).toBe(8);
  });

  it('gives the announcements at most CRON_ANNOUNCE_CALLS and none for an empty scope', async () => {
    await addUser(1001);
    await runCourseSweep(env);
    expect(vi.mocked(sweepAnnouncements).mock.calls[0]?.[2]).toMatchObject({ maxCalls: CRON_ANNOUNCE_CALLS });
    vi.mocked(sweepAnnouncements).mockClear();
    vi.mocked(resolveScope).mockResolvedValue({ mode: 'auto', mine: new Set(), courses: [] });
    await runCourseSweep(env);
    expect(sweepAnnouncements).not.toHaveBeenCalled();
  });

  it('refreshes nothing for an empty scope but still counts the user as swept', async () => {
    await addUser(1001);
    vi.mocked(resolveScope).mockResolvedValue({ mode: 'auto', mine: new Set(), courses: [] });
    expect(await runCourseSweep(env)).toMatchObject({ swept: 1 });
    expect(refreshSnapshots).not.toHaveBeenCalled();
  });

  describe('web-session users the user is busy with', () => {
    /** A session-only user (requests take the web session) with the given session stamps. */
    async function sessionUser(moodleUserId: number, stamps: CredentialPatch = {}) {
      const user = await addUser(moodleUserId);
      const rt = await getRuntime(env);
      await store.updateCredentialStatus(user.id, {
        tokenEnc: null,
        tokenHash: null,
        tokenHint: null,
        sessionEnc: await rt.key.encrypt(`MoodleSession=u${moodleUserId}`),
        sesskeyEnc: await rt.key.encrypt('Sk00000001'),
        sessionOkAt: Date.now(),
        ...stamps,
      });
      return user;
    }
    const sweptAt = async (userId: number) =>
      (
        await env.DB.prepare('SELECT last_swept_at AS t FROM users WHERE id = ?')
          .bind(userId)
          .first<{ t: number | null }>()
      )?.t ?? null;

    it('leaves out sessions marked busy or used by a request in the last minutes, unstamped; tokens never wait', async () => {
      const now = Date.now();
      await sessionUser(1001);
      const busy = await sessionUser(1002, { busyUntil: now + 60_000 });
      const inUse = await sessionUser(1003, { sessionUsedAt: now - 60_000 });
      await sessionUser(1004, { sessionUsedAt: now - 10 * 60_000, busyUntil: now - 1 });
      const token = await addUser(1005); // the token channel: a session stamp does not hold it back
      await store.updateCredentialStatus(token.id, { sessionUsedAt: now, busyUntil: now + 60_000 });

      expect(await runCourseSweep(env)).toMatchObject({ swept: 3, skipped: 0 });
      expect(seen.map((c) => c.user.moodleUserId).sort()).toEqual([1001, 1004, 1005]);
      expect(await sweptAt(busy.id)).toBeNull(); // first in line next run
      expect(await sweptAt(inUse.id)).toBeNull();
    });

    it('skips a session that turned busy after the listing, and never stamps its use', async () => {
      const busy = await sessionUser(1001);
      const quiet = await sessionUser(1002);
      const { store: runtimeStore } = await getRuntime(env);
      const list = runtimeStore.listSweepUsers.bind(runtimeStore);
      vi.spyOn(runtimeStore, 'listSweepUsers').mockImplementation(async (limit, quietOpts) => {
        const users = await list(limit, quietOpts);
        await store.updateCredentialStatus(busy.id, { busyUntil: Date.now() + 60_000 });
        return users;
      });

      expect(await runCourseSweep(env)).toMatchObject({ swept: 1, skipped: 1, failed: 0 });
      expect((await store.getCredential(quiet.id))?.sessionUsedAt).toBeNull();
      expect((await store.getCredential(busy.id))?.sessionUsedAt).toBeNull();
    });
  });
});
