import { describe, expect, it } from 'vitest';
import { MAX_TEXT_CHARS } from '../../src/core/mcp/render/common';
import { renderDueList } from '../../src/core/mcp/render/due';
import { renderDueByCourse } from '../../src/core/mcp/render/due-course';
import { withKey } from '../../src/core/services/due-key';
import type { DueItem, DueList, DueSubmission } from '../../src/core/types';

const LIMIT = MAX_TEXT_CHARS + 200;

function due(patch: Partial<DueItem>): DueItem {
  return withKey({
    kind: 'assign',
    courseId: 101,
    courseName: 'Strategic Marketing',
    cmid: 5001,
    name: 'Report 3',
    opensAt: null,
    dueAt: '2026-10-15T23:59:00+09:00',
    midnightDue: false,
    overdue: false,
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
    ...patch,
  });
}

const progress = (patch: Partial<DueSubmission>): DueSubmission => ({
  status: 'none',
  canContinue: false,
  submittedAt: null,
  graded: false,
  note: null,
  ...patch,
});

function dueList(items: DueItem[], patch: Partial<DueList> = {}): DueList {
  return {
    generatedAt: '2026-10-14T12:00:00+09:00',
    windowFrom: '2026-09-30T12:00:00+09:00',
    windowTo: '2026-10-28T12:00:00+09:00',
    items,
    scope: { mode: 'mine', courseIds: [101], otherCount: 0 },
    otherCourses: [],
    sweep: { checked: 1, stale: 0, checkedAt: '2026-10-14T11:30:00+09:00' },
    truncated: false,
    ...patch,
  };
}

describe('forum posts, manual marks and item keys', () => {
  const done = (patch: Partial<DueSubmission>) => progress({ status: 'submitted', ...patch });

  it('shows a forum the user posted to like a submitted item, "(posted)", and "(posted, late)" when late', () => {
    const t = renderDueList(
      dueList([
        due({
          kind: 'forum',
          name: 'Intro forum',
          cmid: 61,
          submission: done({ via: 'forum_posts', submittedAt: '2026-10-11T15:29:00+09:00' }),
        }),
        due({
          kind: 'forum',
          name: 'Late forum',
          cmid: 62,
          dueAt: '2026-10-10T23:59:00+09:00',
          submission: done({ via: 'forum_posts', late: true, submittedAt: '2026-10-12T09:00:00+09:00' }),
        }),
      ]),
    );
    expect(t).toContain('- [forum] ~~Intro forum~~ ✓ submitted (posted) 2026-10-11 Sun 15:29 — Strategic Marketing');
    expect(t).toContain('~~Late forum~~ ✓ submitted (posted, late) 2026-10-12 Mon 09:00');
    expect(t).not.toContain('OVERDUE');
    expect(t).toContain('Nothing outstanding between');
  });

  it('tags a forum checked without a post, and an item the user marked done', () => {
    const t = renderDueList(
      dueList([
        due({ kind: 'forum', name: 'Open forum', cmid: 63, submission: progress({ via: 'forum_posts' }) }),
        due({ name: 'Paper report', cmid: 64, mark: 'done', submission: done({ via: 'manual' }) }),
      ]),
    );
    expect(t).toContain('Open forum — Strategic Marketing — due 2026-10-15 Thu 23:59 [no post yet] (cmid 63)');
    expect(t).toContain('~~Paper report~~ ✓ submitted (marked done) — Strategic Marketing');
  });

  it('shows a key only where (cmid N) does not give it, and tags not-mine items listed with include_hidden', () => {
    const text = due({ cmid: null, source: 'text', name: 'Mentioned', evidence: 'by 10/15' });
    const t = renderDueList(dueList([due({ cmid: 65 }), due({ cmid: 66, mark: 'not_mine' }), text]));
    expect(t).toContain('(cmid 65)\n');
    expect(t).not.toContain('key cm:');
    expect(t).toContain('(cmid 66) [marked not mine]\n');
    expect(t).toContain(`verify key ${text.key}\n  evidence: «by 10/15»`);
    expect(t).toContain('2 items between'); // the not-mine item is not outstanding
  });

  it('prints the tx: key of a text mention that carries a cmid (the key is not cm:<cmid> there)', () => {
    const mention = due({ cmid: 7050, source: 'text', name: 'Week 4 reflection', evidence: 'due 10/15' });
    const t = renderDueList(dueList([mention]));
    expect(mention.key).toMatch(/^tx:/);
    expect(t).toContain(`verify (cmid 7050) key ${mention.key}\n`);
  });

  it('names closed not-mine items apart in the closed footer, tagged and not counted', () => {
    const gone = (name: string, cmid: number, over: Partial<DueItem> = {}) =>
      due({ name, cmid, overdue: true, closed: true, ...over });
    const t = renderDueList(dueList([gone('Expired quiz', 1), gone('Other class quiz', 2, { mark: 'not_mine' })]));
    expect(t).toContain('1 closed item no longer accepted: Expired quiz (Strategic Marketing)');
    expect(t).toContain('closed, [marked not mine]: Other class quiz (Strategic Marketing)');
    const only = renderDueList(dueList([gone('Other class quiz', 2, { mark: 'not_mine' })]));
    expect(only).not.toContain('closed item');
    expect(only).toContain('closed, [marked not mine]: Other class quiz');
  });

  it('says how many not-mine items were left out', () => {
    expect(renderDueList(dueList([due({})]), { hidden: 2 })).toContain(
      '2 items marked not mine are hidden (include_hidden=true lists them).',
    );
    expect(renderDueList(dueList([due({})]), { hidden: 1 })).toContain('1 item marked not mine is hidden');
    expect(renderDueList(dueList([due({})]), { hidden: 0 })).not.toContain('marked not mine');
  });
});

