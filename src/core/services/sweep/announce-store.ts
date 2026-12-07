/**
 * Stored announcement mentions (migration 0021): get_due_items no longer reads news forum pages while a course's copy
 * is fresh. Freshness: a copy answers for ANNOUNCE_MAX_AGE_MS (2 h); the scheduled sweep re-reads a forum only when
 * its snapshot shows a change since the copy, or once per 24 h (cronShouldRead); a live read stores what it read.
 * Miss (no copy, older than 2 h, no store support, a failing D1 read): the course is read live as before (same call budget, oldest copies first); a course the live read
 * does not reach keeps its older copy (up to the 2-day purge) rather than nothing. Cached-only listings (the console
 * and the calendar feed) read nothing and use the copies at most CACHED_MAX_AGE_MS (24 h) old.
 * The scheduled sweep never changes Moodle state: it reads discussion subjects only (no first posts, whose read call
 * marks them read); deadlines a live read found in the first posts of discussions still listed are kept.
 */

import type { MoodleApi, ServiceContext } from '../../context';
import type { StoredAnnouncements, StoredMention } from '../../due-cache-store';
import { BudgetExceeded } from '../../errors';
import { settleChannel } from '../../moodle/web/channel';
import { nowMs } from '../../time';
import type { Course, DueItem } from '../../types';
import {
  ANNOUNCE_CALLS,
  type CourseRead,
  mentionCurrent,
  mentionItems,
  readAnnouncements,
  WEB_CALLS_PER_FORUM,
} from './announcements';
import type { CourseSnapshot, SnapModule } from './snapshot';

/** How long a stored copy answers get_due_items. */
export const ANNOUNCE_MAX_AGE_MS = 2 * 3_600_000;
/** Cached-only listings (console, feed) use copies up to this age. */
const CACHED_MAX_AGE_MS = 24 * 3_600_000;
/**
 * The scheduled sweep reads a forum whose snapshot shows no change since the copy at most this often: each read GETs
 * the forum's view page, which Moodle logs as the student viewing it.
 */
const CRON_UNCHANGED_MS = 24 * 3_600_000;
/** Moodle calls one user's scheduled announcement read may use: up to 4 forums located from the snapshots. */
export const CRON_ANNOUNCE_CALLS = 4 * WEB_CALLS_PER_FORUM;

/** Every stored copy of the user (one D1 read); a failure reads as none (the courses are read live then). */
async function storedCopies(ctx: ServiceContext): Promise<Map<number, StoredAnnouncements>> {
  try {
    const rows = (await ctx.store.getAnnouncements?.(ctx.user.id, 0)) ?? [];
    return new Map(rows.map((r) => [r.courseId, r]));
  } catch (e) {
    if (e instanceof BudgetExceeded) throw e;
    console.error('[waseda-moodle] stored announcements read failed:', e instanceof Error ? e.name : typeof e);
    return new Map();
  }
}

const rowsOf = (read: ReadonlyMap<number, CourseRead>, at: number): StoredAnnouncements[] =>
  [...read].map(([courseId, r]) => ({ courseId, mentions: r.mentions, readAt: at }));

const mentionKey = (m: StoredMention) => `${m.url}|${m.dueMs}`;

/**
 * A subjects-only (web cron) read merged into the stored copy: the deadlines a live read found in the first posts of
 * discussions the list still shows are kept (the cron cannot see them) while a fresh read would still report them
 * (discussion ≤ 14 days old, deadline not more than a day past), plus whatever the subjects name. The web service
 * reads the bodies too, so its read replaces the copy (rowsOf).
 */
function mergedRows(
  read: ReadonlyMap<number, CourseRead>,
  copies: ReadonlyMap<number, StoredAnnouncements>,
  at: number,
): StoredAnnouncements[] {
  return [...read].map(([courseId, r]) => {
    const found = new Set(r.mentions.map(mentionKey));
    const kept = (copies.get(courseId)?.mentions ?? []).filter(
      (m) => r.listed.has(m.url) && mentionCurrent(m, at) && !found.has(mentionKey(m)),
    );
    return { courseId, mentions: [...r.mentions, ...kept], readAt: at };
  });
}

const ageOf = (copy: StoredAnnouncements | undefined, now: number): number =>
  copy ? now - copy.readAt : Number.POSITIVE_INFINITY;

function youngerThan(
  copies: ReadonlyMap<number, StoredAnnouncements>,
  now: number,
  maxAgeMs: number,
): Map<number, StoredAnnouncements> {
  return new Map([...copies].filter(([, c]) => ageOf(c, now) <= maxAgeMs));
}

const readTimes = (copies: ReadonlyMap<number, StoredAnnouncements>) =>
  new Map([...copies].map(([id, c]) => [id, c.readAt]));

/** Reads the stale courses live (oldest copies first, within ANNOUNCE_CALLS); stores what it read after the response. */
async function liveRead(
  ctx: ServiceContext,
  stale: readonly Course[],
  copies: ReadonlyMap<number, StoredAnnouncements>,
  now: number,
): Promise<ReadonlyMap<number, CourseRead>> {
  const api = await ctx.moodle();
  const read = await readAnnouncements(api, stale, { now, maxCalls: ANNOUNCE_CALLS, readAt: readTimes(copies) });
  const put = ctx.store.putAnnouncements?.bind(ctx.store);
  // a store that throws before returning its promise must not fail the listing either
  if (read.size > 0 && put) {
    ctx.defer(
      Promise.resolve()
        .then(() => put(ctx.user.id, rowsOf(read, now)))
        .catch(() => undefined),
    );
  }
  return read;
}

