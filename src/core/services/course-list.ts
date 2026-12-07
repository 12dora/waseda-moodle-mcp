/**
 * The user's enrolled-course list as Moodle answers it, stored per user (migration 0020) so tools skip the timeline
 * call (1.5–3 s, queued behind the session's other requests) and the lastaccess call while a stored copy is fresh.
 * Two parts, each with its own time: `courses` (core_course_get_enrolled_courses_by_timeline_classification
 * `allincludinghidden`, trimmed to the fields mapCourse reads) and `access` (course id -> lastaccess).
 *
 * Freshness: a part is used while at most LIST_MAX_AGE_MS (60 min, owner decision 2026-12-07) old; older or missing ->
 * the live read (as before), which is stored. The scheduled sweep re-reads parts older than CRON_LIST_MAX_AGE_MS.
 * Invalidation: a connect or sign-in again deletes the copy (account.ts); set_my_courses and a course id missing from
 * the copy force ONE live read per request (refreshCourseList). Miss path: a failed or malformed store read counts as
 * no copy, a failed write is ignored (the answer stays the live one); BudgetExceeded propagates (scheduled run).
 * D1: one read per request (memoised), plus one write per request that read Moodle.
 */

import type { CourseListPart, CourseListRow, MoodleApi, ServiceContext } from '../context';
import { BudgetExceeded, MoodleError } from '../errors';
import { nowMs } from '../time';

const TIMELINE_FN = 'core_course_get_enrolled_courses_by_timeline_classification';
const ENROL_FN = 'core_enrol_get_users_courses';
/** Owner decision 2026-12-07: the course list may be up to 1 h old. */
export const LIST_MAX_AGE_MS = 60 * 60_000;
/** The hourly scheduled sweep re-reads copies older than this, so the next hour's tools find them fresh. */
export const CRON_LIST_MAX_AGE_MS = 30 * 60_000;

/** The timeline fields mapCourse / the scope read (the only ones stored). */
export interface RawCourse {
  id?: number;
  fullname?: string;
  shortname?: string;
  idnumber?: string;
  startdate?: number;
  enddate?: number;
  viewurl?: string;
  progress?: number | null;
  hasprogress?: boolean;
  coursecategory?: string | null;
}

const RAW_KEYS = [
  'id',
  'fullname',
  'shortname',
  'idnumber',
  'startdate',
  'enddate',
  'viewurl',
  'progress',
  'hasprogress',
  'coursecategory',
] as const;

interface RawEnrolled {
  id?: number;
  lastaccess?: number;
}

interface ListState {
  /** The stored copy, read once per request (null = none or unreadable). */
  stored: Promise<CourseListRow | null> | null;
  /** A refresh was asked: the parts come from Moodle for the rest of the request. */
  live: boolean;
  /** Parts this request already read from Moodle (and stored): a refresh would only repeat them. */
  coursesLive: boolean;
  accessLive: boolean;
}

const states = new WeakMap<ServiceContext, ListState>();

function stateOf(ctx: ServiceContext): ListState {
  let s = states.get(ctx);
  if (!s) {
    s = { stored: null, live: false, coursesLive: false, accessLive: false };
    states.set(ctx, s);
  }
  return s;
}

const trim = (c: RawCourse): RawCourse =>
  Object.fromEntries(RAW_KEYS.flatMap((k) => (c[k] === undefined ? [] : [[k, c[k]]]))) as RawCourse;

async function fetchRawCourses(api: MoodleApi): Promise<RawCourse[]> {
  const res = await api.call<{ courses?: RawCourse[] } | RawCourse[]>(TIMELINE_FN, {
    classification: 'allincludinghidden',
    limit: 0,
  });
  return (Array.isArray(res) ? res : (res?.courses ?? [])).map(trim);
}

/** course id -> lastaccess (unix s); null when Moodle refused (the scope works without it; nothing is stored). */
async function fetchLastAccess(api: MoodleApi): Promise<Map<number, number> | null> {
  try {
    const raw = await api.call<RawEnrolled[]>(ENROL_FN, { userid: api.moodleUserId, returnusercount: 0 });
    const out = new Map<number, number>();
    for (const c of Array.isArray(raw) ? raw : []) if (c.id && c.lastaccess) out.set(c.id, c.lastaccess);
    return out;
  } catch (e) {
    if (e instanceof MoodleError) return null;
    throw e;
  }
}

async function loadStored(ctx: ServiceContext): Promise<CourseListRow | null> {
  try {
    return await ctx.store.getCourseList(ctx.user.id);
  } catch (e) {
    if (e instanceof BudgetExceeded) throw e;
    return null;
  }
}

function readStored(ctx: ServiceContext, s: ListState): Promise<CourseListRow | null> {
  s.stored ??= loadStored(ctx);
  return s.stored;
}

