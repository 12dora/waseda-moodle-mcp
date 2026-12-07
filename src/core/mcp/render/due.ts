import { deadlineMs, fmt, fmtDue } from '../../time';
import type { DueItem, DueKind, DueList } from '../../types';
import { clip, hardCap, MAX_TEXT_CHARS, oneLine, plural } from './common';

const JST_OFFSET_MS = 9 * 3600 * 1000;
const DAY_MS = 86_400_000;
/** Undated activities beyond this many are summarised; they mostly are trackerless material, not tasks. */
const MAX_NO_DEADLINE_LINES = 5;
/** Calendar items of courses outside the user's selection: shown last and briefly. */
const MAX_OTHER_COURSE_LINES = 5;

type DueGroup = 'Overdue' | 'Today' | 'Tomorrow' | 'Next 7 days' | 'Later' | 'No deadline' | 'Past deadline';
/** Order on screen. */
const DISPLAY_ORDER: DueGroup[] = [
  'Overdue',
  'Today',
  'Tomorrow',
  'Next 7 days',
  'Later',
  'No deadline',
  'Past deadline',
];
/** Order in which groups claim the character budget: what is nearest wins over old or distant items. */
const BUDGET_ORDER: DueGroup[] = [
  'Today',
  'Tomorrow',
  'Overdue',
  'Next 7 days',
  'Later',
  'No deadline',
  'Past deadline',
];

const jstDay = (ms: number) => Math.floor((ms + JST_OFFSET_MS) / DAY_MS);

function dayGroup(diff: number): DueGroup {
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  return diff <= 7 ? 'Next 7 days' : 'Later';
}

/** The instant the line shows: a deadline at 00:00 counts as the day before; opening times are plain. */
function shownMs(item: DueItem): number | null {
  if (item.dueAt) return deadlineMs(item.dueAt);
  return item.opensAt ? Date.parse(item.opensAt) : null;
}

function dueGroup(item: DueItem, now: number): DueGroup {
  const ms = shownMs(item);
  if (isSubmitted(item)) {
    if (item.dueAt && ms !== null && ms < now) return 'Past deadline'; // handed in, deadline gone: struck, last
  } else if (item.overdue) return 'Overdue';
  if (!item.dueAt && !item.notOpenYet) return 'No deadline'; // already open, nothing to hand in by a date
  return ms === null ? 'Later' : dayGroup(jstDay(ms) - jstDay(now));
}

function dueWhen(i: DueItem): string {
  if (!i.dueAt && i.source === 'activity' && !i.notOpenYet) return 'no deadline set in Moodle';
  if (i.dueAt) return `due ${fmtDue(i.dueAt)}${i.notOpenYet && i.opensAt ? `, opens ${fmt(i.opensAt)}` : ''}`;
  if (!i.opensAt) return 'no deadline';
  return i.notOpenYet ? `opens ${fmt(i.opensAt)}` : `open since ${fmt(i.opensAt)}, no deadline`;
}

const FORUM_DISCUSSION_URL = /\/mod\/(?:hsu)?forum\/discuss\.php/;

/** A deadline found in an announcement: its link is the news thread, not the task's own activity. */
const isAnnouncement = (i: DueItem) => i.source === 'text' && FORUM_DISCUSSION_URL.test(i.sourceUrl ?? '');

/**
 * Text items carry the quoted snippet and where it was found, so the model can check the date itself.
 * Announcement items say so and give the discussion link (they have no cmid of their own).
 */
function evidenceLine(i: DueItem): string {
  if (!i.evidence && i.source !== 'text') return '';
  const quote = i.evidence ? ` «${oneLine(i.evidence, 160)}»` : '';
  const where = i.sourceUrl ? ` ${i.sourceUrl}` : '';
  if (isAnnouncement(i)) {
    const evidence = quote ? `\n  evidence:${quote}` : '';
    return `\n  source: announcement${where}${evidence}`;
  }
  return quote || where ? `\n  evidence:${quote}${where}` : '';
}

