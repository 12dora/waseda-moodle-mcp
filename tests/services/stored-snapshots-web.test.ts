/**
 * get_activity / get_course served from the stored course snapshots (services/sweep/stored.ts): the Moodle requests
 * they save, their freshness rules and miss paths, hidden modules, and the outline rendered the same as the live read.
 * Also: get_discussion / list_discussions name a course the stored course list does not hold yet. Invented data only.
 *
 * On the real web channel core_course_get_course_module costs the cm snippet ajax AND the activity's view page; here
 * it is one handler call.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CourseSnapshotRow, ServiceContext } from '../../src/core/context';
import { MoodleError, MoodleUnavailable } from '../../src/core/errors';
import { renderOutline } from '../../src/core/mcp/render/courses';
import { getActivity } from '../../src/core/services/activity';
import { getCourseOutline } from '../../src/core/services/courses';
import { getDiscussion } from '../../src/core/services/forums';
import { listDiscussions } from '../../src/core/services/forums-list';
import { type CourseSnapshot, parseSnapshot } from '../../src/core/services/sweep/snapshot';
import { isoJst } from '../../src/core/time';
import type { ContentDetail, ForumDetail } from '../../src/core/types';
import { forumPosts } from '../fixtures/be3/forums';
import { makeFakeContext } from '../helpers/fake-context';
import { makeWebApi, type WebApi } from './web-channel';

const NOW = new Date('2026-10-14T03:00:00Z'); // 2026-10-14 12:00 JST
const NOW_MS = NOW.getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const BASE = 'https://wsdmoodle.waseda.jp';

const TIMELINE = 'core_course_get_enrolled_courses_by_timeline_classification';
const MODULE = 'core_course_get_course_module';
const CONTENTS = 'core_course_get_contents';
const UPDATES = 'core_course_get_updates_since';
const FORUMS = 'mod_forum_get_forums_by_courses';
const POSTS = 'mod_forum_get_discussion_posts';
const COMPLETION = 'core_completion_get_activities_completion_status';
const STATE = 'core_courseformat_get_state';
const STATE_READ = `ajax ${STATE}`;

const DUE_SEC = Date.parse('2026-10-20T14:59:00Z') / 1000; // 2026-10-20 23:59 JST
const FILE_SEC = Date.parse('2026-10-01T01:00:00Z') / 1000; // 2026-10-01 10:00 JST

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

function snapshot(patch: { hideLabel?: boolean; outline?: boolean } = {}): CourseSnapshot {
  const snap: CourseSnapshot = {
    v: 1,
    s: [
      {
        i: 501,
        k: 0,
        n: 'General',
        m: [{ c: 7001, t: 'forum', n: 'Questions', u: `${BASE}/mod/forum/view.php?id=7001`, d: { due: DUE_SEC } }],
      },
      {
        i: 502,
        k: 1,
        n: 'Week 1',
        y: 'Read chapter 1.',
        m: [
          { c: 7501, t: 'label', n: 'Note', u: null, ...(patch.hideLabel ? { v: 0 as const } : {}) },
          {
            c: 7502,
            t: 'resource',
            n: 'Slides',
            u: `${BASE}/mod/resource/view.php?id=7502`,
            k: 1,
            f: [['slides.pdf', `${BASE}/webservice/pluginfile.php/1/slides.pdf`, 2048, 'application/pdf', FILE_SEC]],
          },
          { c: 7503, t: 'quiz', n: 'Draft quiz', u: `${BASE}/mod/quiz/view.php?id=7503`, v: 0 },
        ],
      },
    ],
    x: [],
  };
  if (patch.outline !== false) snap.o = 1;
  return snap;
}

const row = (snap: CourseSnapshot, ages: { checked: number; fetched?: number }): CourseSnapshotRow => ({
  userId: 1,
  courseId: 99101,
  json: JSON.stringify(snap),
  checkedAt: NOW_MS - ages.checked,
  fetchedAt: NOW_MS - (ages.fetched ?? ages.checked),
});

const LIVE_CONTENTS = [
  {
    id: 502,
    section: 1,
    name: 'Week 1',
    summary: '<p>Read chapter 2.</p>',
    modules: [{ id: 7501, name: 'Note', modname: 'label', description: '<p>Hello</p>' }],
  },
];

const handlers = () => ({
  [TIMELINE]: { courses: [{ id: 99101, fullname: 'Example Course', shortname: 'EX', idnumber: '' }] },
  [MODULE]: { cm: { id: 7501, course: 99101, modname: 'label', instance: 7501, name: 'Note' } },
  [CONTENTS]: LIVE_CONTENTS,
  [UPDATES]: { instances: [] },
  [FORUMS]: [
    { id: 8001, course: 99101, cmid: 7001, name: 'Questions', type: 'qanda', intro: 'Ask', numdiscussions: 0 },
  ],
  [POSTS]: { ...forumPosts, forumid: 8001, courseid: 99101 },
});

/** The course-format state as Moodle answers it now (a JSON string); `cms` = [cmid, module, uservisible]. */
const stateOf = (cms: Array<[number, string, boolean]>) =>
  JSON.stringify({
    course: { id: '99101' },
    section: [{ id: '502', section: 1, cmlist: cms.map(([id]) => String(id)) }],
    cm: cms.map(([id, module, uservisible]) => ({ id: String(id), module, uservisible })),
  });
