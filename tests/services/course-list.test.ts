/** The stored course list (services/course-list.ts): freshness, miss paths, invalidation, cron age. Invented data. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvocationBudget } from '../../src/core/budget';
import type { MoodleApi, ServiceContext } from '../../src/core/context';
import { BudgetExceeded, MoodleError } from '../../src/core/errors';
import { CRON_LIST_MAX_AGE_MS, LIST_MAX_AGE_MS } from '../../src/core/services/course-list';
import { getCourseOutline, listAllCourses } from '../../src/core/services/courses';
import { resolveScope, setMyCourses } from '../../src/core/services/scope';
import { scopeIncluding } from '../../src/core/services/scope-refresh';
import { courseNameIn, courseNameMap } from '../../src/core/services/shared';
import { MemoryStore } from '../../src/node/store-memory';
import { makeFakeContext } from '../helpers/fake-context';
import { makeWebApi } from './web-channel';

vi.mock('../../src/core/services/syllabus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/services/syllabus')>()),
  lookupTerms: vi.fn(async () => new Map()),
}));

const TIMELINE = 'core_course_get_enrolled_courses_by_timeline_classification';
const ENROL = 'core_enrol_get_users_courses';
const EVENTS = 'core_calendar_get_action_events_by_timesort';
const CONTENTS = 'core_course_get_contents';
const NOW = new Date('2026-10-14T03:00:00Z'); // 2026-10-14 12:00 JST
const NOW_MS = NOW.getTime();
const NOW_SEC = NOW_MS / 1000;
const DAY = 86_400;
const MIN = 60_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const raw = (id: number, idnumber: string) => ({
  id,
  fullname: `Course ${id}`,
  shortname: `C${id}`,
  idnumber,
  courseimage: 'data:image/svg+xml;base64,AAAA', // not stored
});
const LIVE = { courses: [raw(301, '2026570010006202'), raw(302, '2020ZZT900001408')] };
const ACCESS = [
  { id: 301, lastaccess: NOW_SEC - DAY },
  { id: 302, lastaccess: NOW_SEC - 2 * DAY },
];
const responses = { [TIMELINE]: LIVE, [ENROL]: ACCESS, [EVENTS]: { events: [] }, [CONTENTS]: [] };

/** A stored copy of `ids` taken `ageMs` ago (both parts). */
function storedCopy(ids: number[], ageMs: number) {
  const at = NOW_MS - ageMs;
  return {
    courses: JSON.stringify(ids.map((id) => ({ id, fullname: `Stored ${id}`, shortname: `S${id}`, idnumber: '' }))),
    coursesAt: at,
    access: JSON.stringify(ids.map((id) => [id, NOW_SEC - DAY])),
    accessAt: at,
  };
}

function setup(copy?: ReturnType<typeof storedCopy>) {
  const t = makeFakeContext({ responses, courseLists: true });
  if (copy) t.state.courseLists.set(t.ctx.user.id, copy);
  /** Moodle requests for the course list (timeline + lastaccess). */
  const listCalls = () => t.api.count(TIMELINE) + t.api.count(ENROL);
  return { ...t, listCalls };
}

/** Another request of the same user: a new context and a new client (no memo) over the same store. */
function nextRequest(ctx: ServiceContext) {
  const { api } = makeFakeContext({ responses });
  return { ctx: { ...ctx, moodle: async () => api }, api };
}

describe('fresh stored copy', () => {
  it('serves the scope, the full list and course names without any Moodle request', async () => {
    const t = setup(storedCopy([301, 302], 59 * MIN));
    const scope = await resolveScope(t.ctx);
    expect(scope.courses.map((c) => [c.id, c.name, c.lastAccess])).toEqual([
      [301, 'Stored 301', '2026-10-13T12:00:00+09:00'],
      [302, 'Stored 302', '2026-10-13T12:00:00+09:00'],
    ]);
    expect((await listAllCourses(t.ctx)).map((c) => c.id)).toEqual([301, 302]);
    expect((await courseNameMap(t.ctx, [302])).get(302)).toBe('Stored 302');
    expect(t.listCalls()).toBe(0);
    expect(t.state.courseListWrites).toEqual([]);
  });

  it('on the web channel: no timeline or recent-courses request', async () => {
    const t = setup(storedCopy([301], 10 * MIN));
    const api = makeWebApi({ ajax: { [TIMELINE]: LIVE }, handlers: { [ENROL]: ACCESS, [EVENTS]: { events: [] } } });
    const ctx: ServiceContext = { ...t.ctx, moodle: async () => api };
    await resolveScope(ctx);
    expect((await courseNameMap(ctx)).get(301)).toBe('Stored 301');
    expect(api.pageCalls).toEqual([]);
    expect(api.calls.filter((c) => c.fn === TIMELINE || c.fn === ENROL)).toEqual([]);
  });

  it('get_course looks the course up in the copy: only the contents call', async () => {
    const t = setup(storedCopy([301], 10 * MIN));
    const outline = await getCourseOutline(t.ctx, 301);
    expect(outline.course.name).toBe('Stored 301');
    expect(t.api.calls.map((c) => c.fn)).toEqual([CONTENTS]);
  });
});

