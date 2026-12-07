import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallHint, MoodleApi, ServiceContext } from '../../../src/core/context';
import type { DueCacheMethods, StoredAnnouncements } from '../../../src/core/due-cache-store';
import {
  ANNOUNCE_MAX_AGE_MS,
  CRON_ANNOUNCE_CALLS,
  dueAnnouncements,
  sweepAnnouncements,
} from '../../../src/core/services/sweep/announce-store';
import { readAnnouncements } from '../../../src/core/services/sweep/announcements';
import type { CourseSnapshot } from '../../../src/core/services/sweep/snapshot';
import { createTestContext } from '../../helpers/fake-context-be4';
import { makeWebApi, type WebApi } from '../web-channel';
import { BASE, course, DAY, MIN, makeFake, NOW, NOW_MS, NOW_SEC } from './helpers';

/**
 * Stored announcement mentions: get_due_items reads no news forum while a course's copy is at most 2 h old; older
 * copies are read live (and stored); the cron re-reads the oldest copies with forums located from the snapshots.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const HOUR = 60 * MIN;
const C = [course(101), course(102), course(103), course(104)];
const newsCmid = (courseId: number) => 5000 + courseId;
const stateOf = (courseId: number) =>
  JSON.stringify({ cm: [{ id: String(newsCmid(courseId)), module: 'forum', sectionnumber: 0 }] });

/** Every course has an announcement forum (id = course id × 10) with one recent post naming 10/20. */
function siteApi(): WebApi {
  return makeWebApi({
    handlers: {
      core_courseformat_get_state: (p: Record<string, unknown>) => stateOf(p.courseid as number),
      mod_forum_get_forums_by_courses: (p: Record<string, unknown>) => {
        const id = (p.courseids as number[])[0] as number;
        return [{ id: id * 10, course: id, type: 'news' }];
      },
      mod_forum_get_forum_discussions: (p: Record<string, unknown>) => ({
        discussions: [
          {
            discussion: (p.forumid as number) + 1,
            subject: `Report ${p.forumid}`,
            message: '<p>Due 10/20</p>',
            created: NOW_SEC - 3600,
          },
        ],
      }),
    },
  });
}

const copy = (courseId: number, readAt: number, subject = `Stored ${courseId}`): StoredAnnouncements => ({
  courseId,
  mentions: [
    {
      url: `https://moodle.example.com/mod/forum/discuss.php?d=${courseId}`,
      subject,
      dueMs: NOW_MS + 6 * DAY,
      evidence: 'Due 10/20',
      postedMs: NOW_MS - DAY,
    },
  ],
  readAt,
});

function memoryCopies(initial: StoredAnnouncements[] = []) {
  const rows = new Map(initial.map((r) => [r.courseId, r]));
  const methods: Required<Pick<DueCacheMethods, 'getAnnouncements' | 'putAnnouncements'>> = {
    getAnnouncements: vi.fn(async (_u: number, since: number) => [...rows.values()].filter((r) => r.readAt >= since)),
    putAnnouncements: vi.fn(async (_u: number, list: readonly StoredAnnouncements[]) => {
      for (const r of list) rows.set(r.courseId, r);
    }),
  };
  return { rows, methods };
}

function setup(copies = memoryCopies(), api: WebApi = siteApi(), withStore = true) {
  const t = createTestContext();
  if (withStore) Object.assign(t.store, copies.methods);
  const ctx: ServiceContext = { ...t.ctx, moodle: async () => api };
  const run = async (courses = C.slice(0, 2), live = true) => {
    const items = await dueAnnouncements(ctx, courses, { now: NOW_MS, live });
    await Promise.all(t.deferred.splice(0));
    return items;
  };
  return { api, ctx, copies, run };
}

const forumsRead = (api: WebApi) =>
  api.calls.filter((c) => c.fn === 'mod_forum_get_forums_by_courses').map((c) => (c.params.courseids as number[])[0]);
const fns = (api: WebApi) => api.calls.map((c) => c.fn);
/** The channel of a WebApi a test turned into a client still predicting the web service. */
const channelOf = (api: WebApi) => (api as unknown as { channel: string }).channel;

