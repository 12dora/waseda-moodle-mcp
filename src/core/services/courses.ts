/** Course list (scope-aware), course outline (sections/modules/files) and the search entry point. */

import type { MoodleApi, ServiceContext } from '../context';
import { InvalidInput, NotFound } from '../errors';
import { decodeEntities, htmlToMarkdown } from '../html';
import type { RawContentFile, RawDate, RawModule, RawSection } from '../moodle/raw-course';
import { fromTs } from '../time';
import type { Course, CourseOutline, FileRef, IsoJst, ModuleSummary, SearchHit, Section } from '../types';
import { refreshCourseList } from './course-list';
import { outlineDateStamps } from './outline-dates';
import { fetchEnrolledCourses, mapCourse, resolveScope } from './scope';
import { scopeIncluding } from './scope-refresh';
import { searchSnapshots } from './sweep';
import { storedOutline } from './sweep/stored';
import { optionalPositiveInt, requirePositiveInt } from './validate';

const CONTENTS_FN = 'core_course_get_contents';

const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 100;
const SECTION_SUMMARY_MAX = 1500;

// ------------------------------------------------------------------ raw Moodle shapes (loose, boundary only)

// ------------------------------------------------------------------ pure mappers

function mapFileRefs(contents: RawContentFile[] | null | undefined): FileRef[] {
  const out: FileRef[] = [];
  for (const c of contents ?? []) {
    if (c.type !== 'file' || !c.fileurl || !c.filename) continue;
    out.push({
      name: c.filename,
      size: Number(c.filesize ?? 0),
      mime: c.mimetype || null,
      url: c.fileurl,
      modified: fromTs(c.timemodified),
    });
  }
  return out;
}

export function mapDates(raw: RawDate[] | null | undefined): Record<string, IsoJst> {
  const out: Record<string, IsoJst> = {};
  for (const [key, ts] of Object.entries(outlineDateStamps(raw))) {
    const iso = fromTs(ts);
    if (iso) out[key] = iso;
  }
  return out;
}

export function mapCompleted(m: RawModule): boolean | null {
  const data = m.completiondata;
  if (!data || m.completion === 0 || data.hascompletion === false) return null;
  if (typeof data.state !== 'number') return null;
  return data.state === 1 || data.state === 2;
}

/** null when the module is hidden from the user (`uservisible === false`). */
function mapModule(raw: RawModule): ModuleSummary | null {
  if (raw.uservisible === false) return null;
  return {
    cmid: Number(raw.id ?? 0),
    name: decodeEntities(raw.name ?? ''),
    modname: raw.modname ?? '',
    url: raw.url || null,
    visible: raw.visible !== 0 && raw.visible !== false,
    dates: mapDates(raw.dates),
    completed: mapCompleted(raw),
    files: mapFileRefs(raw.contents),
  };
}

function sectionName(raw: string | undefined, number: number): string {
  return decodeEntities(raw ?? '') || (number === 0 ? 'General' : `Section ${number}`);
}

function mapSection(s: RawSection, summaries: boolean): Section | null {
  if (s.uservisible === false) return null;
  const number = Number(s.section ?? 0);
  return {
    id: Number(s.id ?? 0),
    number,
    name: sectionName(s.name, number),
    summary: summaries && s.summary ? htmlToMarkdown(s.summary, { maxChars: SECTION_SUMMARY_MAX }) : '',
    modules: (s.modules ?? []).flatMap((m) => mapModule(m) ?? []),
  };
}

/** `summaries: false` skips the HTML -> Markdown pass (for callers that do not show section summaries). */
export function mapSections(raw: RawSection[] | null | undefined, opts: { summaries?: boolean } = {}): Section[] {
  return (raw ?? []).flatMap((s) => mapSection(s, opts.summaries ?? true) ?? []);
}

// ------------------------------------------------------------------ services

/** Courses in the user's scope (confirmed "my courses", or the automatic suggestion); `scope: 'all'` = every enrolled. */
export async function listCourses(ctx: ServiceContext, opts: { scope?: 'mine' | 'all' } = {}): Promise<Course[]> {
  const { courses } = await resolveScope(ctx);
  return opts.scope === 'all' ? courses : courses.filter((c) => c.mine);
}

