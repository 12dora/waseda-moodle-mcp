import { describe, expect, it } from 'vitest';
import type { CourseOverview, CourseOverviewItem, DueItem, DueList, DueMarkState } from '../api/types';
import {
  actionState,
  applyMarks,
  mapDueList,
  mapOverview,
  markActions,
  markTags,
  settled,
  settleWrite,
  withMark,
} from './dueMarks';

const now = Date.parse('2026-10-14T12:00:00+09:00');

function item(over: Partial<DueItem>): DueItem {
  return {
    kind: 'assign',
    courseId: 1,
    courseName: 'A',
    key: 'cm:1',
    cmid: 1,
    name: 'x',
    opensAt: null,
    dueAt: '2026-10-20T23:59:00+09:00',
    midnightDue: false,
    overdue: false,
    closed: false,
    notOpenYet: false,
    url: 'https://example.com',
    action: null,
    source: 'calendar',
    evidence: null,
    sourceUrl: null,
    isNew: false,
    submission: null,
    mark: null,
    ...over,
  };
}

const submitted = (over: Partial<NonNullable<DueItem['submission']>> = {}): DueItem['submission'] => ({
  status: 'submitted',
  canContinue: false,
  submittedAt: null,
  graded: false,
  note: null,
  ...over,
});

describe('markActions', () => {
  it('offers done and not-for-me on an unmarked open item', () => {
    expect(markActions(item({}))).toEqual(['done', 'not_mine']);
    expect(markActions(item({ submission: submitted({ status: 'draft' }) }))).toEqual(['done', 'not_mine']);
  });

  it('does not offer done when Moodle or the forum check says handed in', () => {
    expect(markActions(item({ submission: submitted() }))).toEqual(['not_mine']);
    expect(markActions(item({ kind: 'forum', submission: submitted({ via: 'forum_posts' }) }))).toEqual(['not_mine']);
  });

  it('offers only clear on a marked item', () => {
    expect(markActions(item({ mark: 'not_mine' }))).toEqual(['clear']);
    expect(markActions(item({ mark: 'done', submission: submitted({ via: 'manual' }) }))).toEqual(['clear']);
  });

  it('maps actions to the stored state', () => {
    expect(actionState('done')).toBe('done');
    expect(actionState('not_mine')).toBe('not_mine');
    expect(actionState('clear')).toBeNull();
  });
});

describe('markTags', () => {
  it('tags a manual done, a late hand-in, both, or nothing', () => {
    expect(markTags(item({ mark: 'done', submission: submitted({ via: 'manual' }) }))).toEqual(['manual']);
    expect(markTags(item({ submission: submitted({ via: 'forum_posts', late: true }) }))).toEqual(['late']);
    expect(markTags(item({ submission: submitted({ via: 'manual', late: true }) }))).toEqual(['manual', 'late']);
    expect(markTags(item({ submission: submitted({ via: 'forum_posts' }) }))).toEqual([]);
    expect(markTags(item({ submission: submitted() }))).toEqual([]);
    expect(markTags(item({}))).toEqual([]);
  });

  it('shows no late tag on an item that is not handed in', () => {
    expect(markTags(item({ submission: submitted({ status: 'draft', late: true }) }))).toEqual([]);
  });
});

describe('withMark', () => {
  it('marks done as a manual hand-in and clears overdue', () => {
    const done = withMark(item({ overdue: true }), 'done', now);
    expect(done.mark).toBe('done');
    expect(done.overdue).toBe(false);
    expect(done.submission).toMatchObject({ status: 'submitted', via: 'manual' });
    expect(Date.parse(done.submission?.submittedAt ?? '')).toBe(now);
  });

  it('keeps Moodle’s own submission when it already says handed in', () => {
    const own = submitted({ submittedAt: '2026-10-10T10:00:00+09:00' });
    const done = withMark(item({ submission: own }), 'done', now);
    expect(done.submission).toEqual(own);
    expect(done.mark).toBe('done');
  });

  it('hides without touching the submission', () => {
    const hidden = withMark(item({ overdue: true }), 'not_mine', now);
    expect(hidden).toMatchObject({ mark: 'not_mine', overdue: true, submission: null });
  });

  it('clearing a manual done removes the fake submission and restores overdue from the deadline', () => {
    const done = withMark(item({ dueAt: '2026-10-13T23:59:00+09:00' }), 'done', now);
    const cleared = withMark(done, null, now);
    expect(cleared).toMatchObject({ mark: null, submission: null, overdue: true });
    expect(withMark(withMark(item({}), 'done', now), null, now).overdue).toBe(false);
  });

  it('clearing a hidden item keeps Moodle’s submission', () => {
    const own = submitted();
    expect(withMark(item({ mark: 'not_mine', submission: own }), null, now)).toMatchObject({
      mark: null,
      submission: own,
    });
  });
});