const VISIBLE_STATE = stateOf([
  [7001, 'forum', true],
  [7501, 'label', true],
]);

function setup(stored?: CourseSnapshotRow, opts: { courseLists?: boolean; state?: string | null } = {}) {
  const t = makeFakeContext({ courseLists: opts.courseLists });
  if (stored) t.state.courseSnapshots.set(`1:${stored.courseId}`, stored);
  const state = opts.state === undefined ? VISIBLE_STATE : opts.state;
  const api = makeWebApi({ handlers: handlers(), ajax: state === null ? {} : { [STATE]: state } });
  const ctx: ServiceContext = { ...t.ctx, moodle: async () => api };
  return { ...t, ctx, web: api };
}

/** Moodle requests apart from the course-list read (services/course-list.ts handles that one). */
const requests = (api: WebApi) => [...api.calls.map((c) => c.fn).filter((fn) => fn !== TIMELINE), ...api.pageCalls];

describe('get_activity: the module located from the snapshots', () => {
  it('fresh snapshot: no module lookup; the read-only course state proves visibility', async () => {
    const before = setup();
    await getActivity(before.ctx, 7501);
    expect(requests(before.web)).toEqual([MODULE, CONTENTS]);

    const after = setup(row(snapshot(), { checked: 10 * MIN }));
    const a = (await getActivity(after.ctx, 7501)) as ContentDetail;
    // on the web the contents row reads this same state (memoised), so the state is the only new request
    expect(requests(after.web)).toEqual([CONTENTS, STATE_READ]);
    expect(a).toMatchObject({ type: 'content', cmid: 7501, courseId: 99101, courseName: 'Example Course' });
    expect(a.body).toBe('Hello');
    expect(after.web.calls.find((c) => c.fn === CONTENTS)?.params).toMatchObject({ courseid: 99101 });
  });

  it('a forum: its page through the cmid hint, no lookup before it', async () => {
    const t = setup(row(snapshot(), { checked: 5 * MIN }));
    const f = (await getActivity(t.ctx, 7001)) as ForumDetail;
    expect(requests(t.web)).toEqual([FORUMS, STATE_READ]);
    expect(t.web.calls.find((c) => c.fn === FORUMS)?.hint).toEqual({ cmid: 7001 });
    expect(f).toMatchObject({ type: 'forum', cmid: 7001, forumId: 8001, courseId: 99101, name: 'Questions' });
  });

  it.each([
    ['checked more than 30 min ago', row(snapshot(), { checked: 31 * MIN })],
    ['fully fetched more than 36 h ago', row(snapshot(), { checked: 5 * MIN, fetched: 37 * HOUR })],
    ['the module is hidden', row(snapshot({ hideLabel: true }), { checked: 5 * MIN })],
  ])('miss (%s): the live lookup as before', async (_why, stored) => {
    const t = setup(stored);
    await getActivity(t.ctx, 7501);
    expect(requests(t.web)).toEqual([MODULE, CONTENTS]);
  });

  it.each([
    ['restricted now (uservisible false)', stateOf([[7501, 'label', false]])],
    ['no longer listed', stateOf([[7001, 'forum', true]])],
    ['another kind', stateOf([[7501, 'page', true]])],
    ['unreadable', 'not json'],
    ['refused by Moodle', null],
  ])('fresh snapshot but the course state does not show the module (%s): the live lookup', async (_why, state) => {
    const t = setup(row(snapshot(), { checked: 5 * MIN }), { state });
    await getActivity(t.ctx, 7501);
    expect(requests(t.web)).toEqual([MODULE, CONTENTS, STATE_READ]);
  });

  it('names a course the stored course list does not hold yet (one live course-list read)', async () => {
    const t = setup(row(snapshot(), { checked: 5 * MIN }), { courseLists: true });
    t.state.courseLists.set(1, {
      courses: JSON.stringify([{ id: 99102, fullname: 'Older Course', shortname: 'OC', idnumber: '' }]),
      coursesAt: NOW_MS - 5 * MIN,
      access: '[]',
      accessAt: NOW_MS - 5 * MIN,
    });
    const a = await getActivity(t.ctx, 7501);
    expect(a.courseName).toBe('Example Course');
    expect(t.web.calls.filter((c) => c.fn === TIMELINE)).toHaveLength(1);
  });

  it('miss: a cmid no snapshot holds, a failing store, the web-service channel', async () => {
    const unknown = setup(row(snapshot(), { checked: 5 * MIN }));
    await getActivity(unknown.ctx, 7599).catch(() => undefined);
    expect(requests(unknown.web)[0]).toBe(MODULE);

    const failing = setup(row(snapshot(), { checked: 5 * MIN }));
    failing.store.getCourseSnapshots = () => Promise.reject(new Error('D1 down'));
    await getActivity(failing.ctx, 7501);
    expect(requests(failing.web)).toEqual([MODULE, CONTENTS]);

    const ws = makeFakeContext({ responses: handlers() });
    ws.state.courseSnapshots.set('1:99101', row(snapshot(), { checked: 5 * MIN }));
    await getActivity(ws.ctx, 7501);
    expect(ws.api.count(MODULE)).toBe(1);
  });
});