/**
 * Announcement items of the scope courses for a due listing: stored copies at most 2 h old, the other courses read
 * live (`live`; a course the read does not reach uses its older copy). `live: false` reads nothing and uses copies
 * at most 24 h old.
 * D1: one read, plus one deferred write when something was read live.
 */
export async function dueAnnouncements(
  ctx: ServiceContext,
  courses: readonly Course[],
  opts: { now: number; live: boolean },
): Promise<DueItem[]> {
  if (courses.length === 0) return [];
  const stored = await storedCopies(ctx);
  // cached-only: nothing read, copies up to 24 h; live: every copy (an older one stands in for a course not reached)
  const copies = opts.live ? stored : youngerThan(stored, opts.now, CACHED_MAX_AGE_MS);
  const stale = opts.live ? courses.filter((c) => ageOf(copies.get(c.id), opts.now) > ANNOUNCE_MAX_AGE_MS) : [];
  const read: ReadonlyMap<number, CourseRead> =
    stale.length > 0 ? await liveRead(ctx, stale, copies, opts.now) : new Map();
  return courses.flatMap((c) => {
    const mentions = read.get(c.id)?.mentions ?? copies.get(c.id)?.mentions;
    return mentions ? mentionItems(c, mentions, opts.now) : [];
  });
}

/** The course's announcement forum candidate in its stored snapshot: its first visible section-0 forum. */
function newsModule(snap: CourseSnapshot): SnapModule | null {
  return snap.s.find((s) => s.k === 0)?.m.find((m) => m.t === 'forum' && m.v !== 0) ?? null;
}

/**
 * Whether the cron reads a course: never read (no copy), the copy is 24 h old, or the snapshot noticed a change of the
 * forum module after the copy (`a`, from core_course_get_updates_since / the snapshot diff) or the forum is new (`s`). Unchanged forums are not
 * read again within 24 h, so the background view-page reads stay rare in the teacher's logs.
 */
function cronShouldRead(copy: StoredAnnouncements | undefined, module: SnapModule | null, now: number): boolean {
  if (!copy || now - copy.readAt >= CRON_UNCHANGED_MS) return true;
  // `a`: last noticed update; `s`: first seen (a forum added since a copy that found none)
  return Math.max(module?.a ?? 0, module?.s ?? 0) > copy.readAt;
}

/**
 * The scheduled sweep's part: reads the announcements of the courses cronShouldRead picks (never read, copy 24 h old,
 * or the forum changed since the copy; oldest copies first, at most 4 forums within `maxCalls`) and stores them
 * (awaited). Unchanged forums are never read. On the web channel the forums are
 * located from the stored snapshots (courses without one wait for a later run), so no course structure is read, and
 * only discussion subjects are read (no read-marking first-post call).
 * D1: one read, plus one write when something was read. Usage and tool calls are not recorded here.
 */
export async function sweepAnnouncements(
  ctx: ServiceContext,
  courses: readonly Course[],
  opts: { snapshots: ReadonlyMap<number, CourseSnapshot>; maxCalls: number },
): Promise<void> {
  if (courses.length === 0 || opts.maxCalls < WEB_CALLS_PER_FORUM) return;
  const now = nowMs();
  const copies = await storedCopies(ctx);
  const moduleOf = (c: Course) => {
    const snap = opts.snapshots.get(c.id);
    return snap ? newsModule(snap) : null;
  };
  const due = courses.filter((c) => cronShouldRead(copies.get(c.id), moduleOf(c), now));
  if (due.length === 0) return;
  const api = await ctx.moodle();
  const maxCalls = await settledCalls(api, opts.maxCalls);
  if (maxCalls < WEB_CALLS_PER_FORUM) return;
  // web: forums located from the snapshots only (courses without one wait for a later run)
  const newsCmids =
    api.channel === 'web'
      ? new Map(due.flatMap((c) => (opts.snapshots.has(c.id) ? [[c.id, moduleOf(c)?.c ?? null] as const] : [])))
      : undefined;
  const targets = newsCmids ? due.filter((c) => newsCmids.has(c.id)) : due;
  const read = await readAnnouncements(api, targets, {
    now,
    maxCalls,
    readAt: readTimes(copies),
    newsCmids,
    messages: false, // never mark posts read in the background
  });
  if (read.size === 0) return;
  await storeCronRead(ctx, api.channel === 'web' ? mergedRows(read, copies, now) : rowsOf(read, now));
}

/**
 * A client still predicting the web service settles first: a fallback must take the snapshot-guided web path. Returns
 * what is left of `maxCalls` after the settle calls (1, or 2–3 when it falls back).
 */
async function settledCalls(api: MoodleApi, maxCalls: number): Promise<number> {
  const before = api.callsMade;
  if (api.channel === 'ws' && before === 0) await settleChannel(api);
  return maxCalls - (api.callsMade - before);
}

/** The cron's write (awaited): web reads merged into the copies (mergedRows), web-service reads replacing them. */
async function storeCronRead(ctx: ServiceContext, rows: StoredAnnouncements[]): Promise<void> {
  try {
    await ctx.store.putAnnouncements?.(ctx.user.id, rows);
  } catch (e) {
    if (e instanceof BudgetExceeded) throw e;
    console.error('[waseda-moodle] stored announcements write failed:', e instanceof Error ? e.name : typeof e);
  }
}