const isSubmitted = (i: DueItem) => i.submission?.status === 'submitted';

const SUBMISSION_TAGS: Partial<Record<NonNullable<DueItem['submission']>['status'], string>> = {
  draft: 'draft saved — not submitted',
  'in-progress': 'attempt in progress — not submitted',
  reopened: 'reopened for resubmission',
};

/** A forum checked and found without a post of the user's: still to do (an unchecked one has no tag). */
const notPosted = (i: DueItem) => i.submission?.status === 'none' && i.submission.via === 'forum_posts';

/** Progress the user still has to act on; submitted items use the struck mark; "none" needs no tag (see notPosted). */
function submissionTag(i: DueItem): string {
  if (notPosted(i)) return ' [no post yet]';
  const text = i.submission ? SUBMISSION_TAGS[i.submission.status] : undefined;
  return text ? ` [${text}]` : '';
}

/** How a done item was done, when not a plain Moodle submission: "(posted)", "(marked done)", "(late)". */
function doneHow(i: DueItem): string {
  const how: string[] = [];
  if (i.submission?.via === 'forum_posts') how.push('posted');
  if (i.submission?.via === 'manual') how.push('marked done');
  if (i.submission?.late) how.push('late');
  return how.length > 0 ? ` (${how.join(', ')})` : '';
}

/**
 * The key mark_due_item takes, last on the line, only where `(cmid N)` does not already give it (`cm:N`); "not mine"
 * items (listed with include_hidden) say so.
 */
const keyTag = (i: DueItem) =>
  `${i.mark === 'not_mine' ? ' [marked not mine]' : ''}${i.key === `cm:${i.cmid}` ? '' : ` key ${i.key}`}`;

/** The id get_activity needs; announcement items have none (their link is printed under the line). */
const cmidTag = (i: DueItem) => (i.cmid !== null ? ` (cmid ${i.cmid})` : '');

/** What "can continue" means once handed in: an assignment stays editable, a quiz or survey takes another go. */
const againNote = (i: DueItem) => (i.kind === 'assign' ? ' (can still edit)' : ' (can answer again)');

function submittedMark(i: DueItem): string {
  const name = `~~${oneLine(i.name, 90)}~~ ✓ submitted${doneHow(i)}`;
  const at = i.submission?.submittedAt;
  const again = i.submission?.canContinue ? againNote(i) : '';
  return `${at ? `${name} ${fmt(at)}` : name}${again}`;
}

function itemLabel(i: DueItem): string {
  return isSubmitted(i) ? submittedMark(i) : oneLine(i.name, 90);
}

/** One markdown bullet; submitted names are struck through, with course and cmid outside the strike. */
export function dueLine(i: DueItem): string {
  const late = i.overdue && !isSubmitted(i) ? ' — OVERDUE' : '';
  const fresh = i.isNew ? ' — NEW' : '';
  const verify = i.source === 'text' || i.evidence ? ' — mentioned in course text — verify' : '';
  const head = `- [${i.kind}] ${itemLabel(i)} — ${oneLine(i.courseName, 60)} — ${dueWhen(i)}`;
  return `${head}${verify}${late}${fresh}${submissionTag(i)}${cmidTag(i)}${keyTag(i)}${evidenceLine(i)}`;
}

/** Newest first: NEW ones, then the higher cmid (added later). Stable otherwise. */
function newestFirst(items: readonly DueItem[]): DueItem[] {
  const newness = (i: DueItem) => (i.isNew ? 1 : 0);
  return [...items].sort((a, b) => newness(b) - newness(a) || (b.cmid ?? 0) - (a.cmid ?? 0));
}

/** The items a group may list: the "No deadline" group shows only its newest few. */
function listable(group: DueGroup, items: DueItem[]): DueItem[] {
  return group === 'No deadline' ? newestFirst(items).slice(0, MAX_NO_DEADLINE_LINES) : items;
}