describe('get_course: the outline from the snapshot, kept by the refresh rule', () => {
  it('fresh: no request; summaries, hidden modules, dates, completion, files and the snapshot time', async () => {
    const missing = setup();
    await getCourseOutline(missing.ctx, 99101);
    expect(requests(missing.web)).toEqual([CONTENTS]); // as the live outline: course state + course page on the web

    const t = setup(row(snapshot(), { checked: 20 * MIN }));
    const o = await getCourseOutline(t.ctx, 99101);
    expect(requests(t.web)).toEqual([]);
    expect(o.course.name).toBe('Example Course');
    expect(o.asOf).toBe(isoJst(NOW_MS - 20 * MIN));
    expect(o.sections.map((s) => [s.number, s.name, s.summary])).toEqual([
      [0, 'General', ''],
      [1, 'Week 1', 'Read chapter 1.'],
    ]);
    expect(o.sections[0]?.modules[0]).toMatchObject({ cmid: 7001, dates: { due: '2026-10-20T23:59:00+09:00' } });
    const [label, slides, quiz] = o.sections[1]?.modules ?? [];
    expect(label).toMatchObject({ cmid: 7501, modname: 'label', visible: true, completed: null, files: [] });
    expect(slides?.completed).toBe(true);
    expect(slides?.files).toEqual([
      {
        name: 'slides.pdf',
        size: 2048,
        mime: 'application/pdf',
        url: `${BASE}/webservice/pluginfile.php/1/slides.pdf`,
        modified: '2026-10-01T10:00:00+09:00',
      },
    ]);
    expect(quiz?.visible).toBe(false);
    expect(renderOutline(o)).toContain('Contents as of 2026-10-14 Wed 11:40 JST');
    expect((await getCourseOutline(t.ctx, 99101, { sectionNumber: 1 })).sections.map((s) => s.number)).toEqual([1]);
  });

  it('checked > 30 min ago: one change check; unchanged → served and touched', async () => {
    const t = setup(row(snapshot(), { checked: 40 * MIN }));
    const o = await getCourseOutline(t.ctx, 99101);
    expect(requests(t.web)).toEqual([UPDATES]);
    expect(o.asOf).toBe(isoJst(NOW_MS));
    expect(t.state.courseSnapshots.get('1:99101')?.checkedAt).toBe(NOW_MS);
    expect(t.state.snapshotWrites).toEqual([]);
  });

  it('a completion-only change on the web: the check, then the completion sync (course page); served', async () => {
    const t = setup(row(snapshot(), { checked: 40 * MIN }));
    const api = makeWebApi({
      handlers: {
        ...handlers(),
        [UPDATES]: { instances: [{ id: 7502, updates: [{ name: 'completion' }] }] },
        [COMPLETION]: { statuses: [{ cmid: 7502, state: 0, tracking: 1 }] },
      },
    });
    const o = await getCourseOutline({ ...t.ctx, moodle: async () => api }, 99101);
    expect(requests(api)).toEqual([UPDATES, COMPLETION]);
    expect(o.asOf).toBe(isoJst(NOW_MS));
    expect(o.sections[1]?.modules[1]).toMatchObject({ cmid: 7502, completed: false });
    expect(t.state.snapshotWrites).toHaveLength(1);
  });

  it('changed content: the check, then one full fetch; the outline shows the new contents', async () => {
    const t = setup(row(snapshot(), { checked: 40 * MIN }));
    const api = makeWebApi({
      handlers: { ...handlers(), [UPDATES]: { instances: [{ id: 7501, updates: [{ name: 'configuration' }] }] } },
    });
    const o = await getCourseOutline({ ...t.ctx, moodle: async () => api }, 99101);
    expect(requests(api)).toEqual([UPDATES, CONTENTS]);
    expect(o.sections.map((s) => s.summary)).toEqual(['Read chapter 2.']);
  });

  it('missing snapshot: one full fetch (what the live outline costs), stored for the next call', async () => {
    const t = setup();
    const first = await getCourseOutline(t.ctx, 99101);
    expect(requests(t.web)).toEqual([CONTENTS]);
    expect(first.sections[0]?.summary).toBe('Read chapter 2.');
    const stored = parseSnapshot(t.state.courseSnapshots.get('1:99101')?.json ?? '');
    expect(stored).toMatchObject({ o: 1, s: [{ k: 1, y: 'Read chapter 2.' }] });

    const api = makeWebApi({ handlers: handlers() });
    const next = await getCourseOutline({ ...t.ctx, moodle: async () => api }, 99101);
    expect(requests(api)).toEqual([]);
    expect(next.sections).toEqual(first.sections);
  });

  it('a snapshot stored before outlines were kept, fetched this very ms, is still refetched', async () => {
    const t = setup(row(snapshot({ outline: false }), { checked: 0 }));
    await getCourseOutline(t.ctx, 99101);
    expect(requests(t.web)).toEqual([CONTENTS]);
    expect(parseSnapshot(t.state.courseSnapshots.get('1:99101')?.json ?? '')?.o).toBe(1);
  });

  it('a fresh snapshot stored before outlines were kept is refetched once', async () => {
    const t = setup(row(snapshot({ outline: false }), { checked: 5 * MIN }));
    const o = await getCourseOutline(t.ctx, 99101);
    expect(requests(t.web)).toEqual([CONTENTS]);
    expect(o.sections[0]?.summary).toBe('Read chapter 2.');
    expect(parseSnapshot(t.state.courseSnapshots.get('1:99101')?.json ?? '')?.o).toBe(1);
  });

  it('a course Moodle refuses: the live read reports it', async () => {
    const t = makeFakeContext();
    const refuse = () => {
      throw new MoodleError('No access.', 'nopermissions');
    };
    const api = makeWebApi({ handlers: { ...handlers(), [CONTENTS]: refuse } });
    const ctx: ServiceContext = { ...t.ctx, moodle: async () => api };
    await expect(getCourseOutline(ctx, 99101)).rejects.toBeInstanceOf(MoodleError);
    expect(requests(api)).toEqual([CONTENTS]); // reported as the live read would, not asked twice
    expect(t.state.snapshotWrites).toEqual([]);
  });

  it('Moodle unreachable: reported once, not retried through the live read', async () => {
    const t = setup(row(snapshot(), { checked: 40 * MIN }));
    const down = () => {
      throw new MoodleUnavailable();
    };
    const api = makeWebApi({ handlers: { ...handlers(), [UPDATES]: down, [CONTENTS]: down } });
    await expect(getCourseOutline({ ...t.ctx, moodle: async () => api }, 99101)).rejects.toBeInstanceOf(
      MoodleUnavailable,
    );
    expect(requests(api)).toEqual([UPDATES]);
  });
});