describe('renderDueList', () => {
  const items = [
    due({ name: 'Old report', dueAt: '2026-10-10T23:59:00+09:00', overdue: true, cmid: 1 }),
    due({ name: 'Today quiz', kind: 'quiz', dueAt: '2026-10-14T18:00:00+09:00', cmid: 2 }),
    due({ name: 'Midnight task', dueAt: '2026-10-15T00:00:00+09:00', midnightDue: true, cmid: 3 }),
    due({ name: 'Tomorrow task', dueAt: '2026-10-15T23:59:00+09:00', cmid: 4 }),
    due({ name: 'Week task', dueAt: '2026-10-18T23:59:00+09:00', cmid: 5 }),
    due({ name: 'Later task', dueAt: '2026-10-30T23:59:00+09:00', cmid: null }),
    due({
      name: 'Opens later',
      kind: 'questionnaire',
      dueAt: null,
      opensAt: '2026-10-20T09:00:00+09:00',
      notOpenYet: true,
      cmid: 6,
    }),
  ];
  const text = renderDueList(dueList(items));

  it('groups by urgency in order', () => {
    const order = ['## Overdue (1)', '## Today (2)', '## Tomorrow (1)', '## Next 7 days (2)', '## Later (1)'].map((h) =>
      text.indexOf(h),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('formats lines and shows a midnight deadline as the previous day 24:00', () => {
    expect(text).toContain(
      'Assignments & deadlines. Times are JST; a deadline at 00:00 is shown as the previous day 24:00.',
    );
    expect(text).not.toContain('Due items.');
    expect(text).toContain('- [assign] Old report — Strategic Marketing — due 2026-10-10 Sat 23:59 — OVERDUE (cmid 1)');
    expect(text).toContain('Midnight task — Strategic Marketing — due 2026-10-14 Wed 24:00 (cmid 3)');
    expect(text).toContain('opens 2026-10-20 Tue 09:00');
    expect(text).not.toContain('(cmid null)');
    expect(text).toContain('JST');
  });

  it('reports truncation, and says when nothing is due', () => {
    const t = renderDueList(dueList([due({})], { truncated: true }));
    expect(t).toContain('narrow with course_id');
    expect(renderDueList(dueList([]))).toContain('Nothing outstanding');
    expect(renderDueList(dueList([due({ overdue: true, closed: true })]))).toContain(
      '1 closed item no longer accepted',
    );
  });

  describe('submission state', () => {
    const submitted = (name: string, patch: Partial<DueSubmission> = {}, over: Partial<DueItem> = {}) =>
      due({
        name,
        cmid: 800,
        overdue: false,
        submission: progress({ status: 'submitted', submittedAt: '2026-10-11T15:29:00+09:00', ...patch }),
        ...over,
      });
    const mixed = renderDueList(
      dueList([
        due({ name: 'Open task', cmid: 801 }),
        submitted('Session report', {}, { kind: 'questionnaire', dueAt: '2026-10-10T13:00:00+09:00' }),
        submitted('Final essay', { canContinue: true }, { cmid: 802, dueAt: '2026-10-14T18:00:00+09:00' }),
      ]),
    );

    it('keeps submitted items in their date group; outstanding headline and Overdue exclude them', () => {
      expect(mixed).toContain('1 item between');
      expect(mixed).toContain('## Tomorrow (1)');
      expect(mixed).toContain('## Today (1)');
      expect(mixed).toMatch(/## Past deadline \(1\)\n- \[questionnaire\] ~~Session report~~/);
      expect(mixed.indexOf('## Past deadline')).toBeGreaterThan(mixed.indexOf('## Tomorrow'));
      expect(mixed).not.toContain('## Overdue');
      expect(mixed).not.toContain('## Submitted');
      expect(mixed).toContain('Open task — Strategic Marketing — due 2026-10-15 Thu 23:59 (cmid 801)');
    });

    it('renders a submitted item as a struck name with ✓ submitted, course and cmid outside the strike', () => {
      const at = '✓ submitted 2026-10-11 Sun 15:29 — Strategic Marketing';
      expect(mixed).toContain(
        '- [assign] ~~Final essay~~ ✓ submitted 2026-10-11 Sun 15:29 (can still edit) — Strategic Marketing — due 2026-10-14 Wed 18:00 (cmid 802)',
      );
      expect(mixed).toContain(`- [questionnaire] ~~Session report~~ ${at} — due 2026-10-10 Sat 13:00 (cmid 800)`);
      expect(mixed).not.toMatch(/~~[^~\n]*Strategic Marketing[^~\n]*~~/);
      expect(mixed).not.toContain('OVERDUE');
    });

    it('says nothing is outstanding when everything was submitted, and still lists them in the date group', () => {
      const t = renderDueList(dueList([submitted('Session report')]));
      expect(t).toContain('Nothing outstanding between');
      expect(t).toContain('## Tomorrow (1)');
      expect(t).toContain('~~Session report~~ ✓ submitted 2026-10-11 Sun 15:29');
      expect(t).not.toContain('## Submitted');
      expect(t).not.toContain('1 item between');
    });

    it('omits the time when submittedAt is unknown; a submitted item is never OVERDUE', () => {
      const lone = renderDueList(dueList([submitted('Handed in', { submittedAt: null })]));
      expect(lone).toContain('~~Handed in~~ ✓ submitted — Strategic Marketing');
      expect(lone).toContain('due 2026-10-15 Thu 23:59 (cmid 800)');
      expect(lone).not.toMatch(/✓ submitted 20/);
      const noCmid = renderDueList(dueList([submitted('Handed in', { submittedAt: null }, { cmid: null })]));
      expect(noCmid).toMatch(/~~Handed in~~ ✓ submitted — Strategic Marketing — due 2026-10-15 Thu 23:59 key tx:\w+\n/);
      const late = renderDueList(
        dueList([submitted('Late', {}, { overdue: true, dueAt: '2026-10-10T13:00:00+09:00' })]),
      );
      expect(late).not.toContain('OVERDUE');
      expect(late).not.toContain('## Overdue');
      expect(late).toContain('~~Late~~ ✓ submitted');
    });

    it('tags drafts, attempts in progress and reopened items in their date group; overdue stays', () => {
      const t = renderDueList(
        dueList([
          due({
            name: 'Draft report',
            cmid: 1,
            overdue: true,
            submission: progress({ status: 'draft', canContinue: true }),
          }),
          due({
            name: 'Running quiz',
            kind: 'quiz',
            cmid: 2,
            dueAt: '2026-10-14T18:00:00+09:00',
            submission: progress({ status: 'in-progress', canContinue: true }),
          }),
          due({ name: 'Again', cmid: 3, submission: progress({ status: 'reopened', canContinue: true }) }),
          due({ name: 'Fresh', cmid: 4, submission: progress({ status: 'none', canContinue: true }) }),
        ]),
      );
      expect(t).toContain('## Overdue (1)');
      const tomorrow = 'Strategic Marketing — due 2026-10-15 Thu 23:59';
      expect(t).toContain(`Draft report — ${tomorrow} — OVERDUE [draft saved — not submitted] (cmid 1)`);
      expect(t).toContain('## Today (1)');
      expect(t).toContain('[quiz] Running quiz');
      expect(t).toContain('— due 2026-10-14 Wed 18:00 [attempt in progress — not submitted] (cmid 2)');
      expect(t).toContain(`Again — ${tomorrow} [reopened for resubmission] (cmid 3)`);
      expect(t).toContain(`Fresh — ${tomorrow} (cmid 4)`);
      expect(t).not.toContain('## Submitted');
    });

    it('does not list submitted items of other courses', () => {
      const other = submitted('Elsewhere', {}, { courseId: 300, courseName: 'Other' });
      const t = renderDueList(dueList([due({})], { otherCourses: [other] }));
      expect(t).not.toContain('Other enrolled courses');
      expect(t).not.toContain('outside your selection');
    });

    it('stays within the size cap with many outstanding and submitted items', () => {
      const todo = Array.from({ length: 120 }, (_, i) =>
        due({ name: `Task number ${i}`, dueAt: '2026-10-20T23:59:00+09:00', cmid: 3000 + i }),
      );
      const done = Array.from({ length: 40 }, (_, i) =>
        submitted(`Finished ${i}`, {}, { cmid: 4000 + i, dueAt: '2026-10-14T18:00:00+09:00' }),
      );
      const t = renderDueList(dueList([...todo, ...done]));
      expect(t.length).toBeLessThanOrEqual(LIMIT);
      expect(t).not.toContain('## Submitted');
      expect(t).toContain('## Next 7 days (120)');
      expect(t).toContain('Task number 0');
      expect(t).toContain('## Today (40)');
      expect(t).toMatch(/## Today \(40\)[\s\S]*… \d+ more \(use course_id, kinds or a smaller days_ahead\)/);
    });

    it('keeps original item order inside a date group after the two-pass budget', () => {
      const t = renderDueList(
        dueList([
          due({ name: 'Open first', cmid: 1, dueAt: '2026-10-14T18:00:00+09:00' }),
          submitted('Done middle', {}, { cmid: 2, dueAt: '2026-10-14T19:00:00+09:00' }),
          due({ name: 'Open last', cmid: 3, dueAt: '2026-10-14T20:00:00+09:00' }),
        ]),
      );
      const a = t.indexOf('Open first');
      const b = t.indexOf('~~Done middle~~');
      const c = t.indexOf('Open last');
      expect([a, b, c].every((i) => i >= 0)).toBe(true);
      expect(a).toBeLessThan(b);
      expect(b).toBeLessThan(c);
    });

    it('lists open Later / No deadline items before dropping submitted Today / Tomorrow lines', () => {
      const todayDone = Array.from({ length: 50 }, (_, i) =>
        submitted(`Done today ${i}`, {}, { cmid: 4000 + i, dueAt: '2026-10-14T18:00:00+09:00' }),
      );
      const tomorrowDone = Array.from({ length: 50 }, (_, i) =>
        submitted(`Done tomorrow ${i}`, {}, { cmid: 5000 + i, dueAt: '2026-10-15T18:00:00+09:00' }),
      );
      const later = due({ name: 'Later open', dueAt: '2026-10-30T23:59:00+09:00', cmid: 10 });
      const undated = due({ source: 'activity', dueAt: null, name: 'Undated open', cmid: 11 });
      const t = renderDueList(dueList([...todayDone, ...tomorrowDone, later, undated]));
      expect(t.length).toBeLessThanOrEqual(LIMIT);
      expect(t).toContain('Later open');
      expect(t).toContain('Undated open');
      expect(t).toContain('## Later (1)');
      expect(t).toContain('## No deadline (1)');
      expect(t).toContain('## Today (50)');
      expect(t).toContain('## Tomorrow (50)');
      expect(t).toMatch(/## Today \(50\)[\s\S]*… \d+ more \(use course_id, kinds or a smaller days_ahead\)/);
      expect(t).not.toMatch(/## Later \(1\)\n… /);
      expect(t).not.toMatch(/## No deadline \(1\)\n… /);
    });
  });

  it('marks activity items without a deadline and tags new items', () => {
    const t = renderDueList(
      dueList([due({ source: 'activity', dueAt: null, name: 'Final task', isNew: true, cmid: 77 })]),
    );
    expect(t).toContain('## No deadline (1)');
    expect(t).toContain('Final task — Strategic Marketing — no deadline set in Moodle — NEW (cmid 77)');
  });

  it('lists at most 5 "No deadline" lines, newest first, and counts the rest', () => {
    const undated = Array.from({ length: 8 }, (_, i) =>
      due({ source: 'activity', dueAt: null, name: `Undated ${i}`, cmid: 100 + i, isNew: i === 1 }),
    );
    const t = renderDueList(dueList(undated));
    expect(t).toContain('## No deadline (8)');
    const shown = [...t.matchAll(/- \[assign\] (Undated \d)/g)].map((m) => m[1]);
    expect(shown).toEqual(['Undated 1', 'Undated 7', 'Undated 6', 'Undated 5', 'Undated 4']);
    expect(t).toContain("… 3 more without a deadline (see the console's Assignments & deadlines page)");
    const few = renderDueList(dueList(undated.slice(0, 5)));
    expect(few).not.toContain('more without a deadline');
  });

  it('points to the console only when hosted; stdio says where the rest is', () => {
    const undated = Array.from({ length: 8 }, (_, i) =>
      due({ source: 'activity', dueAt: null, name: `Undated ${i}`, cmid: 100 + i }),
    );
    const stdio = renderDueList(dueList(undated), { stdio: true });
    expect(stdio).toContain('… 3 more without a deadline (pass course_id to narrow; all are in structuredContent)');
    expect(stdio.toLowerCase()).not.toContain('console');
    expect(renderDueList(dueList(undated), { stdio: false })).toContain(
      "see the console's Assignments & deadlines page",
    );
  });

  it('echoes the kinds and submitted filters, and not when there are none', () => {
    const plain = renderDueList(dueList([due({})]));
    expect(plain).not.toContain('Filtered:');
    const t = renderDueList(dueList([due({})]), { kinds: ['assign', 'quiz'], includeSubmitted: false });
    expect(t).toContain('Filtered: only kinds: assign, quiz; submitted items hidden.');
    expect(renderDueList(dueList([due({})]), { includeSubmitted: true })).not.toContain('Filtered:');
    expect(renderDueList(dueList([], {}), { kinds: ['quiz'] })).toContain('Filtered: only kinds: quiz.');
  });

  describe('items found in announcements', () => {
    const discussion = 'https://moodle.example.edu/mod/forum/discuss.php?d=71';
    const announced = due({
      source: 'text',
      kind: 'other',
      cmid: null,
      name: 'Case & schedule',
      evidence: 'Hand in by 10/20 09:00',
      sourceUrl: discussion,
      url: discussion,
    });

    it('names the announcement and its link as the source, with no cmid', () => {
      const t = renderDueList(dueList([announced]));
      expect(t).toContain('mentioned in course text — verify');
      expect(t).toContain(`\n  source: announcement ${discussion}\n  evidence: «Hand in by 10/20 09:00»`);
      expect(t).not.toContain('cmid');
    });

    it('keeps the plain evidence line for deadlines found on course pages', () => {
      const page = 'https://moodle.example.edu/course/view.php?id=101#section-2';
      const t = renderDueList(dueList([{ ...announced, cmid: 9, sourceUrl: page }]));
      expect(t).toContain(`\n  evidence: «Hand in by 10/20 09:00» ${page}`);
      expect(t).toContain('(cmid 9)');
      expect(t).not.toContain('source: announcement');
    });
  });

  it('lists calendar items of courses outside the selection last (max 5 lines) and mentions them in the footer', () => {
    const other = (n: number) =>
      due({ courseId: 300 + n, courseName: `Other ${n}`, name: `Pre-course quiz ${n}`, cmid: 9000 + n });
    const t = renderDueList(dueList([due({})], { otherCourses: [1, 2, 3, 4, 5, 6, 7].map(other) }));
    expect(t).toContain('## Other enrolled courses (7)');
    expect(t).toContain('Pre-course quiz 5');
    expect(t).not.toContain('Pre-course quiz 6');
    expect(t).toContain('… 2 more');
    expect(t.indexOf('## Other enrolled courses')).toBeGreaterThan(t.indexOf('Report 3'));
    expect(t).toContain('7 calendar deadlines in enrolled courses outside your selection are listed under');

    const one = renderDueList(dueList([], { otherCourses: [other(1)] }));
    expect(one).toContain('Nothing outstanding in your courses between');
    expect(one).toContain('## Other enrolled courses (1)');
    expect(one).not.toContain('… ');
    expect(renderDueList(dueList([due({})]))).not.toContain('Other enrolled courses');
  });

  it('counts only the open items of other courses, and lists upcoming ones before overdue ones', () => {
    const other = (name: string, over: Partial<DueItem>) => due({ courseId: 300, courseName: 'Other', name, ...over });
    const overdue = [1, 2, 3, 4, 5].map((n) => other(`Late ${n}`, { overdue: true }));
    const closed = other('Gone', { overdue: true, closed: true });
    const upcoming = other('Soon', { dueAt: '2026-10-20T23:59:00+09:00' });
    const t = renderDueList(dueList([due({})], { otherCourses: [closed, ...overdue, upcoming] }));
    expect(t).toContain('## Other enrolled courses (6)');
    expect(t).toContain('6 calendar deadlines in enrolled courses outside your selection are listed under');
    expect(t.indexOf('Soon')).toBeLessThan(t.indexOf('Late 1'));
    expect(t).toContain('Late 4');
    expect(t).not.toContain('Late 5');
    expect(t).toContain('… 1 more');

    const onlyClosed = renderDueList(dueList([], { otherCourses: [closed] }));
    expect(onlyClosed).toContain('Nothing outstanding between');
    expect(onlyClosed).not.toContain('Other enrolled courses');
    expect(onlyClosed).not.toContain('outside your selection');
  });

  it('shows the evidence of a date a calendar item took from its own module text', () => {
    const t = renderDueList(
      dueList([due({ evidence: 'Deadline 18 October 2026', sourceUrl: 'https://moodle.example.edu/mod/x?id=1' })]),
    );
    expect(t).toContain('mentioned in course text — verify');
    expect(t).toContain('«Deadline 18 October 2026» https://moodle.example.edu/mod/x?id=1');
  });

  it('quotes the evidence and link of deadlines found in course text', () => {
    const t = renderDueList(
      dueList([
        due({
          source: 'text',
          name: 'Report Due on 10/18',
          evidence: 'Report Due on 10/18 (Sun) 23:59 via the form',
          sourceUrl: 'https://moodle.example.edu/course/view.php?id=101#section-2',
        }),
      ]),
    );
    expect(t).toContain('mentioned in course text — verify');
    expect(t).toContain(
      '«Report Due on 10/18 (Sun) 23:59 via the form» https://moodle.example.edu/course/view.php?id=101#section-2',
    );
  });

  it('shows the scope and sweep coverage in the footer', () => {
    const mine = renderDueList(dueList([due({})], { scope: { mode: 'mine', courseIds: [1, 2, 3], otherCount: 4 } }));
    expect(mine).toContain('Your courses: 3.');
    expect(mine).toContain('4 other enrolled courses not included');
    expect(mine).toContain('Course pages checked: 1, last check 2026-10-14');
    const auto = renderDueList(
      dueList([due({})], {
        scope: { mode: 'auto', courseIds: [1, 2], otherCount: 0 },
        sweep: { checked: 1, stale: 2, checkedAt: null },
      }),
    );
    expect(auto).toContain('Using suggested courses (2)');
    expect(auto).toContain('set_my_courses');
    expect(auto).toContain('2 courses not refreshed yet');
  });

  it('truncates long lists with a "more" line', () => {
    const many = Array.from({ length: 200 }, (_, i) =>
      due({ name: `Assignment number ${i}`, dueAt: '2026-10-20T23:59:00+09:00', cmid: 9000 + i }),
    );
    const t = renderDueList(dueList(many));
    expect(t.length).toBeLessThanOrEqual(LIMIT);
    expect(t).toMatch(/… \d+ more \(use course_id, kinds or a smaller days_ahead\)/);
  });
});

describe('renderDueList budget order', () => {
  it('keeps today and tomorrow when a long overdue list overflows, and puts closed items last', () => {
    const overdue = Array.from({ length: 80 }, (_, i) =>
      due({ name: `Old assignment number ${i}`, dueAt: '2026-10-01T23:59:00+09:00', overdue: true, cmid: 100 + i }),
    );
    const closed = due({
      name: 'Expired quiz',
      kind: 'quiz',
      dueAt: '2026-09-20T23:59:00+09:00',
      overdue: true,
      closed: true,
    });
    const items = [
      ...overdue,
      closed,
      due({ name: 'Due today', dueAt: '2026-10-14T20:00:00+09:00', cmid: 1 }),
      due({ name: 'Due tomorrow', dueAt: '2026-10-15T20:00:00+09:00', cmid: 2 }),
      due({ name: 'Due next week', dueAt: '2026-10-20T20:00:00+09:00', cmid: 3 }),
    ];
    const t = renderDueList(dueList(items));
    expect(t.length).toBeLessThanOrEqual(LIMIT);
    expect(t).toContain('Due today');
    expect(t).toContain('Due tomorrow');
    expect(t).toContain('Due next week');
    expect(t).toMatch(/## Overdue \(80\)[\s\S]*… \d+ more/);
    expect(t.indexOf('## Overdue')).toBeLessThan(t.indexOf('## Today'));
    const last = t.trimEnd().split('\n').at(-1) ?? '';
    expect(last).toMatch(/^1 closed item no longer accepted: Expired quiz/);
    expect(t).not.toContain('- [quiz] Expired quiz');
  });

  it('puts open items without a deadline into a final "No deadline" group', () => {
    const items = [
      due({ name: 'Open survey', kind: 'questionnaire', dueAt: null, opensAt: '2026-10-10T09:00:00+09:00', cmid: 7 }),
      due({
        name: 'Survey opening tomorrow',
        kind: 'questionnaire',
        dueAt: null,
        opensAt: '2026-10-15T09:00:00+09:00',
        notOpenYet: true,
        cmid: 8,
      }),
      due({ name: 'Due today', dueAt: '2026-10-14T20:00:00+09:00', cmid: 1 }),
      due({ name: 'Far away', dueAt: '2026-11-30T20:00:00+09:00', cmid: 2 }),
    ];
    const t = renderDueList(dueList(items));
    expect(t).toContain('## No deadline (1)');
    expect(t).toContain('Open survey — Strategic Marketing — open since 2026-10-10 Sat 09:00, no deadline (cmid 7)');
    expect(t.indexOf('## No deadline')).toBeGreaterThan(t.indexOf('## Later'));
    expect(t.indexOf('Open survey')).toBeGreaterThan(t.indexOf('## No deadline'));
    // not yet open: keeps its opening time in the matching day group
    expect(t.indexOf('Survey opening tomorrow')).toBeGreaterThan(t.indexOf('## Tomorrow'));
    expect(t.indexOf('Survey opening tomorrow')).toBeLessThan(t.indexOf('## Later'));
    expect(t.indexOf('## Today')).toBeLessThan(t.indexOf('Due today'));
  });

  it('keeps the auto-scope note and closed summary when every date group overflows', () => {
    const closed = due({
      name: 'Expired quiz',
      kind: 'quiz',
      dueAt: '2026-09-20T23:59:00+09:00',
      overdue: true,
      closed: true,
    });
    const many = (n: number, patch: Partial<DueItem>) =>
      Array.from({ length: n }, (_, i) =>
        due({ ...patch, name: `${patch.name ?? 'Item'} ${i}`, cmid: (patch.cmid ?? 0) + i }),
      );
    const t = renderDueList(
      dueList(
        [
          ...many(40, { name: 'Overdue', dueAt: '2026-10-01T23:59:00+09:00', overdue: true, cmid: 100 }),
          ...many(40, { name: 'Today', dueAt: '2026-10-14T18:00:00+09:00', cmid: 200 }),
          ...many(40, { name: 'Tomorrow', dueAt: '2026-10-15T18:00:00+09:00', cmid: 300 }),
          ...many(40, { name: 'Week', dueAt: '2026-10-20T18:00:00+09:00', cmid: 400 }),
          ...many(40, { name: 'Later', dueAt: '2026-11-10T18:00:00+09:00', cmid: 500 }),
          ...many(12, { source: 'activity', dueAt: null, name: 'Undated', cmid: 600 }),
          closed,
        ],
        { scope: { mode: 'auto', courseIds: [101], otherCount: 0 } },
      ),
    );
    expect(t.length).toBeLessThanOrEqual(LIMIT);
    expect(t).toContain('## Overdue (40)');
    expect(t).toContain('## Today (40)');
    expect(t).toContain('## Tomorrow (40)');
    expect(t).toContain('## Next 7 days (40)');
    expect(t).toContain('## Later (40)');
    expect(t).toContain('## No deadline (12)');
    expect(t).toMatch(/… \d+ more \(use course_id, kinds or a smaller days_ahead\)/);
    expect(t).toContain('more without a deadline');
    expect(t).toContain('Using suggested courses (1)');
    expect(t).toContain('Ask which courses they attend, then confirm with set_my_courses.');
    expect(t).toContain('1 closed item no longer accepted: Expired quiz (Strategic Marketing)');
    expect(t.trimEnd().endsWith('…')).toBe(false);
  });

  it('groups a deadline at 00:00 with the day it is shown on and uses generatedAt as now', () => {
    const list = dueList(
      [
        due({ name: 'Midnight', dueAt: '2026-10-22T00:00:00+09:00', midnightDue: true }),
        due({ name: 'Day after', dueAt: '2026-10-22T00:01:00+09:00' }),
      ],
      { generatedAt: '2026-10-14T12:00:00+09:00' },
    );
    const t = renderDueList(list);
    expect(t.indexOf('Midnight')).toBeLessThan(t.indexOf('## Later'));
    expect(t.indexOf('Day after')).toBeGreaterThan(t.indexOf('## Later'));
    expect(t).toContain('## Next 7 days (1)');
    expect(t).toContain('due 2026-10-21 Wed 24:00');
  });
});

describe('status time (reused submission statuses)', () => {
  const NOTE = 'Statuses as of 21:40 (reused up to 10 min; refresh=true reads them again).';

  it('states the oldest reused status time in both layouts, and nothing when every status was read live', () => {
    const items = [due({ submission: progress({ status: 'none' }) })];
    const reused = dueList(items, { statusesAt: '2026-10-14T21:40:00+09:00' });
    expect(renderDueList(reused)).toContain(NOTE);
    expect(renderDueByCourse(reused)).toContain(NOTE);
    expect(renderDueList(dueList(items))).not.toContain('Statuses as of');
    expect(renderDueByCourse(dueList(items))).not.toContain('Statuses as of');
  });
});
