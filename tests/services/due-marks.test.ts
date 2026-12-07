/** Manual due marks (services/due-marks.ts), the item keys (services/due-key.ts) and their use in getDueItems. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '../../src/core/context';
import { InvalidInput } from '../../src/core/errors';
import { hash53 } from '../../src/core/hash';
import { getDueItems } from '../../src/core/services/due';
import { countDue } from '../../src/core/services/due-groups';
import { dueIdentity, withKey } from '../../src/core/services/due-key';
import { applyDueMarks, loadDueMarks, setDueMark } from '../../src/core/services/due-marks';
import { attachSubmissions } from '../../src/core/services/submission';
import { collectSweepItems } from '../../src/core/services/sweep';
import type { DueItem, DueMark } from '../../src/core/types';
import eventsFixture from '../fixtures/be2/action_events.json';
import timeline from '../fixtures/be2/timeline_courses.json';
import { makeFakeContext } from '../helpers/fake-context';

vi.mock('../../src/core/services/sweep', () => ({ collectSweepItems: vi.fn() }));
vi.mock('../../src/core/services/submission', () => ({ attachSubmissions: vi.fn() }));

const NOW = new Date('2026-10-14T03:00:00Z'); // 2026-10-14 12:00 JST
const NOW_SEC = 1791946800;
const MARKED_AT = Date.parse('2026-10-13T20:00:00+09:00');
const GLOBAL = 'core_calendar_get_action_events_by_timesort';
const RESPONSES = {
  [GLOBAL]: eventsFixture,
  core_course_get_enrolled_courses_by_timeline_classification: timeline,
  core_enrol_get_users_courses: timeline.courses.map((c) => ({ id: c.id, lastaccess: NOW_SEC - 86_400 })),
};

/** A sweep that finds nothing and a status look-up that changes nothing: the marks are all that changes items. */
const NO_SWEEP: typeof collectSweepItems = async (_ctx, _scope, calendar) => ({
  items: [],
  calendar: [...calendar],
  stats: { checked: 0, stale: 0, checkedAt: null },
});
const NO_CHECK: typeof attachSubmissions = async (_ctx, items) => items;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.mocked(collectSweepItems).mockReset().mockImplementation(NO_SWEEP);
  vi.mocked(attachSubmissions).mockReset().mockImplementation(NO_CHECK);
});
afterEach(() => {
  vi.useRealTimers();
});

const item = (over: Partial<DueItem> = {}): DueItem =>
  withKey({
    kind: 'assign',
    courseId: 101,
    courseName: 'Strategic Marketing',
    cmid: 5001,
    name: 'Report 3',
    opensAt: null,
    dueAt: '2026-10-12T23:59:00+09:00',
    midnightDue: false,
    overdue: true,
    closed: false,
    notOpenYet: false,
    url: 'https://moodle.example.edu/mod/assign/view.php?id=5001',
    action: null,
    source: 'calendar',
    evidence: null,
    sourceUrl: null,
    isNew: false,
    submission: null,
    mark: null,
    ...over,
  });

const marks = (...list: DueMark[]) => new Map(list.map((m) => [m.key, m]));

describe('due item keys', () => {
  it('use the cmid of activities and a hash of the identifying fields otherwise (the ICS uid inputs)', () => {
    expect(item().key).toBe('cm:5001');
    const text = item({ source: 'text', evidence: 'by 10/12', sourceUrl: 'https://moodle.example.edu/x' });
    expect(text.key).toBe(`tx:${hash53('101|Report 3|2026-10-12T23:59:00+09:00|text|https://moodle.example.edu/x')}`);
    expect(item({ cmid: null }).key).toBe(`tx:${dueIdentity(item({ cmid: null }))}`);
    expect(item({ cmid: null }).key).not.toBe(item({ cmid: null, dueAt: '2026-10-19T23:59:00+09:00' }).key);
    expect(withKey({ ...item(), key: 'cm:1' }).key).toBe('cm:5001'); // a stale key is replaced
  });
});