/** A course with what the compact snapshot fields alone would show differently from the live outline. */
const OPENS = Date.parse('2026-10-15T00:00:00Z') / 1000;
const RICH = [
  {
    id: 600,
    section: 0,
    name: '',
    summary: '<p>Welcome &amp; <b>rules</b></p>',
    modules: [{ id: 7601, name: 'Course news', modname: 'forum', url: `${BASE}/mod/forum/view.php?id=7601` }],
  },
  {
    id: 601,
    section: 1,
    name: 'Week 1 &amp; intro',
    summary: `<p>${'long text '.repeat(200)}</p>`,
    modules: [
      {
        id: 7611,
        name: `${'Q'.repeat(200)} &amp; more`, // longer than the compact name
        modname: 'quiz',
        dates: [
          { label: 'Opens:', timestamp: OPENS, dataid: 'timeopen' },
          { label: 'Closes:', timestamp: DUE_SEC, dataid: 'timeclose' },
        ],
        completion: 2,
        completiondata: { state: 3, hascompletion: true }, // failed
      },
      {
        id: 7612,
        name: 'Survey',
        modname: 'questionnaire', // the outline keeps Moodle's own date ids
        dates: [
          { label: 'Opened:', timestamp: OPENS, dataid: 'opendate' },
          { label: 'Closes:', timestamp: DUE_SEC, dataid: 'closedate' },
        ],
      },
      { id: 7613, name: 'Lesson', modname: 'lesson', dates: [{ label: '期限:', timestamp: DUE_SEC }] }, // no dataid
      {
        id: 7614,
        name: 'Slides',
        modname: 'resource',
        completion: 1,
        completiondata: { state: 1 },
        contents: [
          {
            type: 'file',
            filename: 's.pdf',
            fileurl: `${BASE}/webservice/pluginfile.php/9/s.pdf`,
            filesize: 10,
            mimetype: 'application/pdf',
            timemodified: FILE_SEC,
          },
        ],
      },
      { id: 7615, name: 'Hidden', modname: 'assign', visible: 0 },
      { id: 7616, name: 'Not for you', modname: 'assign', uservisible: false },
    ],
  },
  { id: 602, section: 2, name: 'Closed', uservisible: false, modules: [] },
];