describe('mapDueList', () => {
  const list = () =>
    ({
      items: [item({ key: 'cm:1' }), item({ key: 'cm:2' })],
      otherCourses: [item({ key: 'cm:1', courseId: 2 })],
    }) as unknown as DueList;

  it('changes the item in the list and in the other courses, only the one with that key', () => {
    const before = list();
    const out = mapDueList(before, 'cm:1', (it) => withMark(it, 'not_mine', now));
    expect(out.items.map((i) => i.mark)).toEqual(['not_mine', null]);
    expect(out.otherCourses.map((i) => i.mark)).toEqual(['not_mine']);
    expect(before.items[0]?.mark).toBeNull();
  });

  it('returns the same object when nothing changes', () => {
    const before = list();
    expect(mapDueList(before, 'cm:1', (it) => it)).toBe(before);
    expect(mapDueList(before, 'cm:99', (it) => withMark(it, 'done', now))).toBe(before);
  });

  it('puts a refused item back as it was', () => {
    const before = list();
    const original = before.items[0] as DueItem;
    const marked = mapDueList(before, 'cm:1', (it) => withMark(it, 'done', now));
    const restored = mapDueList(marked, 'cm:1', () => original);
    expect(restored.items[0]).toBe(original);
    expect(restored.items[1]).toBe(before.items[1]);
  });
});

describe('mapOverview', () => {
  const course = (id: number, items: DueItem[]) =>
    ({ id, items, counts: { overdue: 0, todo: items.length, draft: 0, done: 0 } }) as unknown as CourseOverviewItem;

  it('changes the item and recounts without hidden items, leaving other courses as they are', () => {
    const a = course(1, [item({ key: 'cm:1' }), item({ key: 'cm:2' })]);
    const b = course(2, [item({ key: 'cm:3', courseId: 2 })]);
    const out = mapOverview({ courses: [a, b] } as unknown as CourseOverview, 'cm:1', (it) =>
      withMark(it, 'done', now),
    );
    expect(out.courses[0]?.counts).toEqual({ overdue: 0, todo: 1, draft: 0, done: 1 });
    expect(out.courses[1]).toBe(b);
    const hidden = mapOverview({ courses: [a] } as unknown as CourseOverview, 'cm:2', (it) =>
      withMark(it, 'not_mine', now),
    );
    expect(hidden.courses[0]?.counts).toEqual({ overdue: 0, todo: 1, draft: 0, done: 0 });
  });

  it('returns the same object when nothing changes', () => {
    const overview = { courses: [course(1, [item({ key: 'cm:1' })])] } as unknown as CourseOverview;
    expect(mapOverview(overview, 'cm:1', (it) => it)).toBe(overview);
  });
});

describe('applyMarks', () => {
  const list = () =>
    ({ items: [item({ key: 'cm:1' }), item({ key: 'cm:2' })], otherCourses: [] }) as unknown as DueList;

  it('puts pending marks on an older answer', () => {
    const marks = new Map<string, DueMarkState>([
      ['cm:1', 'not_mine'],
      ['cm:2', 'done'],
    ]);
    const out = applyMarks(list(), mapDueList, marks, now);
    expect(out.items.map((i) => i.mark)).toEqual(['not_mine', 'done']);
    expect(out.items[1]?.submission?.via).toBe('manual');
  });

  it('leaves the answer alone when it already carries the marks', () => {
    const marks = new Map<string, DueMarkState>([['cm:1', 'not_mine']]);
    const once = applyMarks(list(), mapDueList, marks, now);
    expect(applyMarks(once, mapDueList, marks, now)).toBe(once);
  });

  it('applies a pending clear to an answer that still has the mark', () => {
    const older = { items: [item({ key: 'cm:1', mark: 'not_mine' })], otherCourses: [] } as unknown as DueList;
    const out = applyMarks(older, mapDueList, new Map<string, DueMarkState>([['cm:1', null]]), now);
    expect(out.items[0]?.mark).toBeNull();
  });

  it('returns the same object for no marks', () => {
    const data = list();
    expect(applyMarks(data, mapDueList, new Map(), now)).toBe(data);
  });
});

describe('settled', () => {
  it('clears stale and keeps a settled answer as it is', () => {
    expect(settled({ stale: true, a: 1 })).toEqual({ stale: false, a: 1 });
    const fresh = { stale: false };
    expect(settled(fresh)).toBe(fresh);
  });
});

describe('settleWrite', () => {
  it('waits for the other writes in flight and remembers that one stored a mark', () => {
    const first = settleWrite({ writes: 2, stored: false }, true, true);
    expect(first).toEqual({ flight: { writes: 1, stored: true }, reload: false });
    expect(settleWrite(first.flight, false, true)).toEqual({ flight: { writes: 0, stored: false }, reload: true });
  });

  it('does not reload when every write was refused', () => {
    expect(settleWrite({ writes: 1, stored: false }, false, true)).toEqual({
      flight: { writes: 0, stored: false },
      reload: false,
    });
  });

  it('does not reload for a page that is gone, and starts the next round clean', () => {
    expect(settleWrite({ writes: 1, stored: false }, true, false)).toEqual({
      flight: { writes: 0, stored: false },
      reload: false,
    });
  });
});