/** How the list was asked for and where it is read: the filters are echoed, console pointers only exist hosted. */
export interface DueView {
  stdio?: boolean;
  kinds?: readonly DueKind[];
  includeSubmitted?: boolean;
  /** Items marked "not mine" left out of the list. */
  hidden?: number;
}

interface Section {
  heading: string;
  lines: string[];
  dropped: number;
  capped: number; // items not even offered to the budget (the "No deadline" cap)
}

function lineCost(s: string): number {
  return s.length + 1;
}

function droppedNote(n: number): string {
  return `… ${n} more (use course_id, kinds or a smaller days_ahead)`;
}

/** Undated items beyond the cap are only in structuredContent when there is no console to browse them. */
function undatedMore(n: number, view: DueView): string {
  const where = view.stdio
    ? 'pass course_id to narrow; all are in structuredContent'
    : "see the console's Assignments & deadlines page";
  return `… ${n} more without a deadline (${where})`;
}

function noteFloors(offered: number, capped: number, view: DueView): { drop: number; cap: number } {
  return {
    drop: offered > 0 ? lineCost(droppedNote(offered)) : 0,
    cap: capped > 0 ? lineCost(undatedMore(capped, view)) : 0,
  };
}

interface PlannedGroup {
  group: DueGroup;
  offered: DueItem[];
  section: Section;
  drop: number;
  cap: number;
}

/** Overdue-but-open items may use at most this share of what is left, so upcoming ones are never crowded out. */
const OVERDUE_SHARE = 0.5;

function emptySection(group: DueGroup, items: DueItem[]): Section {
  const offered = listable(group, items);
  return {
    heading: `## ${group} (${items.length})`,
    lines: [],
    dropped: 0,
    capped: items.length - offered.length,
  };
}

interface LineBudget {
  left: number;
  allowance: number;
}

/** Picks matching items that fit; a too-long line is skipped so a later shorter one may still show. */
function takeDueItems(items: readonly DueItem[], want: (item: DueItem) => boolean, budget: LineBudget): DueItem[] {
  const keep: DueItem[] = [];
  for (const item of items) {
    if (!want(item)) continue;
    const cost = dueLine(item).length + 1;
    if (cost > budget.allowance) continue;
    keep.push(item);
    budget.allowance -= cost;
    budget.left -= cost;
  }
  return keep;
}

function groupAllowance(group: DueGroup, left: number): number {
  return group === 'Overdue' ? Math.floor(left * OVERDUE_SHARE) : left;
}

function planGroups(groups: Map<DueGroup, DueItem[]>, view: DueView): PlannedGroup[] {
  const plans: PlannedGroup[] = [];
  for (const group of BUDGET_ORDER) {
    const items = groups.get(group) ?? [];
    if (items.length === 0) continue;
    const section = emptySection(group, items);
    const offered = listable(group, items);
    const { drop, cap } = noteFloors(offered.length, section.capped, view);
    plans.push({ group, offered, section, drop, cap });
  }
  return plans;
}

function laterOverhead(plans: readonly PlannedGroup[]): number {
  let n = 0;
  for (const p of plans) n += p.section.heading.length + 2 + p.drop + p.cap;
  return n;
}

function takeOpenLines(plan: PlannedGroup, left: number, rest: number): { kept: DueItem[]; left: number } | null {
  const heading = plan.section.heading.length + 2;
  const mine = heading + plan.drop + plan.cap;
  if (mine + rest > left) return null;
  const lineBudget = left - mine - rest;
  const open = { left: lineBudget, allowance: Math.min(groupAllowance(plan.group, left) - heading, lineBudget) };
  const kept = takeDueItems(plan.offered, (i) => !isSubmitted(i), open);
  const openN = plan.offered.filter((i) => !isSubmitted(i)).length;
  const release = kept.length === openN ? plan.drop : 0;
  return { kept, left: open.left + rest + release };
}