describe('dueAnnouncements (get_due_items)', () => {
  it('uses fresh copies without any Moodle request (before: states + 2 forum pages + 2 post batches)', async () => {
    const { api, copies, run } = setup(memoryCopies([copy(101, NOW_MS - HOUR), copy(102, NOW_MS - 2 * HOUR)]));
    const items = await run();
    expect(fns(api)).toEqual([]);
    expect(api.pageCalls).toEqual([]);
    expect(items.map((i) => [i.courseId, i.name, i.source, i.cmid])).toEqual([
      [101, 'Stored 101', 'text', null],
      [102, 'Stored 102', 'text', null],
    ]);
    expect(items[0]?.isNew).toBe(true); // rebuilt with the current time
    expect(copies.methods.getAnnouncements).toHaveBeenCalledTimes(1);
    expect(copies.methods.putAnnouncements).not.toHaveBeenCalled();
  });

  it('reads a course live once its copy is older than 2 h, and stores what it read', async () => {
    const old = NOW_MS - ANNOUNCE_MAX_AGE_MS - 1;
    const { api, copies, run } = setup(memoryCopies([copy(101, NOW_MS - HOUR), copy(102, old)]));
    const items = await run();
    expect(forumsRead(api)).toEqual([102]);
    expect(api.calls.filter((c) => c.fn === 'core_courseformat_get_state').map((c) => c.params.courseid)).toEqual([
      102,
    ]);
    expect(items.map((i) => i.name)).toEqual(['Stored 101', 'Report 1020']);
    expect(copies.methods.putAnnouncements).toHaveBeenCalledTimes(1);
    expect(copies.rows.get(102)).toMatchObject({ readAt: NOW_MS, mentions: [{ subject: 'Report 1020' }] });
  });

  it('a stale course the live read does not reach keeps its older copy (oldest copies are read first)', async () => {
    const { api, run } = setup(
      memoryCopies([copy(101, NOW_MS - 5 * HOUR), copy(102, NOW_MS - 9 * HOUR), copy(103, NOW_MS - 7 * HOUR)]),
    );
    const items = await run(C.slice(0, 3));
    // web budget: two forums per live read, the two oldest copies
    expect(forumsRead(api).sort()).toEqual([102, 103]);
    expect(items.map((i) => i.name).sort()).toEqual(['Report 1020', 'Report 1030', 'Stored 101']);
  });

  it('without store support every course is read live as before', async () => {
    const { api, run } = setup(memoryCopies(), siteApi(), false);
    const items = await run();
    expect(forumsRead(api).sort()).toEqual([101, 102]);
    expect(items).toHaveLength(2);
  });

  it('cached-only listings (console, feed) read nothing and use copies up to 24 h old', async () => {
    const { api, run } = setup(memoryCopies([copy(101, NOW_MS - 20 * HOUR), copy(102, NOW_MS - 25 * HOUR)]));
    const items = await run(C.slice(0, 2), false);
    expect(fns(api)).toEqual([]);
    expect(items.map((i) => i.name)).toEqual(['Stored 101']);
  });

  it("the live read keeps reading first posts (today's behaviour)", async () => {
    const { api, run } = setup();
    await run();
    const lists = api.calls.filter((c) => c.fn === 'mod_forum_get_forum_discussions');
    expect(lists).toHaveLength(2);
    expect(lists.every((c) => c.hint?.messages === true)).toBe(true);
  });

  it('a failing D1 read is a miss: the courses are read live', async () => {
    const copies = memoryCopies();
    copies.methods.getAnnouncements = vi.fn(async () => {
      throw new Error('D1 down');
    });
    const { api, run } = setup(copies);
    expect(await run()).toHaveLength(2);
    expect(forumsRead(api)).toHaveLength(2);
  });
});

/**
 * Section 0 of a snapshot: the announcement forum (or a page when `forum` is false); `changedAt` = when the sweep
 * noticed an update of the module (snapshot `a`).
 */
const snap = (courseId: number, forum = true, changedAt?: number, firstSeen?: number): CourseSnapshot => ({
  v: 1,
  s: [
    {
      i: 1,
      k: 0,
      n: 'General',
      m: [
        {
          c: newsCmid(courseId),
          t: forum ? 'forum' : 'page',
          n: 'Announcements',
          u: null,
          ...(changedAt === undefined ? {} : { a: changedAt, w: ['configuration'] }),
          ...(firstSeen === undefined ? {} : { s: firstSeen }),
        },
      ],
    },
  ],
  x: [],
});

