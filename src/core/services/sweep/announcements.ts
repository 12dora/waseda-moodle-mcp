/**
 * Deadlines mentioned in recent announcements (news forums of the scope courses), read per course: a course is
 * "read" when its announcement forum was read or it is known to have none, so the result can be stored per course
 * (announce-store.ts) and turned into due items later (mentionItems).
 */

import type { CallHint, MoodleApi } from '../../context';
import type { StoredMention } from '../../due-cache-store';
import { BudgetExceeded, MoodleError, MoodleUnavailable } from '../../errors';
import { decodeEntities, htmlToMarkdown } from '../../html';
import type { Course, DueItem } from '../../types';
import { buildSweepItem } from './due-item';
import { findDeadlines } from './extract-text';
import { CallBudget, type CourseRef } from './types';

const DAY_MS = 86_400_000;
const FORUMS_FN = 'mod_forum_get_forums_by_courses';
const DISCUSSIONS_FN = 'mod_forum_get_forum_discussions';
const CREATED_DESC = 3;
const RECENT_MS = 14 * DAY_MS;
const MAX_FORUMS = 4;
/** Moodle calls a live read may use: the forum list plus MAX_FORUMS discussion lists (web: 2 forums of 2 calls). */
export const ANNOUNCE_CALLS = 1 + MAX_FORUMS;
const PER_FORUM = 10;
const PER_DISCUSSION = 3;
const MESSAGE_MAX = 4000;
/** Web channel: list discussions with their first posts (the page list has no bodies; one ajax batch per forum). */
const WITH_MESSAGES: CallHint = { messages: true };
/** Web channel: one forum = its view page (the discussions reuse it) + the first-post batch. */
export const WEB_CALLS_PER_FORUM = 2;

interface RawForum {
  id?: number;
  course?: number;
  type?: string;
}

interface RawDiscussion {
  discussion?: number;
  name?: string;
  subject?: string;
  message?: string;
  created?: number;
  timemodified?: number;
}

const soft = (e: unknown) => e instanceof MoodleError || e instanceof MoodleUnavailable || e instanceof BudgetExceeded;

async function softly<T, F>(p: Promise<T>, fallback: F): Promise<T | F> {
  try {
    return await p;
  } catch (e) {
    if (soft(e)) return fallback;
    throw e;
  }
}

const discussionUrl = (api: MoodleApi, id: number) => `${api.baseUrl}/mod/forum/discuss.php?d=${id}`;

/** One course's read: the deadlines found, and the discussions the list showed (their links). */
export interface CourseRead {
  mentions: StoredMention[];
  listed: ReadonlySet<string>;
}

/** The deadlines found in a forum's recent discussions (subject + first post). */
function mentionsOf(api: MoodleApi, now: number, list: readonly RawDiscussion[]): StoredMention[] {
  const out: StoredMention[] = [];
  for (const d of list) {
    const postedMs = (d.created || d.timemodified || 0) * 1000;
    if (!d.discussion || now - postedMs > RECENT_MS) continue;
    const subject = decodeEntities(d.subject || d.name || '');
    const url = discussionUrl(api, d.discussion);
    const text = `${subject}\n${htmlToMarkdown(d.message, { maxChars: MESSAGE_MAX })}`;
    for (const hit of findDeadlines(text, now, { max: PER_DISCUSSION, from: now - DAY_MS })) {
      out.push({ url, subject, dueMs: hit.ms, evidence: hit.evidence, postedMs });
    }
  }
  return out;
}

/**
 * Whether a stored mention would still be found by a fresh read at `now`: its discussion is recent (14 days) and its
 * deadline is not more than a day past (the same rules mentionsOf applies).
 */
export const mentionCurrent = (m: StoredMention, now: number): boolean =>
  now - m.postedMs <= RECENT_MS && m.dueMs >= now - DAY_MS;

