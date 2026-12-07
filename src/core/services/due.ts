/** "What is due": calendar action events merged per activity into DueItems. */

import type { MoodleApi, ServiceContext } from '../context';
import { MoodleError } from '../errors';
import { decodeEntities } from '../html';
import { isMidnight, isoJst, nowSec, toMs } from '../time';
import type { DueItem, DueKind, DueList } from '../types';
import { withKey } from './due-key';
import { applyDueMarks, loadDueMarks } from './due-marks';
import { type CourseScope, resolveScope } from './scope';
import { scopeIncluding } from './scope-refresh';
import { attachSubmissions } from './submission';
import { oldestStoredStatus } from './submission/status-cache';
import type { WebStatusMode } from './submission/web-status';
import { collectSweepItems } from './sweep';
import { optionalPositiveInt } from './validate';

const GLOBAL_FN = 'core_calendar_get_action_events_by_timesort';
const BY_COURSE_FN = 'core_calendar_get_action_events_by_course';
const PAGE_SIZE = 50; // Moodle accepts 1..50
const MAX_PAGES = 4;
const DAY = 86_400;

export interface RawActionEvent {
  id?: number;
  name?: string;
  activityname?: string;
  eventtype?: string;
  modulename?: string;
  instance?: number;
  timesort?: number;
  timestart?: number;
  url?: string;
  course?: { id?: number; fullname?: string } | null;
  action?: { name?: string; url?: string; actionable?: boolean } | null;
}

interface RawEventsResponse {
  events?: RawActionEvent[];
  firstid?: number;
  lastid?: number;
}

const KIND_BY_MODULE: Record<string, DueKind> = {
  assign: 'assign',
  quiz: 'quiz',
  questionnaire: 'questionnaire',
  lesson: 'lesson',
  workshop: 'workshop',
  forum: 'forum',
  hsuforum: 'forum',
};

export function dueKind(modulename: string | null | undefined): DueKind {
  return (modulename && KIND_BY_MODULE[modulename]) || 'other';
}

/** cmid from `.../mod/<name>/view.php?id=<cmid>`; null for non-module URLs (calendar, course...). */
export function parseCmid(...urls: Array<string | null | undefined>): number | null {
  for (const u of urls) {
    if (!u?.includes('/mod/')) continue;
    const m = /[?&]id=(\d+)/.exec(u);
    if (m?.[1]) return Number(m[1]);
  }
  return null;
}

/** On Waseda the event `instance` equals the cmid, so it backs up URLs that are not /mod/ links. */
function eventCmid(ev: RawActionEvent): number | null {
  return parseCmid(ev.url, ev.action?.url) ?? (ev.modulename && ev.instance ? ev.instance : null);
}

const eventTime = (ev: RawActionEvent) => ev.timesort || ev.timestart || 0;
const isDueType = (ev: RawActionEvent) => ev.eventtype === 'due' || ev.eventtype === 'close';
const isOpenType = (ev: RawActionEvent) => ev.eventtype === 'open';

function earliest(evs: RawActionEvent[]): RawActionEvent | undefined {
  let best: RawActionEvent | undefined;
  for (const ev of evs) if (!best || eventTime(ev) < eventTime(best)) best = ev;
  return best;
}

interface Row {
  sort: number;
  item: DueItem;
}

const iso = (ts: number | null) => (ts === null ? null : isoJst(ts * 1000));

function activityName(evs: RawActionEvent[]): string {
  return decodeEntities(evs.find((e) => e.activityname)?.activityname ?? evs.find((e) => e.name)?.name ?? '');
}

/** Event URL / action label: from the primary event, else the first event that has one. */
function eventUrl(primary: RawActionEvent, evs: RawActionEvent[]): string {
  return primary.url || primary.action?.url || evs.find((e) => e.url)?.url || '';
}

function actionLabel(primary: RawActionEvent, evs: RawActionEvent[]): string | null {
  return primary.action?.name || evs.find((e) => e.action?.name)?.action?.name || null;
}