describe('sweepAnnouncements (cron)', () => {
  it('locates the forums from the snapshots (no structure read), skips fresh copies, stores the rest', async () => {
    const snapshots = new Map([
      [101, snap(101)],
      [102, snap(102)],
      [103, snap(103, false)],
    ]);
    const { api, ctx, copies } = setup(memoryCopies([copy(101, NOW_MS - 30 * MIN)]));
    await sweepAnnouncements(ctx, C, { snapshots, maxCalls: CRON_ANNOUNCE_CALLS });
    expect(fns(api)).not.toContain('core_courseformat_get_state');
    expect(forumsRead(api)).toEqual([102]); // 101 fresh, 103 has no forum, 104 has no snapshot yet
    expect(api.calls.every((c) => c.fn !== 'mod_forum_get_forums_by_courses' || c.hint?.cmid === newsCmid(102))).toBe(
      true,
    );
    expect(copies.methods.putAnnouncements).toHaveBeenCalledTimes(1);
    expect([...copies.rows.keys()].sort()).toEqual([101, 102, 103]);
    expect(copies.rows.get(103)?.mentions).toEqual([]);
    expect(copies.rows.get(104)).toBeUndefined();
  });

  it('never changes Moodle state: subjects only, no first-post (read-marking) request', async () => {
    const snapshots = new Map(C.map((c) => [c.id, snap(c.id)]));
    const { api, ctx, copies } = setup();
    await sweepAnnouncements(ctx, C, { snapshots, maxCalls: CRON_ANNOUNCE_CALLS });
    const lists = api.calls.filter((c) => c.fn === 'mod_forum_get_forum_discussions');
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every((c) => c.hint?.messages !== true)).toBe(true);
    expect(fns(api)).not.toContain('mod_forum_get_discussion_posts');
    expect(copies.rows.size).toBeGreaterThan(0);
  });

  it('reads at most what maxCalls allows, oldest copies first', async () => {
    const snapshots = new Map(C.map((c) => [c.id, snap(c.id)]));
    const { api, ctx } = setup(
      memoryCopies([copy(101, NOW_MS - 25 * HOUR), copy(102, NOW_MS - 27 * HOUR), copy(103, NOW_MS - 26 * HOUR)]),
    );
    await sweepAnnouncements(ctx, C, { snapshots, maxCalls: 4 });
    // 104 has no copy (oldest), then 102: two forums of two calls each
    expect(forumsRead(api).sort()).toEqual([102, 104]);
    expect(api.calls.length + api.pageCalls.length).toBeLessThanOrEqual(4);
  });

  it('never reads an unchanged forum (no view page logged); a changed one is read once', async () => {
    const copies = memoryCopies([copy(101, NOW_MS - 3 * HOUR), copy(102, NOW_MS - 3 * HOUR)]);
    const unchanged = new Map([
      [101, snap(101)],
      [102, snap(102, true, NOW_MS - 5 * HOUR)], // changed before the copy was read
    ]);
    const quiet = setup(copies);
    await sweepAnnouncements(quiet.ctx, C.slice(0, 2), { snapshots: unchanged, maxCalls: CRON_ANNOUNCE_CALLS });
    expect(fns(quiet.api)).toEqual([]);
    expect(quiet.api.pageCalls).toEqual([]);
    expect(copies.methods.putAnnouncements).not.toHaveBeenCalled();

    const changed = new Map([
      [101, snap(101)],
      [102, snap(102, true, NOW_MS - HOUR)], // changed after the copy
    ]);
    const busy = setup(copies);
    await sweepAnnouncements(busy.ctx, C.slice(0, 2), { snapshots: changed, maxCalls: CRON_ANNOUNCE_CALLS });
    expect(forumsRead(busy.api)).toEqual([102]); // one view page (the forum call), for the changed forum only
    expect(copies.rows.get(102)?.readAt).toBe(NOW_MS);
    expect(copies.rows.get(101)?.readAt).toBe(NOW_MS - 3 * HOUR);
  });

  it('reads an unchanged forum again once its copy is 24 h old', async () => {
    const copies = memoryCopies([copy(101, NOW_MS - 24 * HOUR)]);
    const { api, ctx } = setup(copies);
    await sweepAnnouncements(ctx, [C[0] ?? course(101)], { snapshots: new Map([[101, snap(101)]]), maxCalls: 8 });
    expect(forumsRead(api)).toEqual([101]);
  });

  it('does nothing with fewer calls than one forum needs, or when every copy is fresh', async () => {
    const snapshots = new Map(C.map((c) => [c.id, snap(c.id)]));
    const { api, ctx, copies } = setup(memoryCopies(C.map((c) => copy(c.id, NOW_MS - 10 * MIN))));
    await sweepAnnouncements(ctx, C, { snapshots, maxCalls: 1 });
    expect(copies.methods.getAnnouncements).not.toHaveBeenCalled();
    await sweepAnnouncements(ctx, C, { snapshots, maxCalls: 8 });
    expect(fns(api)).toEqual([]);
    expect(copies.methods.putAnnouncements).not.toHaveBeenCalled();
  });

  it('web-service channel: one forums call for all courses; courses without a news forum are stored empty', async () => {
    const f = makeFake({
      mod_forum_get_forums_by_courses: () => [{ id: 1010, course: 101, type: 'news' }],
      mod_forum_get_forum_discussions: () => ({ discussions: [] }),
    });
    const copies = memoryCopies();
    Object.assign(f.ctx.store, copies.methods);
    await sweepAnnouncements(f.ctx, C.slice(0, 2), { snapshots: new Map(), maxCalls: 8 });
    expect(f.calls.map((c) => c.fn)).toEqual(['mod_forum_get_forums_by_courses', 'mod_forum_get_forum_discussions']);
    expect([...copies.rows.values()].map((r) => [r.courseId, r.mentions.length])).toEqual([
      [102, 0],
      [101, 0],
    ]);
  });

  it('a forum added since the copy (first seen after it) is read without waiting 24 h', async () => {
    const copies = memoryCopies([copy(101, NOW_MS - 3 * HOUR)]);
    const { api, ctx } = setup(copies);
    const added = new Map([[101, snap(101, true, undefined, NOW_MS - HOUR)]]);
    await sweepAnnouncements(ctx, [C[0] ?? course(101)], { snapshots: added, maxCalls: 8 });
    expect(forumsRead(api)).toEqual([101]);
  });

  it('never drops deadlines a live read found in first posts of discussions the list still shows', async () => {
    const live = (url: string, subject: string, dueMs: number, postedMs = NOW_MS - DAY) => ({
      url,
      subject,
      dueMs,
      evidence: 'in the post',
      postedMs,
    });
    const BASE_URL = siteApi().baseUrl;
    const listed = `${BASE_URL}/mod/forum/discuss.php?d=1021`; // the discussion the cron lists again
    const gone = `${BASE_URL}/mod/forum/discuss.php?d=999`;
    const copies = memoryCopies([
      {
        courseId: 102,
        mentions: [
          live(listed, 'About next week', NOW_MS + 5 * DAY),
          live(gone, 'Old topic', NOW_MS + 4 * DAY),
          live(listed, 'Past deadline', NOW_MS - 2 * DAY), // more than a day past: a fresh read would not find it
          live(listed, 'Old discussion', NOW_MS + 3 * DAY, NOW_MS - 15 * DAY), // listed, but older than 14 days
        ],
        readAt: NOW_MS - 25 * HOUR,
      },
    ]);
    const { ctx } = setup(copies);
    await sweepAnnouncements(ctx, [C[1] ?? course(102)], { snapshots: new Map([[102, snap(102)]]), maxCalls: 8 });
    const row = copies.rows.get(102);
    expect(row?.readAt).toBe(NOW_MS);
    // the subject's own deadline, plus the body deadline of the discussion still listed; the vanished one, the past
    // deadline and the one of a discussion older than 14 days are dropped
    expect(row?.mentions.map((m) => [m.subject, m.url === listed])).toEqual([
      ['Report 1020', true],
      ['About next week', true],
    ]);
  });

  it('web-service channel: the read replaces the copy (bodies are read there, so a removed deadline goes)', async () => {
    const f = makeFake({
      mod_forum_get_forums_by_courses: () => [{ id: 1010, course: 101, type: 'news' }],
      mod_forum_get_forum_discussions: () => ({
        discussions: [
          { discussion: 1011, subject: 'Report', message: '<p>No deadline any more</p>', created: NOW_SEC },
        ],
      }),
    });
    Object.assign(await f.ctx.moodle(), { channel: 'ws', callsMade: 1 }); // settled on the web service
    const copies = memoryCopies([
      {
        courseId: 101,
        mentions: [
          {
            url: `${BASE}/mod/forum/discuss.php?d=1011`,
            subject: 'Report',
            dueMs: NOW_MS + 4 * DAY,
            evidence: 'Due 10/20',
            postedMs: NOW_MS - DAY,
          },
        ],
        readAt: NOW_MS - 25 * HOUR,
      },
    ]);
    Object.assign(f.ctx.store, copies.methods);
    await sweepAnnouncements(f.ctx, [C[0] ?? course(101)], { snapshots: new Map(), maxCalls: 8 });
    expect(f.calls.map((c) => c.fn)).toContain('mod_forum_get_forum_discussions');
    expect(copies.rows.get(101)).toEqual({ courseId: 101, mentions: [], readAt: NOW_MS });
  });

  it('the settle calls come out of maxCalls: a fallback costing 2 leaves one forum of a 4-call budget', async () => {
    const api = siteApi();
    const call = api.call.bind(api);
    const settling = {
      channel: 'ws',
      // the token fails (1 call), then the web session answers the settle read (1 call)
      call: async (fn: string, params?: Record<string, unknown>, hint?: CallHint) => {
        if (channelOf(api) !== 'ws') return call(fn, params, hint);
        api.calls.push({ fn, params: params ?? {} }, { fn, params: params ?? {} });
        Object.assign(api, { channel: 'web' });
        return [];
      },
    };
    Object.assign(api, settling);
    const { ctx, copies } = setup(memoryCopies(), api);
    const snapshots = new Map(C.map((c) => [c.id, snap(c.id)]));
    await sweepAnnouncements(ctx, C, { snapshots, maxCalls: 4 });
    expect(fns(api).slice(0, 2)).toEqual(['core_course_get_recent_courses', 'core_course_get_recent_courses']);
    expect(forumsRead(api)).toHaveLength(1);
    expect(api.callsMade).toBeLessThanOrEqual(4);
    expect(copies.rows.size).toBe(1);

    // a settle that leaves less than one forum reads nothing more
    const tight = siteApi();
    const tightCall = tight.call.bind(tight);
    Object.assign(tight, {
      channel: 'ws',
      call: async (fn: string, params?: Record<string, unknown>, hint?: CallHint) => {
        if (channelOf(tight) !== 'ws') return tightCall(fn, params, hint);
        tight.calls.push({ fn, params: params ?? {} });
        return [];
      },
    });
    const second = setup(memoryCopies(), tight);
    await sweepAnnouncements(second.ctx, C, { snapshots, maxCalls: 2 });
    expect(tight.callsMade).toBe(1);
    expect(second.copies.methods.putAnnouncements).not.toHaveBeenCalled();
  });

  it('a client that falls back to the web session settles first and never stores "no announcement forum"', async () => {
    let channel: 'ws' | 'web' = 'ws';
    const calls: string[] = [];
    const flipping = {
      baseUrl: 'https://moodle.example.com',
      moodleUserId: 1001,
      get channel() {
        return channel;
      },
      get callsMade() {
        return calls.length;
      },
      async call(fn: string) {
        calls.push(fn);
        channel = 'web'; // the token failed: the client settled on the web session
        if (fn === 'mod_forum_get_forums_by_courses') return [{ id: 1010, course: 101 }]; // overview rows: no type
        return [];
      },
    } as unknown as MoodleApi;
    // readAnnouncements: a fallback answer is not "no announcement forum"
    expect((await readAnnouncements(flipping, C.slice(0, 2), { now: NOW_MS, maxCalls: 5 })).size).toBe(0);

    channel = 'ws';
    calls.length = 0;
    const copies = memoryCopies([copy(101, NOW_MS - 25 * HOUR)]);
    const t = createTestContext();
    Object.assign(t.store, copies.methods);
    const ctx: ServiceContext = { ...t.ctx, moodle: async () => flipping };
    await sweepAnnouncements(ctx, C.slice(0, 2), { snapshots: new Map(), maxCalls: 8 });
    // settled with one cheap call, then the web path: no snapshots, so nothing read and nothing overwritten
    expect(calls).toEqual(['core_course_get_recent_courses']);
    expect(copies.methods.putAnnouncements).not.toHaveBeenCalled();
    expect(copies.rows.get(101)?.mentions).toHaveLength(1);
  });
});
