/** "My courses": which enrolled courses count by default (confirmed selection, or an automatic suggestion). */

import type { MoodleApi, ServiceContext } from '../context';
import { InvalidInput } from '../errors';
import { decodeEntities } from '../html';
import { fromTs, nowMs, nowSec } from '../time';
import type { Course, UserSettings } from '../types';
import {
  enrolledRaw,
  forgetCourseList,
  LIST_MAX_AGE_MS,
  type RawCourse,
  refreshCourseList,
  scopeInputs,
} from './course-list';
import { lookupTerms, termFit } from './syllabus';
import { requirePositiveInt } from './validate';

const EVENTS_FN = 'core_calendar_get_action_events_by_timesort';
const DAY_MS = 86_400_000;
const RECENT_ACCESS_MS = 21 * DAY_MS;
const EVENTS_HORIZON_SEC = 30 * 86_400;
const EVENTS_PAGE_SIZE = 50; // Moodle accepts 1..50
const EVENTS_MAX_PAGES = 2; // up to 100 events: more than that in 30 days is a signal for everything anyway

export interface CourseScope {
  mode: 'mine' | 'auto';
  mine: Set<number>;
  courses: Course[]; // every enrolled course, flags filled
}

interface RawEventsPage {
  events?: Array<{ course?: { id?: number } | null }>;
  lastid?: number; // id of the last event of the page: `aftereventid` of the next one
}

/** Course `idnumber`s containing "ZZ" are non-class 提供コンテンツ courses (library, career, seminars...). */
export function classifyCourse(idnumber: string | null | undefined): 'class' | 'other' {
  return idnumber?.includes('ZZ') ? 'other' : 'class';
}

/** Flags start neutral; resolveScope fills them. */
export function mapCourse(raw: RawCourse, baseUrl = ''): Course {
  const id = Number(raw.id ?? 0);
  const hasProgress = raw.hasprogress !== false && typeof raw.progress === 'number';
  const category = raw.coursecategory ? decodeEntities(raw.coursecategory) : '';
  return {
    id,
    name: decodeEntities(raw.fullname ?? ''),
    shortName: decodeEntities(raw.shortname ?? ''),
    category: category || null,
    url: raw.viewurl || `${baseUrl}/course/view.php?id=${id}`,
    start: fromTs(raw.startdate),
    end: fromTs(raw.enddate),
    progress: hasProgress ? Math.max(0, Math.min(100, Number(raw.progress))) : null,
    kind: classifyCourse(raw.idnumber),
    mine: false,
    suggested: false,
    term: null,
    lastAccess: null,
  };
}

/** Every enrolled course (also those hidden on the Moodle dashboard; stored copy while fresh); flags are neutral. */
export async function fetchEnrolledCourses(ctx: ServiceContext, api: MoodleApi): Promise<Course[]> {
  return (await enrolledRaw(ctx, api)).map((c) => mapCourse(c, api.baseUrl));
}

/**
 * Courses with an action event in the next 30 days (the first 2 x 50 events). Optional signal: any failure (Moodle
 * refusing, unavailable, the request's call budget) just ends the paging, so the scope never fails because of it.
 */
async function fetchEventCourses(api: MoodleApi): Promise<ReadonlySet<number>> {
  const from = nowSec();
  const found = new Set<number>();
  let after: number | undefined;
  try {
    for (let page = 0; page < EVENTS_MAX_PAGES; page++) {
      const res = await api.call<RawEventsPage>(EVENTS_FN, {
        timesortfrom: from,
        timesortto: from + EVENTS_HORIZON_SEC,
        limitnum: EVENTS_PAGE_SIZE,
        limittononsuspendedevents: 1,
        ...(after === undefined ? {} : { aftereventid: after }),
      });
      const events = res?.events ?? [];
      for (const e of events) if (e.course?.id) found.add(e.course.id);
      if (events.length < EVENTS_PAGE_SIZE || !res?.lastid) break;
      after = res.lastid;
    }
  } catch {
    /* no (more) signal */
  }
  return found;
}