describe('stale or missing copy', () => {
  it('missing: reads Moodle as before and stores both parts in ONE write, trimmed', async () => {
    const t = setup();
    const scope = await resolveScope(t.ctx);
    expect(scope.courses.map((c) => c.name)).toEqual(['Course 301', 'Course 302']);
    expect(t.listCalls()).toBe(2);
    expect(t.state.courseListWrites).toEqual([{ userId: 1, parts: ['courses', 'access'] }]);
    const row = t.state.courseLists.get(1);
    expect(row).toMatchObject({ coursesAt: NOW_MS, accessAt: NOW_MS });
    expect(row?.courses).not.toContain('courseimage');
    expect(JSON.parse(row?.access ?? '')).toEqual([
      [301, NOW_SEC - DAY],
      [302, NOW_SEC - 2 * DAY],
    ]);

    // the next request uses it
    const next = nextRequest(t.ctx);
    expect((await resolveScope(next.ctx)).courses.map((c) => c.id)).toEqual([301, 302]);
    expect(next.api.calls).toEqual([]);
  });

  it('older than 60 min: live read, stored', async () => {
    const t = setup(storedCopy([301], LIST_MAX_AGE_MS + 1));
    expect((await listAllCourses(t.ctx)).map((c) => c.name)).toEqual(['Course 301', 'Course 302']);
    expect(t.api.count(TIMELINE)).toBe(1);
    expect(t.state.courseListWrites).toEqual([{ userId: 1, parts: ['courses'] }]);
    expect(t.state.courseLists.get(1)?.coursesAt).toBe(NOW_MS);
  });

  it('a malformed copy counts as missing', async () => {
    const t = setup({ ...storedCopy([301], MIN), courses: '{oops' });
    expect((await listAllCourses(t.ctx)).map((c) => c.id)).toEqual([301, 302]);
    expect(t.api.count(TIMELINE)).toBe(1);
  });

  it('a refused lastaccess call is not stored; the courses are', async () => {
    const t = setup();
    t.api.set(ENROL, new MoodleError('denied', 'accessexception'));
    const scope = await resolveScope(t.ctx);
    expect(scope.courses.map((c) => c.lastAccess)).toEqual([null, null]);
    expect(t.state.courseListWrites).toEqual([{ userId: 1, parts: ['courses'] }]);
    expect(t.state.courseLists.get(1)?.access).toBeNull();
  });

  it('a store without the table (or failing) answers live, like before', async () => {
    const t = makeFakeContext({ responses }); // course list methods throw
    expect((await resolveScope(t.ctx)).courses).toHaveLength(2);
    expect(t.api.count(TIMELINE)).toBe(1);
    expect(t.api.count(ENROL)).toBe(1);
  });
});

describe('miss path: a course the copy does not list', () => {
  it('get_course on a new enrolment reads the list live once', async () => {
    const t = setup(storedCopy([301], 10 * MIN));
    const outline = await getCourseOutline(t.ctx, 302);
    expect(outline.course.name).toBe('Course 302');
    expect(t.api.count(TIMELINE)).toBe(1);
    expect(JSON.parse(t.state.courseLists.get(1)?.courses ?? '[]')).toHaveLength(2);
  });

  it('course names: one refresh per request, also for ids Moodle does not list either', async () => {
    const t = setup(storedCopy([301], 10 * MIN));
    const names = await courseNameMap(t.ctx);
    expect(await courseNameIn(t.ctx, names, 302)).toBe('Course 302');
    expect(await courseNameIn(t.ctx, names, 999)).toBe('Course 999');
    expect(t.api.count(TIMELINE)).toBe(1);
  });

  it('scope look-ups by id refresh once and recompute the scope', async () => {
    const t = setup(storedCopy([301], 10 * MIN));
    expect((await scopeIncluding(t.ctx, [301])).courses.map((c) => c.id)).toEqual([301]);
    expect(t.listCalls()).toBe(0);
    expect((await scopeIncluding(t.ctx, [302])).courses.map((c) => c.id)).toEqual([301, 302]);
    expect(t.listCalls()).toBe(2);
    await scopeIncluding(t.ctx, [999]); // not listed live either: no second refresh
    expect(t.listCalls()).toBe(2);
  });
});

