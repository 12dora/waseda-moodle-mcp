/** Manual marks on due items (done / not for me): which actions a row offers, its tags, and the optimistic update. */

import { countDue } from '../../../src/core/services/due-groups';
import type { CourseOverview, DueItem, DueList, DueMarkState } from '../api/types';
import { isSubmitted, visibleItems } from './due';

/** What a row can do: set a mark, or take it away. */
export type MarkAction = 'done' | 'not_mine' | 'clear';

/** The mark each action leaves behind. */
export function actionState(action: MarkAction): DueMarkState {
  return action === 'clear' ? null : action;
}

/**
 * Marked → only "clear". Unmarked → "not for me", plus "done" unless Moodle (or the forum check) already reports it
 * handed in.
 */
export function markActions(item: DueItem): MarkAction[] {
  if (item.mark !== null) return ['clear'];
  return isSubmitted(item) ? ['not_mine'] : ['done', 'not_mine'];
}

export type MarkTag = 'manual' | 'late';

/** Small tags next to the submitted badge: set by hand, and/or handed in after the deadline. */
export function markTags(item: DueItem): MarkTag[] {
  const tags: MarkTag[] = [];
  if (item.submission?.via === 'manual') tags.push('manual');
  if (isSubmitted(item) && item.submission?.late === true) tags.push('late');
  return tags;
}

/** The item without its manual "done": back to what was known before (unknown until the next load). */
function withoutManualDone(it: DueItem, now: number): DueItem {
  if (it.submission?.via !== 'manual') return it;
  const overdue = it.dueAt !== null && Date.parse(it.dueAt) < now;
  return { ...it, submission: null, overdue };
}

/** The item as the server will answer once `state` is stored (the next load replaces it). */
export function withMark(it: DueItem, state: DueMarkState, now: number): DueItem {
  const base = withoutManualDone(it, now);
  if (state !== 'done' || isSubmitted(base)) return { ...base, mark: state };
  const submission = {
    status: 'submitted' as const,
    via: 'manual' as const,
    canContinue: false,
    submittedAt: new Date(now).toISOString(),
    graded: false,
    note: null,
  };
  return { ...base, mark: state, overdue: false, submission };
}

/** Replaces the items with `key` by `fn(item)`; the same array when nothing changed. */
function mapItems(items: DueItem[], key: string, fn: (it: DueItem) => DueItem): DueItem[] {
  let changed = false;
  const out = items.map((it) => {
    if (it.key !== key) return it;
    const next = fn(it);
    if (next !== it) changed = true;
    return next;
  });
  return changed ? out : items;
}

/** Changes one item inside a loaded answer; returns the same object when nothing changed. */
export type ItemPatch<T> = (data: T, key: string, fn: (it: DueItem) => DueItem) => T;

/** The due answer with one item changed, in the list and in the other courses. */
export function mapDueList<T extends DueList>(list: T, key: string, fn: (it: DueItem) => DueItem): T {
  const items = mapItems(list.items, key, fn);
  const otherCourses = mapItems(list.otherCourses, key, fn);
  return items === list.items && otherCourses === list.otherCourses ? list : { ...list, items, otherCourses };
}

/** The courses overview with one item changed in every course, its counts recomputed without hidden items. */
export function mapOverview<T extends CourseOverview>(overview: T, key: string, fn: (it: DueItem) => DueItem): T {
  let changed = false;
  const courses = overview.courses.map((c) => {
    const items = mapItems(c.items, key, fn);
    if (items === c.items) return c;
    changed = true;
    return { ...c, items, counts: countDue(visibleItems(items)) };
  });
  return changed ? { ...overview, courses } : overview;
}

/** Puts every pending mark on its item (items that already carry it stay as they are); same object if none differ. */
export function applyMarks<T>(data: T, patch: ItemPatch<T>, marks: ReadonlyMap<string, DueMarkState>, now: number): T {
  let out = data;
  for (const [key, state] of marks) {
    out = patch(out, key, (it) => (it.mark === state ? it : withMark(it, state, now)));
  }
  return out;
}

/** The answer as a settled one: a stored copy still marked `stale` would be asked for again in the background. */
export function settled<T extends { stale: boolean }>(data: T): T {
  return data.stale ? { ...data, stale: false } : data;
}

/** Writes of marks in flight, and whether one of them stored a mark since the last load was asked for. */
export interface Flight {
  writes: number;
  stored: boolean;
}

/**
 * One write settled. A load follows only when it was the last one in flight, some write stored a mark, and the page is
 * still there (a page that is gone must not start a load nobody will abort).
 */
export function settleWrite(f: Flight, stored: boolean, mounted: boolean): { flight: Flight; reload: boolean } {
  const writes = f.writes - 1;
  const any = f.stored || stored;
  if (writes > 0) return { flight: { writes, stored: any }, reload: false };
  return { flight: { writes: 0, stored: false }, reload: any && mounted };
}