/** Due items of one course's mentions as of `now` (a discussion that is no longer recent is left out). */
export function mentionItems(course: CourseRef, mentions: readonly StoredMention[], now: number): DueItem[] {
  return mentions
    .filter((m) => now - m.postedMs <= RECENT_MS)
    .map((m) =>
      buildSweepItem({
        now,
        course,
        kind: 'other',
        cmid: null, // the news forum is only where the date was mentioned, not the task itself
        name: m.subject,
        url: m.url,
        dueMs: m.dueMs,
        text: { evidence: m.evidence, sourceUrl: m.url },
        firstSeen: m.postedMs,
      }),
    );
}

/** The same list from a random starting point, so a user checking at fixed times does not always miss the same forums. */
function rotated<T>(list: readonly T[]): T[] {
  const start = Math.floor(Math.random() * list.length);
  return [...list.slice(start), ...list.slice(0, start)];
}

/** Rotated, then (when known) the courses whose stored copy is oldest first; a course without one counts as oldest. */
function ordered<T extends { course: Course }>(list: readonly T[], readAt: ReadonlyMap<number, number> | undefined) {
  const out = rotated(list);
  if (!readAt) return out;
  const age = (x: T) => readAt.get(x.course.id) ?? 0;
  return out.sort((a, b) => age(a) - age(b)); // stable: equal ages keep the rotation
}

export interface AnnounceReadOptions {
  now: number;
  maxCalls: number;
  /** When each course's stored copy was read (epoch ms): the oldest are read first. Default: random order. */
  readAt?: ReadonlyMap<number, number>;
  /**
   * Web channel: each course's announcement forum candidate (its first section-0 forum, from the stored snapshot;
   * null = none), so its structure is not read. Courses left out are located through core_courseformat_get_state.
   */
  newsCmids?: ReadonlyMap<number, number | null>;
  /**
   * Web channel: also read each discussion's first post (default true). Those posts come from
   * mod_forum_get_discussion_posts, which marks them read on tracked forums, so background work passes false and
   * finds deadlines in the subjects only.
   */
  messages?: boolean;
}

type NewsForum = { forum: RawForum; course: Course };

/** What locating the announcement forums found: the ones to read (within the budget) and the courses without one. */
interface Located {
  news: NewsForum[];
  none: Course[];
}

/**
 * The reads of every course read completely: one forums call for all courses (web: see webNewsForums) + one
 * discussions call per news forum (max 4), all within `maxCalls`. A course whose forum was not reached (budget) or
 * whose read failed (no permission, network) is left out of the map.
 */
export async function readAnnouncements(
  api: MoodleApi,
  courses: readonly Course[],
  opts: AnnounceReadOptions,
): Promise<Map<number, CourseRead>> {
  const read = new Map<number, CourseRead>();
  const budget = new CallBudget(opts.maxCalls);
  const web = api.channel === 'web';
  const locating = web ? courses.some((c) => !opts.newsCmids?.has(c.id)) : true;
  if (courses.length === 0 || (locating && !budget.take())) return read;
  const found = web ? await webNewsForums(api, courses, budget, opts) : await newsForums(api, courses, budget, opts);
  const hint = web && opts.messages !== false ? WITH_MESSAGES : undefined;
  const lists = await Promise.all(
    found.news.map((n) =>
      softly(
        api.call<{ discussions?: RawDiscussion[] }>(
          DISCUSSIONS_FN,
          { forumid: n.forum.id, sortorder: CREATED_DESC, page: 0, perpage: PER_FORUM },
          hint,
        ),
        null,
      ),
    ),
  );
  for (const course of found.none) read.set(course.id, { mentions: [], listed: new Set() });
  found.news.forEach((n, i) => {
    const list = lists[i];
    if (!list) return; // a failed read: not known
    const discussions = list.discussions;
    read.set(n.course.id, {
      mentions: mentionsOf(api, opts.now, discussions ?? []),
      listed: new Set((discussions ?? []).flatMap((d) => (d.discussion ? [discussionUrl(api, d.discussion)] : []))),
    });
  });
  return read;
}