describe('set_my_courses', () => {
  it('reads the list live (a fresh copy notwithstanding), validates against it and stores it', async () => {
    const t = setup(storedCopy([301], 5 * MIN));
    expect((await setMyCourses(t.ctx, [302])).myCourseIds).toEqual([302]);
    expect(t.api.count(TIMELINE)).toBe(1);
    expect(t.state.courseLists.get(1)?.coursesAt).toBe(NOW_MS);
    expect([...(await resolveScope(t.ctx)).mine]).toEqual([302]);
  });

  it('a reset to the suggestion drops the copy', async () => {
    const t = setup(storedCopy([301], 5 * MIN));
    await setMyCourses(t.ctx, null);
    expect(t.state.courseLists.has(1)).toBe(false);
    expect(t.listCalls()).toBe(0);
  });
});

describe('scheduled sweep age', () => {
  it('re-reads a copy older than 30 min and keeps a younger one', async () => {
    const young = setup(storedCopy([301], CRON_LIST_MAX_AGE_MS - MIN));
    await resolveScope(young.ctx, { syllabusLookup: false, calendarSignal: false, listMaxAgeMs: CRON_LIST_MAX_AGE_MS });
    expect(young.listCalls()).toBe(0);

    const old = setup(storedCopy([301], CRON_LIST_MAX_AGE_MS + MIN));
    await resolveScope(old.ctx, { syllabusLookup: false, calendarSignal: false, listMaxAgeMs: CRON_LIST_MAX_AGE_MS });
    expect(old.listCalls()).toBe(2); // the same two calls the cron's scope always made
    expect(old.api.count(EVENTS)).toBe(0);
    expect(old.state.courseListWrites).toEqual([{ userId: 1, parts: ['courses', 'access'] }]);
  });
});

describe('scheduled run budget', () => {
  /** The context with a client that charges `budget` for every request, like the cron's budgeted client. */
  function charged(t: ReturnType<typeof setup>, budget: InvocationBudget): ServiceContext {
    const api: MoodleApi = Object.create(t.api);
    api.call = <T>(fn: string, params?: Record<string, unknown>) => {
      budget.spendMoodle();
      return t.api.call<T>(fn, params);
    };
    return { ...t.ctx, moodle: async () => api };
  }
  const cronOpts = { syllabusLookup: false, calendarSignal: false, listMaxAgeMs: CRON_LIST_MAX_AGE_MS };

  it('a stale copy is re-read with requests charged to the invocation budget; a young one charges nothing', async () => {
    const budget = new InvocationBudget(10, 10);
    await resolveScope(charged(setup(storedCopy([301], CRON_LIST_MAX_AGE_MS - MIN)), budget), cronOpts);
    expect(budget.moodle).toBe(10);
    await resolveScope(charged(setup(storedCopy([301], CRON_LIST_MAX_AGE_MS + MIN)), budget), cronOpts);
    expect(budget.moodle).toBe(8);
  });

  it('BudgetExceeded from the store read or write propagates (other store errors count as no copy)', async () => {
    const read = setup();
    read.store.getCourseList = async () => {
      throw new BudgetExceeded();
    };
    await expect(resolveScope(read.ctx, cronOpts)).rejects.toBeInstanceOf(BudgetExceeded);

    const write = setup();
    write.store.putCourseList = async () => {
      throw new BudgetExceeded();
    };
    await expect(resolveScope(write.ctx, cronOpts)).rejects.toBeInstanceOf(BudgetExceeded);

    const broken = setup();
    broken.store.putCourseList = async () => {
      throw new Error('d1 down');
    };
    expect((await resolveScope(broken.ctx, cronOpts)).courses).toHaveLength(2);
  });
});

describe('local (stdio) memory store', () => {
  it('stores, merges parts, serves the next request and forgets on delete / account deletion', async () => {
    const store = new MemoryStore();
    const user = await store.upsertUser({ moodleUserId: 1001, fullname: 'Taro Yamada', lang: 'en' });
    const t = makeFakeContext({ responses, user: { id: user.id } });
    const ctx: ServiceContext = { ...t.ctx, store };
    await resolveScope(ctx);
    expect(t.api.count(TIMELINE)).toBe(1);
    expect((await store.getCourseList(user.id))?.coursesAt).toBe(NOW_MS);

    await store.putCourseList(user.id, { access: { json: '[]', at: 5 } });
    expect(await store.getCourseList(user.id)).toMatchObject({ coursesAt: NOW_MS, access: '[]', accessAt: 5 });

    const next = nextRequest(ctx);
    expect((await listAllCourses(next.ctx)).map((c) => c.id)).toEqual([301, 302]);
    expect(next.api.calls).toEqual([]);

    await store.deleteCourseList(user.id);
    expect(await store.getCourseList(user.id)).toBeNull();
    await store.putCourseList(user.id, { courses: { json: '[]', at: 1 } });
    await store.deleteUser(user.id);
    expect(await store.getCourseList(user.id)).toBeNull();
  });
});