describe('applyDueMarks', () => {
  it('makes a done item submitted (manual, not overdue) and flags not-mine items; the rest is unchanged', () => {
    const [done, hidden, plain] = applyDueMarks(
      [item(), item({ cmid: 5002 }), item({ cmid: 5003 })],
      marks(
        { key: 'cm:5001', state: 'done', markedAt: MARKED_AT },
        { key: 'cm:5002', state: 'not_mine', markedAt: MARKED_AT },
      ),
    );
    expect(done).toMatchObject({
      mark: 'done',
      overdue: false,
      submission: {
        status: 'submitted',
        via: 'manual',
        submittedAt: '2026-10-13T20:00:00+09:00',
        canContinue: false,
        graded: false,
      },
    });
    expect(hidden).toMatchObject({ mark: 'not_mine', overdue: true, submission: null });
    expect(plain).toEqual(item({ cmid: 5003 }));
  });

  it("keeps Moodle's own submitted status (forum posts too) and only records the mark", () => {
    const posted = {
      status: 'submitted' as const,
      canContinue: false,
      submittedAt: '2026-10-13T09:00:00+09:00',
      graded: false,
      note: null,
      via: 'forum_posts' as const,
      late: true,
    };
    const [out] = applyDueMarks(
      [item({ submission: posted, overdue: false })],
      marks({ key: 'cm:5001', state: 'done', markedAt: MARKED_AT }),
    );
    expect(out?.submission).toEqual(posted);
    expect(out?.mark).toBe('done');
  });

  it('marks text-only items by their tx: key', () => {
    const text = item({ cmid: null, source: 'text', kind: 'other' });
    const [out] = applyDueMarks([text], marks({ key: text.key, state: 'done', markedAt: MARKED_AT }));
    expect(out?.submission?.status).toBe('submitted');
  });

  it('leaves not-mine items out of the counts', () => {
    const [hidden, open] = applyDueMarks(
      [item(), item({ cmid: 5002 })],
      marks({ key: 'cm:5001', state: 'not_mine', markedAt: MARKED_AT }),
    );
    expect(countDue([hidden as DueItem, open as DueItem])).toEqual({ overdue: 1, todo: 0, draft: 0, done: 0 });
  });
});

describe('setDueMark', () => {
  it('stores, replaces and clears a mark and audits each change', async () => {
    const { ctx, state } = makeFakeContext();
    expect(await setDueMark(ctx, { key: 'cm:5001', state: 'done' }, 'console')).toEqual({
      key: 'cm:5001',
      state: 'done',
    });
    await setDueMark(ctx, { key: 'cm:5001', state: 'not_mine' }, 'mcp:Test');
    expect([...state.dueMarks.values()]).toEqual([
      { userId: ctx.user.id, key: 'cm:5001', state: 'not_mine', markedAt: NOW.getTime() },
    ]);
    expect(await setDueMark(ctx, { key: 'cm:5001', state: null }, 'console')).toEqual({ key: 'cm:5001', state: null });
    expect(state.dueMarks.size).toBe(0);
    expect(state.audit.map((a) => [a.actor, a.action, a.detail])).toEqual([
      ['console', 'settings:due_mark', { key: 'cm:5001', state: 'done' }],
      ['mcp:Test', 'settings:due_mark', { key: 'cm:5001', state: 'not_mine' }],
      ['console', 'settings:due_mark', { key: 'cm:5001', state: null }],
    ]);
  });

  it.each([
    [{ key: 'cmid:5001', state: 'done' }],
    [{ key: 'cm:0', state: 'done' }],
    [{ key: 'tx:', state: 'done' }],
    [{ key: 5001, state: 'done' }],
    [{ key: 'cm:5001', state: 'clear' }],
    [{ key: 'cm:5001', state: undefined }],
  ])('rejects %o', async (input) => {
    const { ctx, state } = makeFakeContext();
    await expect(setDueMark(ctx, input, 'console')).rejects.toBeInstanceOf(InvalidInput);
    expect(state.dueMarks.size).toBe(0);
    expect(state.audit).toEqual([]);
  });
});

describe('loadDueMarks', () => {
  it('reads the marks once by key and treats a failing store as no marks', async () => {
    const { ctx } = makeFakeContext();
    await ctx.store.putDueMark(ctx.user.id, { key: 'cm:1', state: 'done', markedAt: 1 });
    expect([...(await loadDueMarks(ctx)).keys()]).toEqual(['cm:1']);
    const broken = { ...ctx, store: { listDueMarks: () => Promise.reject(new Error('D1 down')) } as unknown as Store };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await loadDueMarks(broken)).size).toBe(0);
    spy.mockRestore();
  });
});

describe('getDueItems with marks', () => {
  async function listWith(...list: DueMark[]) {
    const { ctx } = makeFakeContext({ responses: RESPONSES, user: { settings: { myCourseIds: [101] } } });
    for (const m of list) await ctx.store.putDueMark(ctx.user.id, m);
    return ctx;
  }

  it('applies the marks after the statuses: done counts as submitted, not mine stays listed, flagged', async () => {
    const ctx = await listWith(
      { key: 'cm:5005', state: 'done', markedAt: MARKED_AT },
      { key: 'cm:5001', state: 'not_mine', markedAt: MARKED_AT },
    );
    const list = await getDueItems(ctx);
    const byKey = new Map(list.items.map((i) => [i.key, i]));
    expect(byKey.get('cm:5005')).toMatchObject({ name: 'Report 0', mark: 'done', overdue: false });
    expect(byKey.get('cm:5005')?.submission).toMatchObject({ status: 'submitted', via: 'manual' });
    expect(byKey.get('cm:5001')?.mark).toBe('not_mine');
    expect(list.items.every((i) => i.key.startsWith('cm:') && i.mark !== undefined)).toBe(true);

    const open = await getDueItems(ctx, { includeSubmitted: false });
    expect(open.items.map((i) => i.key)).not.toContain('cm:5005');
    expect(open.items.map((i) => i.key)).toContain('cm:5001');
  });
});