/**
 * Every enrolled course incl. ones hidden on the Moodle dashboard (the stored course list while fresh, else one call);
 * for name lookups. `mine` follows the confirmed selection only; `suggested` / `lastAccess` need resolveScope.
 * `need`: course ids the caller looks up; one missing from a stored copy reads the list live (once per request).
 */
export async function listAllCourses(ctx: ServiceContext, need: readonly number[] = []): Promise<Course[]> {
  const mineIds = ctx.user.settings.myCourseIds;
  const api = await ctx.moodle();
  let courses = await fetchEnrolledCourses(ctx, api);
  const listed = (id: number) => courses.some((c) => c.id === id);
  if (!need.every(listed) && refreshCourseList(ctx)) courses = await fetchEnrolledCourses(ctx, api);
  return mineIds ? courses.map((c) => ({ ...c, mine: mineIds.includes(c.id) })) : courses;
}

/** Course from the full list; a minimal stand-in when Moodle does not list it. */
async function lookupCourse(ctx: ServiceContext, api: MoodleApi, courseId: number): Promise<Course> {
  const all = await listAllCourses(ctx, [courseId]);
  return all.find((c) => c.id === courseId) ?? mapCourse({ id: courseId, fullname: `Course ${courseId}` }, api.baseUrl);
}

/** Only section `sectionNumber` (all when undefined); NotFound when the course has no such section. */
function onlySection(sections: Section[], sectionNumber: number | undefined): Section[] {
  if (sectionNumber === undefined) return sections;
  const out = sections.filter((s) => s.number === sectionNumber);
  if (out.length === 0) throw new NotFound(`Section ${sectionNumber} was not found in this course.`);
  return out;
}

async function loadOutline(
  api: MoodleApi,
  course: Course,
  opts: { sectionNumber?: number } = {},
): Promise<CourseOutline> {
  const { sectionNumber } = opts;
  const params: Record<string, unknown> = { courseid: course.id };
  if (sectionNumber !== undefined) params.options = [{ name: 'sectionnumber', value: sectionNumber }];
  const raw = await api.call<RawSection[]>(CONTENTS_FN, params);
  return { course, sections: onlySection(mapSections(Array.isArray(raw) ? raw : []), sectionNumber) };
}

export async function getCourseOutline(
  ctx: ServiceContext,
  courseId: number,
  opts: { sectionNumber?: number } = {},
): Promise<CourseOutline> {
  requirePositiveInt(courseId, 'course_id');
  const { sectionNumber } = opts;
  if (sectionNumber !== undefined && (!Number.isInteger(sectionNumber) || sectionNumber < 0)) {
    throw new InvalidInput('section must be a non-negative integer.');
  }
  const api = await ctx.moodle();
  const course = await lookupCourse(ctx, api, courseId);
  // the stored snapshot, kept current by its refresh rule; a miss reads the outline live
  const stored = await storedOutline(ctx, course);
  if (!stored) return loadOutline(api, course, { sectionNumber });
  return { course, sections: onlySection(stored.sections, sectionNumber), asOf: stored.asOf };
}

// ------------------------------------------------------------------ search

export async function searchCourseContent(
  ctx: ServiceContext,
  query: string,
  opts: { courseId?: number; limit?: number } = {},
): Promise<{ hits: SearchHit[]; searchedCourses: number; refreshed: number; skipped: number }> {
  if (!query.trim()) throw new InvalidInput('The search query is empty.');
  const courseId = optionalPositiveInt(opts.courseId, 'course_id');
  const limit = Math.min(SEARCH_MAX_LIMIT, optionalPositiveInt(opts.limit, 'limit') ?? SEARCH_DEFAULT_LIMIT);
  const scope = await scopeIncluding(ctx, courseId === undefined ? [] : [courseId]);
  return searchSnapshots(ctx, scope, query, { courseId, limit });
}