/** One DueItem from all events of an activity: open -> opensAt, due/close -> dueAt (other types only as a fallback). */
function buildRow(evs: RawActionEvent[], now: number): Row | null {
  const opens = earliest(evs.filter(isOpenType));
  const due = earliest(evs.filter(isDueType));
  const deadline = due ?? earliest(evs.filter((e) => !isOpenType(e) && !isDueType(e)));
  const first = evs[0];
  if (!first || (!deadline && !opens)) return null;

  const primary = due ?? first;
  const dueTs = deadline ? eventTime(deadline) : null;
  const opensTs = opens ? eventTime(opens) : null;
  const overdue = dueTs !== null && dueTs < now;
  return {
    sort: dueTs ?? opensTs ?? 0,
    item: withKey({
      kind: dueKind(first.modulename),
      courseId: Number(first.course?.id ?? 0),
      courseName: decodeEntities(first.course?.fullname ?? ''),
      cmid: evs.map(eventCmid).find((c) => c !== null) ?? null,
      name: activityName(evs),
      opensAt: iso(opensTs),
      dueAt: iso(dueTs),
      midnightDue: dueTs !== null && isMidnight(dueTs),
      overdue,
      closed: overdue && primary.action?.actionable === false,
      notOpenYet: opensTs !== null && opensTs > now,
      url: eventUrl(primary, evs),
      action: actionLabel(primary, evs),
      source: 'calendar',
      evidence: null,
      sourceUrl: null,
      isNew: false,
      submission: null,
      mark: null,
    }),
  };
}

/**
 * Merges events per (modulename, instance); events without a module stay separate.
 * Sorted by (dueAt ?? opensAt) ascending. Pure: `now` is unix seconds.
 */
export function mergeDueEvents(events: RawActionEvent[], now: number): DueItem[] {
  const groups = new Map<string, RawActionEvent[]>();
  for (const ev of events) {
    if (!eventTime(ev)) continue;
    const key = ev.modulename && ev.instance ? `${ev.modulename}:${ev.instance}` : `event:${ev.id ?? groups.size}`;
    const group = groups.get(key);
    if (group) group.push(ev);
    else groups.set(key, [ev]);
  }
  const rows: Row[] = [];
  for (const evs of groups.values()) {
    const row = buildRow(evs, now);
    if (row) rows.push(row);
  }
  rows.sort((a, b) => a.sort - b.sort || a.item.name.localeCompare(b.item.name));
  return rows.map((r) => r.item);
}

const clamp = (v: number | undefined, lo: number, hi: number, dflt: number) =>
  Math.min(hi, Math.max(lo, Number.isFinite(v) ? Math.trunc(v as number) : dflt));

type PageFetcher = (after: number) => Promise<RawEventsResponse>;

/** Per-course feed when asked for one course; if Moodle refuses it, the global feed (filtered by the caller). */
function pageFetcher(api: MoodleApi, win: { from: number; to: number }, courseId: number | undefined): PageFetcher {
  let byCourse = courseId !== undefined;
  const cursor = (after: number) => (after ? { aftereventid: after } : {});
  return async (after) => {
    if (byCourse) {
      try {
        return await api.call<RawEventsResponse>(BY_COURSE_FN, {
          courseid: courseId,
          timesortfrom: win.from,
          timesortto: win.to,
          limitnum: PAGE_SIZE,
          ...cursor(after),
        });
      } catch (e) {
        if (!(e instanceof MoodleError)) throw e;
        byCourse = false;
      }
    }
    return api.call<RawEventsResponse>(GLOBAL_FN, {
      timesortfrom: win.from,
      timesortto: win.to,
      limitnum: PAGE_SIZE,
      limittononsuspendedevents: 1,
      ...cursor(after),
    });
  };
}

/** Cursor for the next page, or null when this one was the last. */
function nextCursor(res: RawEventsResponse, batch: RawActionEvent[], after: number): number | null {
  if (batch.length < PAGE_SIZE) return null;
  const last = res.lastid ?? batch[batch.length - 1]?.id ?? 0;
  return last && last !== after ? last : null;
}

async function collectEvents(fetchPage: PageFetcher): Promise<{ events: RawActionEvent[]; truncated: boolean }> {
  const seen = new Set<number>();
  const events: RawActionEvent[] = [];
  let truncated = false;
  let after = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetchPage(after);
    const batch = res?.events ?? [];
    for (const ev of batch) {
      if (ev.id !== undefined && seen.has(ev.id)) continue;
      if (ev.id !== undefined) seen.add(ev.id);
      events.push(ev);
    }
    const next = nextCursor(res, batch, after);
    if (next === null) break;
    after = next;
    truncated = page === MAX_PAGES - 1;
  }
  return { events, truncated };
}

/** (dueAt ?? opensAt) ascending; items without any date go last. Stable, so calendar order survives ties. */
function byDate(a: DueItem, b: DueItem): number {
  const key = (i: DueItem) => {
    const at = i.dueAt ?? i.opensAt;
    return at === null ? Number.POSITIVE_INFINITY : toMs(at);
  };
  const [ka, kb] = [key(a), key(b)];
  if (ka === kb) return 0;
  return ka < kb ? -1 : 1;
}