describe('get_course: the stored outline renders the same as the live one', () => {
  it('names, date keys, a failed completion, summaries, files, hidden modules and sections', async () => {
    const liveCtx = setup();
    const liveApi = makeWebApi({ handlers: { ...handlers(), [CONTENTS]: RICH } });
    liveCtx.store.getCourseSnapshots = () => Promise.reject(new Error('D1 down')); // forces the live read
    const live = await getCourseOutline({ ...liveCtx.ctx, moodle: async () => liveApi }, 99101);
    expect(live.asOf).toBeUndefined();

    const t = setup();
    const fetchApi = makeWebApi({ handlers: { ...handlers(), [CONTENTS]: RICH } });
    await getCourseOutline({ ...t.ctx, moodle: async () => fetchApi }, 99101); // fetches and stores
    const storedApi = makeWebApi({ handlers: { ...handlers(), [CONTENTS]: RICH } });
    const stored = await getCourseOutline({ ...t.ctx, moodle: async () => storedApi }, 99101);
    expect(requests(storedApi)).toEqual([]);

    const snap = parseSnapshot(t.state.courseSnapshots.get('1:99101')?.json ?? '');
    const mods = snap?.s[1]?.m ?? [];
    expect(mods.map((m) => [m.c, m.N !== undefined, m.l !== undefined, m.e])).toEqual([
      [7611, true, false, 1],
      [7612, false, true, undefined],
      [7613, false, true, undefined],
      [7614, false, false, undefined],
      [7615, false, false, undefined],
    ]);

    expect(stored.sections).toEqual(live.sections);
    expect(renderOutline({ ...stored, asOf: undefined })).toBe(renderOutline(live));
    expect(renderOutline(stored)).toContain('Contents as of');
    const quiz = stored.sections[1]?.modules[0];
    expect(quiz?.completed).toBe(false);
    expect(stored.sections[1]?.modules[2]?.dates).toEqual({ due: '2026-10-20T23:59:00+09:00' });
  });

  it('a course the snapshot cannot hold (a module without id) is read live, without refetching', async () => {
    const odd = [{ ...RICH[1], modules: [...(RICH[1]?.modules ?? []), { name: 'No id', modname: 'label' }] }];
    const t = setup();
    const first = makeWebApi({ handlers: { ...handlers(), [CONTENTS]: odd } });
    const a = await getCourseOutline({ ...t.ctx, moodle: async () => first }, 99101);
    expect(requests(first)).toEqual([CONTENTS, CONTENTS]); // the fetch that found out, then the live read (web: memo)
    expect(parseSnapshot(t.state.courseSnapshots.get('1:99101')?.json ?? '')?.o).toBe(0);
    expect(a.asOf).toBeUndefined();
    expect(a.sections[0]?.modules.map((m) => m.cmid)).toContain(0);

    const next = makeWebApi({ handlers: { ...handlers(), [CONTENTS]: odd } });
    const b = await getCourseOutline({ ...t.ctx, moodle: async () => next }, 99101);
    expect(requests(next)).toEqual([CONTENTS]); // the live read only; the fresh snapshot is not refetched
    expect(b.asOf).toBeUndefined();
    expect(t.state.snapshotWrites).toHaveLength(1);

    // stale: no change check is spent on it either
    const stale = t.state.courseSnapshots.get('1:99101');
    if (stale) t.state.courseSnapshots.set('1:99101', { ...stale, checkedAt: NOW_MS - 40 * MIN });
    const later = makeWebApi({ handlers: { ...handlers(), [CONTENTS]: odd } });
    await getCourseOutline({ ...t.ctx, moodle: async () => later }, 99101);
    expect(requests(later)).toEqual([CONTENTS]);
  });
});

