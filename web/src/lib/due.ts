import type { DueItem } from '../api/types';
import { DUE_GROUPS, type DueGroup, dueGroup } from './time';

/** Due page bucket: the date groups plus 'past' for handed-in items whose deadline has passed. */
export type DuePageGroup = DueGroup | 'past';

const DUE_PAGE_GROUPS: readonly DuePageGroup[] = [...DUE_GROUPS, 'past'];

/** Handed in (drafts / open attempts still count as outstanding). */
export function isSubmitted(item: DueItem): boolean {
  return item.submission?.status === 'submitted';
}

/** Marked "not for me": left out of every list, count and badge; only the Due page's hidden list shows it. */
export function isHidden(item: DueItem): boolean {
  return item.mark === 'not_mine';
}

/** The items the user has not marked "not for me". */
export function visibleItems<T extends DueItem>(items: readonly T[]): T[] {
  return items.filter((it) => !isHidden(it));
}

/** The "not for me" items, optionally of one course. */
export function hiddenItems(items: readonly DueItem[], courseId: number | 'all' = 'all'): DueItem[] {
  return items.filter((it) => isHidden(it) && (courseId === 'all' || it.courseId === courseId));
}

/** Still to hand in and still accepted: not hidden, not submitted, not closed, and either dated or opening later. */
export function outstandingItems(items: DueItem[]): DueItem[] {
  return items.filter((it) => !isHidden(it) && !isSubmitted(it) && !it.closed && (it.dueAt !== null || it.notOpenYet));
}

/** Without a deadline: already open → 'undated'; opening later → the day it opens (never a past group). */
function undatedGroup(it: DueItem, now: number): DuePageGroup {
  if (!it.notOpenYet) return 'undated';
  const g = dueGroup(it.opensAt, { now, deadline: false });
  return g === 'overdue' ? 'undated' : g;
}

/** A submitted item is never 'overdue': once its deadline has passed it goes to 'past'. */
function pageGroup(it: DueItem, now: number): DuePageGroup {
  const submitted = isSubmitted(it);
  if (!submitted && it.overdue) return 'overdue';
  if (!it.dueAt) return undatedGroup(it, now);
  const g = dueGroup(it.dueAt, { now });
  return submitted && g === 'overdue' ? 'past' : g;
}

/**
 * Filters by course and buckets every visible item in DUE_PAGE_GROUPS order (submitted ones included, "not for me"
 * ones left out).
 */
export function groupDue(
  items: DueItem[],
  courseId: number | 'all',
  now: number,
): { groups: Array<{ group: DuePageGroup; items: DueItem[] }> } {
  const out = new Map<DuePageGroup, DueItem[]>();
  for (const it of items) {
    if (isHidden(it) || (courseId !== 'all' && it.courseId !== courseId)) continue;
    const g = pageGroup(it, now);
    const list = out.get(g);
    if (list) list.push(it);
    else out.set(g, [it]);
  }
  const groups = DUE_PAGE_GROUPS.flatMap((g) => {
    const list = out.get(g);
    return list ? [{ group: g, items: list }] : [];
  });
  return { groups };
}

/** The course filter that can be shown: a course whose items are all hidden (or gone) falls back to "all". */
export function activeCourse(courseId: number | 'all', items: readonly DueItem[]): number | 'all' {
  return courseId === 'all' || items.some((it) => !isHidden(it) && it.courseId === courseId) ? courseId : 'all';
}