/** One forums call for all courses; up to MAX_FORUMS news forums (one discussions call each) within the budget. */
async function newsForums(
  api: MoodleApi,
  courses: readonly Course[],
  budget: CallBudget,
  opts: AnnounceReadOptions,
): Promise<Located> {
  const byId = new Map(courses.map((c) => [c.id, c]));
  const forums = await softly(api.call<RawForum[]>(FORUMS_FN, { courseids: courses.map((c) => c.id) }), null);
  // a client that fell back to the web session answered from overview pages, which carry no forum type: nothing is
  // known then (never "no announcement forum")
  if (api.channel === 'web' || !Array.isArray(forums)) return { news: [], none: [] };
  const candidates = new Map<number, NewsForum>(); // Moodle keeps one announcement forum per course
  for (const forum of forums) {
    const course = byId.get(Number(forum.course));
    if (forum.type === 'news' && forum.id && course && !candidates.has(course.id)) {
      candidates.set(course.id, { forum, course });
    }
  }
  const sorted = [...candidates.values()].sort((a, b) => (a.forum.id ?? 0) - (b.forum.id ?? 0));
  const news = ordered(sorted, opts.readAt)
    .slice(0, MAX_FORUMS)
    .filter(() => budget.take());
  return { news, none: courses.filter((c) => !candidates.has(c.id)) };
}

interface StateCm {
  id?: string | number;
  module?: string;
  sectionnumber?: number;
  uservisible?: boolean;
}

/** The course's first forum of section 0: where Moodle creates the announcements forum. */
function firstSectionForum(state: unknown): number | null {
  let parsed: { cm?: StateCm[] } | null = null;
  try {
    parsed = typeof state === 'string' ? JSON.parse(state) : (state as { cm?: StateCm[] } | null);
  } catch {
    return null;
  }
  const cm = (parsed?.cm ?? []).find((c) => c.module === 'forum' && c.sectionnumber === 0 && c.uservisible !== false);
  const id = Number(cm?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Each course's candidate: given (stored snapshot), or from its structure (one ajax per course, read-only lane). */
async function candidateCmids(
  api: MoodleApi,
  courses: readonly Course[],
  given: ReadonlyMap<number, number | null> | undefined,
): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>();
  const unknown = courses.filter((c) => !given?.has(c.id));
  const states = await Promise.all(
    unknown.map((c) => softly(api.call<unknown>('core_courseformat_get_state', { courseid: c.id }), null)),
  );
  for (const c of courses) if (given?.has(c.id)) out.set(c.id, given.get(c.id) ?? null);
  unknown.forEach((c, i) => {
    if (states[i] !== null) out.set(c.id, firstSectionForum(states[i])); // an unread structure: not located
  });
  return out;
}

/**
 * Web channel: listing every forum of every course costs a page per course and the forum type is only on a forum's
 * own page, so take each course's first section-0 forum (course structure: one ajax batch for all courses, or the
 * stored snapshot), and keep those whose page says they are announcement forums. Each costs its view page, which the
 * discussion list reuses.
 */
async function webNewsForums(
  api: MoodleApi,
  courses: readonly Course[],
  budget: CallBudget,
  opts: AnnounceReadOptions,
): Promise<Located> {
  const cmids = await candidateCmids(api, courses, opts.newsCmids);
  const none = courses.filter((c) => cmids.has(c.id) && cmids.get(c.id) === null);
  const candidates = courses.flatMap((course) => {
    const cmid = cmids.get(course.id);
    return cmid ? [{ course, cmid }] : [];
  });
  const picked = ordered(candidates, opts.readAt)
    .slice(0, MAX_FORUMS)
    .filter(() => budget.take(WEB_CALLS_PER_FORUM));
  const found = await Promise.all(
    picked.map(async ({ course, cmid }) => {
      const list = await softly(api.call<RawForum[]>(FORUMS_FN, { courseids: [course.id] }, { cmid }), null);
      if (!Array.isArray(list)) return null;
      const forum = list.find((f) => f.type === 'news' && f.id);
      return { course, forum };
    }),
  );
  const located: Located = { news: [], none };
  for (const f of found) {
    if (f?.forum) located.news.push({ forum: f.forum, course: f.course });
    else if (f) located.none.push(f.course); // its first section-0 forum is not an announcement forum
  }
  return located;
}