/** A course plus the academic year in its idnumber (null when it has none). */
interface Candidate {
  course: Course;
  year: number | null;
}

const idnumberYear = (idnumber: string | undefined): number | null => {
  const m = /^(\d{4})/.exec(idnumber ?? '');
  return m?.[1] ? Number(m[1]) : null;
};

const recentlyAccessed = (course: Course, now: number) =>
  course.lastAccess !== null && Date.parse(course.lastAccess) >= now - RECENT_ACCESS_MS;

/** Known term of another academic year -> 'not-current'; no term -> 'unknown'. */
const fitOf = ({ course, year }: Candidate, now: number) => termFit(course.term, now, year);

/**
 * class course AND (term is current in the course's academic year OR (term unknown AND (recent access OR calendar
 * event in the next 30 days))). A known, non-current term (e.g. 冬クォーター in October, or an old year's 秋クォーター)
 * is never suggested, even with recent access.
 */
function isSuggested(c: Candidate, now: number, eventCourses: ReadonlySet<number> | null): boolean {
  if (c.course.kind !== 'class') return false;
  const fit = fitOf(c, now);
  if (fit !== 'unknown') return fit === 'current';
  return recentlyAccessed(c.course, now) || eventCourses?.has(c.course.id) === true;
}

/** The calendar signal only matters for class courses the term and lastaccess rules leave undecided. */
const needsEventSignal = (candidates: Candidate[], now: number) =>
  candidates.some((c) => c.course.kind === 'class' && fitOf(c, now) === 'unknown' && !recentlyAccessed(c.course, now));

interface ScopeState {
  /** Kill switch for the public syllabus lookup (callers pass it from their env; the cron serves the cache only). */
  syllabusLookup: boolean;
  /** Whether the automatic suggestion may spend one calendar call on its event signal (not in the cron). */
  calendarSignal: boolean;
  scope: Promise<CourseScope> | null;
  terms: Promise<Map<number, string | null>> | null;
  /** Course ids whose terms were asked for in this request. */
  termIds: Set<number>;
  /** How old a stored course list may be (services/course-list.ts; the cron asks for a younger one). */
  listMaxAgeMs: number;
  /** ONE 30-day action-events call per request, shared by every tool that resolves the scope. */
  events: Promise<ReadonlySet<number>> | null;
}

const states = new WeakMap<ServiceContext, ScopeState>();

function stateOf(ctx: ServiceContext): ScopeState {
  let s = states.get(ctx);
  if (!s) {
    s = {
      syllabusLookup: ctx.syllabusLookup ?? true,
      calendarSignal: true,
      scope: null,
      terms: null,
      termIds: new Set(),
      listMaxAgeMs: LIST_MAX_AGE_MS,
      events: null,
    };
    states.set(ctx, s);
  }
  return s;
}

async function lookupCourseTerms(ctx: ServiceContext, raw: RawCourse[], enabled: boolean) {
  const lookups = raw.map((c) => ({ id: Number(c.id ?? 0), idnumber: c.idnumber ?? '' }));
  const infos = await lookupTerms(ctx, lookups, { syllabusLookup: enabled });
  return new Map([...infos].map(([id, info]) => [id, info?.term ?? null]));
}

/** Terms are looked up once per request; a course a refreshed list adds is looked up on its own. */
function termsOf(ctx: ServiceContext, state: ScopeState, raw: RawCourse[]): Promise<Map<number, string | null>> {
  const fresh = raw.filter((c) => !state.termIds.has(Number(c.id ?? 0)));
  for (const c of fresh) state.termIds.add(Number(c.id ?? 0));
  if (state.terms === null) {
    state.terms = lookupCourseTerms(ctx, raw, state.syllabusLookup);
  } else if (fresh.length > 0) {
    const added = lookupCourseTerms(ctx, fresh, state.syllabusLookup);
    state.terms = Promise.all([state.terms, added]).then(([a, b]) => new Map([...a, ...b]));
  }
  return state.terms;
}

