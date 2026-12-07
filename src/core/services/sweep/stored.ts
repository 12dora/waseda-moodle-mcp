/**
 * The stored course snapshots as a source for one-object tools, so they skip Moodle lookups:
 *   - findStoredModule: where a cmid lives (course, kind, name) — get_activity;
 *   - storedOutline: a course outline, the same as the live read shows — get_course, kept current by refreshSnapshots'
 *     own rule.
 * A miss (no row, a row past its refresh rule, an unknown or hidden module, a snapshot that cannot hold the outline, a
 * failing store) is null: the caller reads Moodle live as before. Never more than the one shared snapshot read.
 */

import type { CourseSnapshotRow, ServiceContext } from '../../context';
import { BudgetExceeded, MoodleError, MoodleUnavailable, WmmError } from '../../errors';
import { nowMs } from '../../time';
import type { Course, IsoJst, Section } from '../../types';
import { type RefreshResult, refreshSnapshots, rowIsFresh, snapshotRowsOf } from './refresh';
import { moduleSummaryOf } from './search';
import { type CourseSnapshot, parseSnapshot, type SnapModule, type SnapSection } from './snapshot';

interface StoredModule {
  courseId: number;
  module: SnapModule;
}

const MODNAME = /^[a-z][a-z0-9_]*$/;

async function storedRows(ctx: ServiceContext): Promise<CourseSnapshotRow[] | null> {
  try {
    return await snapshotRowsOf(ctx);
  } catch {
    return null; // an optimisation only: a failing store is a miss
  }
}

/**
 * The visible module `cmid` in the user's stored snapshots, from a row the refresh rule leaves alone now (checked
 * ≤ 30 min, fully fetched ≤ 36 h ago); null = miss.
 */
export async function findStoredModule(ctx: ServiceContext, cmid: number): Promise<StoredModule | null> {
  if (!Number.isSafeInteger(cmid) || cmid <= 0) return null;
  const rows = await storedRows(ctx);
  if (!rows) return null;
  const now = nowMs();
  const needle = new RegExp(`"c":${cmid}[,}]`); // parse only the row that can hold it
  for (const row of rows) {
    if (!rowIsFresh(row, now) || !needle.test(row.json)) continue;
    const snap = parseSnapshot(row.json);
    const module = snap?.s.flatMap((s) => s.m).find((m) => m.c === cmid);
    if (!module) continue;
    if (module.v === 0 || !MODNAME.test(module.t)) return null; // hidden or odd: Moodle decides
    return { courseId: row.courseId, module };
  }
  return null;
}

/** 4 calls: the change check, then the completion sync (web: the course page) or a full fetch (web: state + page). */
const OUTLINE_REFRESH = { maxCalls: 4, maxFull: 1, rememberScope: false } as const;

const sectionOf = (s: SnapSection): Section => ({
  id: s.i,
  number: s.k,
  name: s.n,
  summary: s.y ?? '',
  modules: s.m.map(moduleSummaryOf),
});

/** Errors that must reach the caller (reconnect, busy session, rate limit); anything else turns into a miss. */
const passes = (e: unknown) =>
  e instanceof WmmError && !(e instanceof MoodleError || e instanceof MoodleUnavailable || e instanceof BudgetExceeded);

function storedSnapshot(rows: CourseSnapshotRow[], courseId: number): CourseSnapshot | null {
  const row = rows.find((r) => r.courseId === courseId);
  return row ? parseSnapshot(row.json) : null;
}

/**
 * The course's outline from its snapshot, brought up to date by the refresh rule first (fresh: no request; checked
 * > 30 min ago: one core_course_get_updates_since; missing, aged or changed: one full fetch, which is what a live
 * outline costs). A snapshot stored before outlines were kept is refetched once; one marked `o: 0` (the course has
 * something it cannot hold) is neither refreshed nor served. Moodle refusing or being unreachable is thrown as the live
 * read would throw it (no second attempt). null = read the outline live (store trouble, `o: 0`, out of budget).
 */
export async function storedOutline(
  ctx: ServiceContext,
  course: Course,
): Promise<{ sections: Section[]; asOf: IsoJst } | null> {
  const rows = await storedRows(ctx);
  if (!rows) return null;
  const before = storedSnapshot(rows, course.id);
  if (before?.o === 0) return null;
  // a snapshot from before outlines were kept: refetched whatever its age (-1 also beats a same-ms fetch time)
  const refetch = before !== null && before.o === undefined;
  const failures: unknown[] = [];
  let r: RefreshResult;
  try {
    r = await refreshSnapshots(ctx, [course], { ...OUTLINE_REFRESH, failures, ...(refetch ? { maxAgeMs: -1 } : {}) });
  } catch (e) {
    if (passes(e)) throw e;
    console.error('stored outline failed');
    return null;
  }
  const snap = r.snapshots.get(course.id);
  if (r.stats.checked === 1 && r.stats.checkedAt && snap && snap.o === 1) {
    return { sections: snap.s.map(sectionOf), asOf: r.stats.checkedAt };
  }
  if (failures.length > 0) throw failures[0]; // what the live read would report, without asking Moodle again
  return null;
}