function takeDoneLines(plan: PlannedGroup, kept: DueItem[], left: number): number {
  const openN = plan.offered.filter((i) => !isSubmitted(i)).length;
  const hold = kept.length < openN ? 0 : plan.drop;
  const done = { left: left - hold, allowance: left - hold };
  const shown = new Set([...takeDueItems(plan.offered, isSubmitted, done), ...kept]);
  plan.section.lines = plan.offered.filter((i) => shown.has(i)).map(dueLine);
  plan.section.dropped = plan.offered.length - plan.section.lines.length;
  return done.left + (plan.section.dropped === 0 ? hold : 0);
}

/** Open lines first in BUDGET_ORDER (overdue share unchanged); submitted lines take what remains. */
function fitSections(groups: Map<DueGroup, DueItem[]>, budget: number, view: DueView): Map<DueGroup, Section> {
  const plans = planGroups(groups, view);
  const kept = new Map<DueGroup, DueItem[]>();
  const out = new Map<DueGroup, Section>();
  let left = budget;
  for (const [i, plan] of plans.entries()) {
    const taken = takeOpenLines(plan, left, laterOverhead(plans.slice(i + 1)));
    if (!taken) continue;
    kept.set(plan.group, taken.kept);
    left = taken.left;
    out.set(plan.group, plan.section);
  }
  for (const plan of plans) {
    if (!out.has(plan.group)) continue;
    left = takeDoneLines(plan, kept.get(plan.group) ?? [], left);
  }
  return out;
}

const closedName = (i: DueItem) => `${oneLine(i.name, 40)} (${oneLine(i.courseName, 30)})`;

/** Closed items; ones marked not mine (listed only with include_hidden) are named apart, tagged, and not counted. */
function closedSummary(closed: DueItem[], notMine: DueItem[]): string {
  const parts: string[] = [];
  if (closed.length > 0) {
    parts.push(`${plural(closed.length, 'closed item')} no longer accepted: ${closed.map(closedName).join(', ')}`);
  }
  if (notMine.length > 0) parts.push(`closed, [marked not mine]: ${notMine.map(closedName).join(', ')}`);
  return clip(parts.join('; '), 400);
}

/** Calendar items of enrolled courses outside the scope that are still open: upcoming ones first, then overdue. */
function otherCourseItems(list: DueList): DueItem[] {
  const open = list.otherCourses.filter((i) => !i.closed && !isSubmitted(i));
  return [...open.filter((i) => !i.overdue), ...open.filter((i) => i.overdue)];
}

function dueFooter(list: DueList): string[] {
  const { scope, sweep } = list;
  const otherCount = otherCourseItems(list).length;
  const lines = [
    scope.mode === 'auto'
      ? `Using suggested courses (${scope.courseIds.length}); not confirmed by the user yet. Ask which courses they attend, then confirm with set_my_courses.`
      : `Your courses: ${scope.courseIds.length}.`,
  ];
  if (sweep.checked > 0 || sweep.stale > 0) {
    const stale =
      sweep.stale > 0 ? `, ${plural(sweep.stale, 'course')} not refreshed yet (course-page tasks may be missing)` : '';
    const at = sweep.checkedAt ? `, last check ${fmt(sweep.checkedAt)}` : '';
    lines.push(`Course pages checked: ${sweep.checked}${stale}${at}.`);
  }
  if (list.statusesAt) {
    lines.push(`Statuses as of ${list.statusesAt.slice(11, 16)} (reused up to 10 min; refresh=true reads them again).`);
  }
  if (otherCount > 0) {
    lines.push(
      `${plural(otherCount, 'calendar deadline')} in enrolled courses outside your selection ${otherCount === 1 ? 'is' : 'are'} listed under "Other enrolled courses"; if one of those courses matters, add it with set_my_courses.`,
    );
  }
  if (scope.otherCount > 0) {
    lines.push(
      `${plural(scope.otherCount, 'other enrolled course')} not included (pass course_id to look at one; list_courses with scope "all" shows them).`,
    );
  }
  return lines;
}