async function computeScope(ctx: ServiceContext, state: ScopeState): Promise<CourseScope> {
  const api = await ctx.moodle();
  const { raw, access: accessP } = await scopeInputs(ctx, api, state.listMaxAgeMs);
  const [access, terms] = await Promise.all([accessP, termsOf(ctx, state, raw)]);
  const now = nowMs();
  const candidates = raw.map((r): Candidate => {
    const course = { ...mapCourse(r, api.baseUrl), lastAccess: fromTs(access.get(Number(r.id))) };
    return { course: { ...course, term: terms.get(course.id) ?? null }, year: idnumberYear(r.idnumber) };
  });
  if (state.calendarSignal && needsEventSignal(candidates, now)) state.events ??= fetchEventCourses(api);
  const eventCourses = (await state.events) ?? null;
  const confirmed = ctx.user.settings.myCourseIds;
  const courses = candidates.map((c) => {
    const suggested = isSuggested(c, now, eventCourses);
    return { ...c.course, suggested, mine: confirmed ? confirmed.includes(c.course.id) : suggested };
  });
  return { mode: confirmed ? 'mine' : 'auto', mine: new Set(courses.filter((c) => c.mine).map((c) => c.id)), courses };
}

/**
 * Memoised per ServiceContext (= per request); the options apply to the first resolution of a context.
 * `syllabusLookup: false` (env kill switch, scheduled sweep) stops the public syllabus fetches (cached rows still
 * answer); `calendarSignal: false` (scheduled sweep) skips the one 30-day events call of the automatic suggestion;
 * `listMaxAgeMs` (scheduled sweep) re-reads a stored course list older than that (default: LIST_MAX_AGE_MS);
 * `recompute` drops the memo (after refreshCourseList).
 */
export function resolveScope(
  ctx: ServiceContext,
  opts: { syllabusLookup?: boolean; calendarSignal?: boolean; listMaxAgeMs?: number; recompute?: boolean } = {},
): Promise<CourseScope> {
  const state = stateOf(ctx);
  if (opts.recompute) state.scope = null;
  if (state.scope === null) {
    state.syllabusLookup = opts.syllabusLookup ?? state.syllabusLookup;
    state.calendarSignal = opts.calendarSignal ?? state.calendarSignal;
    state.listMaxAgeMs = opts.listMaxAgeMs ?? state.listMaxAgeMs;
  }
  state.scope ??= computeScope(ctx, state);
  return state.scope;
}

function validateIds(ids: number[], enrolled: ReadonlySet<number>): number[] {
  const unique = [...new Set(ids.map((id) => requirePositiveInt(id, 'course id')))];
  const unknown = unique.filter((id) => !enrolled.has(id));
  if (unknown.length) throw new InvalidInput(`Not enrolled in course(s): ${unknown.join(', ')}.`);
  return unique;
}

/** `null` returns to the automatic suggestion. Only changes our own filter, never Moodle. */
export async function setMyCourses(ctx: ServiceContext, ids: number[] | null): Promise<UserSettings> {
  if (ids?.length === 0) throw new InvalidInput('Select at least one course, or reset to the suggestion.');
  // a change of the selection reads the course list again (validated against it, then stored); a reset that reads
  // nothing drops the stored copy instead, so the next request reads it live
  const refreshed = refreshCourseList(ctx);
  if (refreshed) stateOf(ctx).scope = null;
  const myCourseIds =
    ids === null ? null : validateIds(ids, new Set((await resolveScope(ctx)).courses.map((c) => c.id)));
  if (ids === null && refreshed) await forgetCourseList(ctx, ctx.user.id);
  const next: UserSettings = { ...ctx.user.settings, myCourseIds };
  await ctx.store.updateSettings(ctx.user.id, next);
  ctx.user.settings = next;
  stateOf(ctx).scope = null;
  await ctx.store.audit({
    userId: ctx.user.id,
    at: nowMs(),
    actor: `mcp:${ctx.source}`,
    action: 'settings:my_courses',
    detail: { count: myCourseIds?.length ?? null },
  });
  return next;
}