interface DueOptions {
  daysAhead?: number;
  overdueDays?: number;
  courseId?: number;
  /** Only these kinds (empty / undefined = all). Applied before the progress look-up, which then checks fewer items. */
  kinds?: readonly DueKind[];
  /** false drops items the user already handed in or marked done (default true: they are listed apart). */
  includeSubmitted?: boolean;
  /** 'cached': the sweep reads the stored course snapshots and refreshes none (calendar feed; the cron keeps them). */
  sweep?: 'live' | 'cached';
  /** Distinct activities whose submission state is looked up (nearest deadline first). Default 40. */
  maxSubmissionChecks?: number;
  /** On the web channel, where every status read is a page: 'light' reads only a few (submission/web-status). */
  webStatus?: WebStatusMode;
  /** Read every submission status live (default: a status read in the last 10 minutes is reused, status-cache.ts). */
  refresh?: boolean;
}

function kindFilter(kinds: readonly DueKind[] | undefined): (i: DueItem) => boolean {
  if (!kinds || kinds.length === 0) return () => true;
  const wanted = new Set<DueKind>(kinds);
  return (i) => wanted.has(i.kind);
}

const notSubmitted = (i: DueItem) => i.submission?.status !== 'submitted';

/**
 * The scope with cached syllabus terms only. An explicit course a stored course list does not know yet (enrolled since
 * the copy was taken) reads the list live once, so its sweep is not skipped (the options stay those set here).
 */
async function dueScope(ctx: ServiceContext, courseId: number | undefined): Promise<CourseScope> {
  const scope = await resolveScope(ctx, { syllabusLookup: false });
  return courseId === undefined ? scope : scopeIncluding(ctx, [courseId]);
}

export async function getDueItems(ctx: ServiceContext, opts: DueOptions = {}): Promise<DueList> {
  const courseId = optionalPositiveInt(opts.courseId, 'course_id');
  const now = nowSec();
  const from = now - clamp(opts.overdueDays, 0, 60, 14) * DAY;
  const to = now + clamp(opts.daysAhead, 1, 120, 14) * DAY;
  const api = await ctx.moodle();

  const marks = loadDueMarks(ctx); // the user's manual marks: one store read, applied after the statuses
  // the scope is resolved while the calendar pages are read; the due list uses cached syllabus terms only (they just
  // shape the course suggestion): the public syllabus site can hang, and its fetches would share the invocation's
  // subrequest cap with the Moodle reads
  const [{ events, truncated }, scope] = await Promise.all([
    collectEvents(pageFetcher(api, { from, to }, courseId)),
    dueScope(ctx, courseId),
  ]);
  const scoped = courseId === undefined ? events : events.filter((e) => e.course?.id === courseId);
  // the calendar is authoritative: items of courses outside the scope are listed apart, never dropped
  const merged = mergeDueEvents(scoped, now);
  const inScope = (i: DueItem) => courseId !== undefined || scope.mine.has(i.courseId);
  const calendar = merged.filter(inScope);
  const otherCourses = merged.filter((i) => !inScope(i));

  // an explicit course bypasses the scope, for the sweep too; it must not replace the remembered scope
  const sweepScope = courseId === undefined ? scope : { ...scope, mine: new Set([courseId]) };
  const sweep = await collectSweepItems(ctx, sweepScope, calendar, {
    fromMs: from * 1000,
    toMs: to * 1000,
    rememberScope: courseId === undefined,
    cachedOnly: opts.sweep === 'cached',
  });

  // the user's own progress (submitted / draft / in progress): one batched look-up for every listed item
  const wanted = kindFilter(opts.kinds);
  const listed = [...sweep.calendar, ...sweep.items].filter(wanted);
  const others = otherCourses.filter(wanted);
  const statuses = await attachSubmissions(ctx, [...listed, ...others], {
    maxSubmissionChecks: opts.maxSubmissionChecks,
    webStatus: opts.webStatus,
    stored: { refresh: opts.refresh === true },
  });
  const statusesAt = oldestStoredStatus(ctx, statuses);
  // "done" counts as submitted (so include_submitted=false drops it too); "not mine" stays, flagged: each surface
  // decides whether to list it (the console shows it to undo, the MCP tool and the feed hide it)
  const checked = applyDueMarks(statuses, await marks);
  const keep = opts.includeSubmitted === false ? notSubmitted : () => true;

  return {
    generatedAt: isoJst(now * 1000),
    windowFrom: isoJst(from * 1000),
    windowTo: isoJst(to * 1000),
    // sweep.calendar = calendar + dates found in module text
    items: checked.slice(0, listed.length).filter(keep).sort(byDate),
    scope: {
      mode: scope.mode,
      courseIds: [...scope.mine],
      otherCount: scope.courses.filter((c) => !scope.mine.has(c.id)).length,
    },
    otherCourses: checked.slice(listed.length).filter(keep),
    sweep: sweep.stats,
    truncated,
    ...(statusesAt === null ? {} : { statusesAt: isoJst(statusesAt) }),
  };
}