/** Final group: calendar items of enrolled courses outside the scope (never dropped, but at most a few lines). */
function otherCoursesSection(list: DueList): string[] {
  const items = otherCourseItems(list);
  if (items.length === 0) return [];
  const shown = items.slice(0, MAX_OTHER_COURSE_LINES).map(dueLine);
  const more = items.length - shown.length;
  return ['', `## Other enrolled courses (${items.length})`, ...shown, ...(more > 0 ? [`… ${more} more`] : [])];
}

function filterNote({ kinds, includeSubmitted }: DueView): string[] {
  const parts: string[] = [];
  if (kinds && kinds.length > 0) parts.push(`only kinds: ${kinds.join(', ')}`);
  if (includeSubmitted === false) parts.push('submitted items hidden');
  return parts.length > 0 ? [`Filtered: ${parts.join('; ')}.`] : [];
}

function hiddenNote(hidden: number | undefined): string[] {
  if (!hidden) return [];
  const are = hidden === 1 ? 'is' : 'are';
  return [`${plural(hidden, 'item')} marked not mine ${are} hidden (include_hidden=true lists them).`];
}

function sectionLines(sections: Map<DueGroup, Section>, view: DueView): string[] {
  const body: string[] = [];
  for (const g of DISPLAY_ORDER) {
    const s = sections.get(g);
    if (!s) continue;
    body.push('', s.heading, ...s.lines);
    if (s.dropped > 0) body.push(droppedNote(s.dropped));
    if (s.capped > 0) body.push(undatedMore(s.capped, view));
  }
  return body;
}

function outstandingLine(list: DueList, outstanding: number, window: string): string {
  if (outstanding > 0) return `${plural(outstanding, 'item')} between ${window}:`;
  const where = otherCourseItems(list).length > 0 ? 'in your courses ' : '';
  return `Nothing outstanding ${where}between ${window}.`;
}

/** Head, other-courses block and footer shared by the date and course renderers. */
export function dueLayout(list: DueList, view: DueView) {
  const outstanding = list.items.filter((i) => !isSubmitted(i) && i.mark !== 'not_mine').length;
  const window = `${list.windowFrom.slice(0, 10)} and ${list.windowTo.slice(0, 10)}`;
  const closedAll = list.items.filter((i) => i.closed && !isSubmitted(i));
  const closed = closedAll.filter((i) => i.mark !== 'not_mine');
  const closedNotMine = closedAll.filter((i) => i.mark === 'not_mine'); // only present with include_hidden
  const notes: string[] = [];
  if (list.truncated) notes.push('(More events exist than could be loaded; narrow with course_id or days_ahead.)');
  notes.push(...dueFooter(list));
  return {
    head: [
      'Assignments & deadlines. Times are JST; a deadline at 00:00 is shown as the previous day 24:00.',
      ...filterNote(view),
      ...hiddenNote(view.hidden),
      outstandingLine(list, outstanding, window),
    ],
    other: otherCoursesSection(list),
    notes,
    tail: closedAll.length > 0 ? [closedSummary(closed, closedNotMine)] : [],
  };
}

export function renderDueList(list: DueList, view: DueView = {}): string {
  const layout = dueLayout(list, view);
  const listed = list.items.filter((i) => !i.closed || isSubmitted(i));
  const now = Date.parse(list.generatedAt);
  const groups = new Map<DueGroup, DueItem[]>();
  for (const item of listed) {
    const g = dueGroup(item, now);
    groups.set(g, [...(groups.get(g) ?? []), item]);
  }
  const reserved = [...layout.head, ...layout.notes, ...layout.tail, ...layout.other].join('\n').length + 160;
  const sections = fitSections(groups, MAX_TEXT_CHARS - reserved, view);
  const body = sectionLines(sections, view);
  return hardCap([...layout.head, ...body, ...layout.other, ...layout.notes, ...layout.tail].join('\n'));
}