async function save(ctx: ServiceContext, parts: { courses?: CourseListPart; access?: CourseListPart }) {
  if (!parts.courses && !parts.access) return;
  try {
    await ctx.store.putCourseList(ctx.user.id, parts);
  } catch (e) {
    if (e instanceof BudgetExceeded) throw e;
  }
}

const isFresh = (at: number | null, maxAgeMs: number) => at !== null && nowMs() - at <= maxAgeMs;

function parseJson(json: string | null): unknown {
  try {
    return json === null ? null : JSON.parse(json);
  } catch {
    return null;
  }
}

/** The stored courses part when fresh and well-formed, else null. */
function storedCourses(row: CourseListRow | null, maxAgeMs: number): RawCourse[] | null {
  if (!row || !isFresh(row.coursesAt, maxAgeMs)) return null;
  const v = parseJson(row.courses);
  return Array.isArray(v) && v.every((c) => typeof c?.id === 'number') ? (v as RawCourse[]) : null;
}

/** The stored lastaccess part when fresh and well-formed, else null. */
function storedAccess(row: CourseListRow | null, maxAgeMs: number): Map<number, number> | null {
  if (!row || !isFresh(row.accessAt, maxAgeMs)) return null;
  const v = parseJson(row.access);
  if (!Array.isArray(v)) return null;
  const ok = v.every((p) => Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number');
  return ok ? new Map(v as Array<[number, number]>) : null;
}

const coursesPart = (raw: RawCourse[]): CourseListPart => ({ json: JSON.stringify(raw), at: nowMs() });
const accessPart = (m: Map<number, number>): CourseListPart => ({ json: JSON.stringify([...m]), at: nowMs() });

/** The stored copy when this request may use it (no refresh asked). */
const usableRow = (ctx: ServiceContext, s: ListState) => (s.live ? Promise.resolve(null) : readStored(ctx, s));

/**
 * Every enrolled course (also those hidden on the Moodle dashboard) as the timeline answers, trimmed: the stored part
 * while fresh, else one live call (memoised by the client), stored.
 */
export async function enrolledRaw(ctx: ServiceContext, api: MoodleApi, maxAgeMs = LIST_MAX_AGE_MS) {
  const s = stateOf(ctx);
  const stored = storedCourses(await usableRow(ctx, s), maxAgeMs);
  if (stored) return stored;
  const raw = await fetchRawCourses(api);
  if (!s.coursesLive) {
    s.coursesLive = true;
    await save(ctx, { courses: coursesPart(raw) });
  }
  return raw;
}

/** What the scope needs: the courses now (the syllabus lookup starts from them) and lastaccess when it is known. */
interface ScopeInputs {
  raw: RawCourse[];
  access: Promise<Map<number, number>>;
}

/** Reads lastaccess live; stores it together with live courses (`courses`) in one write. */
async function liveAccess(ctx: ServiceContext, api: MoodleApi, courses: CourseListPart | undefined) {
  const s = stateOf(ctx);
  const live = await fetchLastAccess(api);
  const parts: { courses?: CourseListPart; access?: CourseListPart } = { courses };
  if (live !== null && !s.accessLive) {
    s.accessLive = true;
    parts.access = accessPart(live);
  }
  await save(ctx, parts);
  return live ?? new Map<number, number>();
}

/**
 * The scope's inputs: stored parts while fresh, the others live in today's order (timeline, then lastaccess), stored
 * in ONE write once lastaccess is known. A refused lastaccess call answers an empty map and is not stored.
 */
export async function scopeInputs(ctx: ServiceContext, api: MoodleApi, maxAgeMs = LIST_MAX_AGE_MS) {
  const s = stateOf(ctx);
  const row = await usableRow(ctx, s);
  const storedRaw = storedCourses(row, maxAgeMs);
  const raw = storedRaw ?? (await fetchRawCourses(api));
  let courses: CourseListPart | undefined;
  if (storedRaw === null && !s.coursesLive) {
    s.coursesLive = true;
    courses = coursesPart(raw);
  }
  const storedMap = storedAccess(row, maxAgeMs);
  const access = storedMap ? save(ctx, { courses }).then(() => storedMap) : liveAccess(ctx, api, courses);
  return { raw, access } satisfies ScopeInputs;
}

/**
 * Asks for the live course list for the rest of the request (a course id missing from the stored copy,
 * set_my_courses). false when the request's courses came from Moodle already: a second read would answer the same.
 */
export function refreshCourseList(ctx: ServiceContext): boolean {
  const s = stateOf(ctx);
  if (s.live || s.coursesLive) return false;
  s.live = true;
  return true;
}

/** Drops the stored copy (connect / sign-in again). Best effort. */
export async function forgetCourseList(ctx: Pick<ServiceContext, 'store'>, userId: number): Promise<void> {
  try {
    await ctx.store.deleteCourseList(userId);
  } catch {
    console.error('course list forget failed');
  }
}