describe('a course enrolled after the stored course list was taken', () => {
  /** A fresh stored list that does not hold course 99101 yet. */
  const oldList = () => ({
    courses: JSON.stringify([{ id: 99102, fullname: 'Older Course', shortname: 'OC', idnumber: '' }]),
    coursesAt: NOW_MS - 5 * MIN,
    access: '[]',
    accessAt: NOW_MS - 5 * MIN,
  });

  it('get_discussion names it (one live course-list read)', async () => {
    const t = setup(row(snapshot(), { checked: 5 * MIN }), { courseLists: true });
    t.state.courseLists.set(1, oldList());
    const d = await getDiscussion(t.ctx, { forumType: 'forum', discussionId: 701, forumCmid: 7001 });
    expect(d.summary).toMatchObject({ courseName: 'Example Course', forumName: 'Questions', forumKind: 'qanda' });
    expect(requests(t.web)).toEqual([POSTS, FORUMS]); // the forum's page as before (no snapshot shortcut)
    expect(t.web.calls.filter((c) => c.fn === TIMELINE)).toHaveLength(1);
  });

  it('list_discussions with forum_cmid and course_id names it', async () => {
    const ws = makeFakeContext({
      responses: {
        ...handlers(),
        [FORUMS]: [{ id: 8001, course: 99101, cmid: 7001, name: 'Questions', type: 'qanda', numdiscussions: 0 }],
        mod_hsuforum_get_forums_by_courses: [],
      },
      courseLists: true,
    });
    ws.state.courseLists.set(1, oldList());
    const r = await listDiscussions(ws.ctx, { forumCmid: 7001, courseId: 99101 });
    expect(r.forums[0]).toMatchObject({ forumCmid: 7001, courseName: 'Example Course' });
    expect(ws.api.count(TIMELINE)).toBe(1);
  });
});
