import * as z from 'zod';
import { getActivity } from '../../services/activity';
import { getCourseOutline, listCourses, searchCourseContent } from '../../services/courses';
import { getDueItems } from '../../services/due';
import { isNotMine } from '../../services/due-marks';
import { getGrades } from '../../services/grades';
import { resolveScope } from '../../services/scope';
import type { DueItem, DueKind, DueList } from '../../types';
import { renderActivity } from '../render/activity';
import { renderCourses, renderOutline, renderSearch } from '../render/courses';
import { renderDueList } from '../render/due';
import { renderDueByCourse } from '../render/due-course';
import { renderGrades } from '../render/grades';
import {
  activityOut,
  courseOutlineOut,
  dueItemsOut,
  gradesOut,
  listCoursesOut,
  searchContentOut,
} from '../schemas/courses';
import { defineTool, id, limit, READ_HINTS } from './define';

/** Items the user marked "not mine" are left out of the list (their count is noted). */
function withoutNotMine(list: DueList): DueList {
  const keep = (i: DueItem) => !isNotMine(i);
  return { ...list, items: list.items.filter(keep), otherCourses: list.otherCourses.filter(keep) };
}

const DUE_KINDS: [DueKind, ...DueKind[]] = ['assign', 'quiz', 'questionnaire', 'forum', 'lesson', 'workshop', 'other'];

const getDueItemsTool = defineTool({
  name: 'get_due_items',
  title: 'Assignments & deadlines',
  description:
    "Lists the user's assignments and deadlines from the Moodle calendar and from course pages (activities with no Moodle deadline, and dates written in course text, marked verify). " +
    'Grouped by date (Overdue / Today / Tomorrow / Next 7 days / Later) or by course when group_by=course. ' +
    'Submitted items stay in their group struck through (~~name~~ ✓ submitted); drafts, unfinished attempts and reopened work are tagged as not submitted. ' +
    'Forums count as submitted once the user has posted in them (posted late = after the deadline); items the user marked done count as submitted too. ' +
    'Use this first for what is due, what to work on, or missed work. Times are JST; a deadline at 00:00 is the previous day 24:00. Lines include the cmid for get_activity. Item key for mark_due_item: the key printed at the end of the line when shown (tx:…), otherwise cm:<cmid>. ' +
    'Pass kinds to list only some types; include_submitted=false hides handed-in items; items marked "not mine" are hidden unless include_hidden.',
  annotations: READ_HINTS,
  input: z.object({
    days_ahead: z
      .number()
      .int()
      .min(1)
      .max(120)
      .describe('How many days ahead to look. Default 14, max 120.')
      .optional(),
    overdue_days: z
      .number()
      .int()
      .min(0)
      .max(60)
      .describe('How many days back to include overdue items. Default 14, max 60.')
      .optional(),
    course_id: id('Only items of this course (see list_courses).').optional(),
    kinds: z
      .array(z.enum(DUE_KINDS))
      .min(1)
      .describe('Only these kinds of items, e.g. ["assign","quiz"]. Omit for all kinds.')
      .optional(),
    include_submitted: z
      .boolean()
      .describe(
        'Include items already handed in, struck through in their date or course group. Default true; false hides them.',
      )
      .optional(),
    include_hidden: z
      .boolean()
      .describe('Also list items the user marked "not mine" (tagged). Default false.')
      .optional(),
    refresh: z
      .boolean()
      .describe(
        'Read every submission status from Moodle now. Default false: a status read in the last 10 minutes is reused (the footer says when).',
      )
      .optional(),
    group_by: z
      .enum(['date', 'course'])
      .describe(
        "How to group the markdown. 'date' (default): Overdue / Today / Tomorrow / Next 7 days / Later. " +
          "'course': one section per course with counts overdue / to do / draft / submitted.",
      )
      .optional(),
  }),
  output: dueItemsOut,
  async run(ctx, a) {
    const r = await getDueItems(ctx, {
      daysAhead: a.days_ahead,
      overdueDays: a.overdue_days,
      courseId: a.course_id,
      kinds: a.kinds,
      includeSubmitted: a.include_submitted,
      refresh: a.refresh,
    });
    const list = a.include_hidden ? r : withoutNotMine(r);
    const hidden = r.items.length + r.otherCourses.length - list.items.length - list.otherCourses.length;
    const view = { stdio: ctx.mode === 'stdio', kinds: a.kinds, includeSubmitted: a.include_submitted, hidden };
    const render = a.group_by === 'course' ? renderDueByCourse : renderDueList;
    return { text: render(list, view), data: { ...list, hidden } };
  },
});

const listCoursesTool = defineTool({
  name: 'list_courses',
  title: 'Courses',
  description:
    "Lists the user's Moodle courses with their course_id (needed by get_course, get_grades and the filters of other tools). " +
    'By default only the user\'s own courses this term (scope "mine"); scope "all" also shows every other enrolled course, which is how to pick candidates. ' +
    'Until the user has confirmed their courses the list is only a suggestion: ask them, then call set_my_courses.',
  annotations: READ_HINTS,
  input: z.object({
    scope: z
      .enum(['mine', 'all'])
      .describe("mine (default): the user's courses this term. all: also the other enrolled courses.")
      .optional(),
  }),
  output: listCoursesOut,
  async run(ctx, a) {
    const scope = a.scope ?? 'mine';
    const [courses, { mode }] = await Promise.all([listCourses(ctx, { scope }), resolveScope(ctx)]);
    return { text: renderCourses(courses, { mode, scope }), data: { courses, mode, scope } };
  },
});

const getCourseTool = defineTool({
  name: 'get_course',
  title: 'Course outline',
  description:
    'Shows the sections and activities of one course (assignments, quizzes, forums, resources, videos, pages) with their cmid, dates, completion and file names. ' +
    'Use it to browse a course or to find a cmid; then call get_activity for details and file links. ' +
    'Pass section to see a single section of a long course.',
  annotations: READ_HINTS,
  input: z.object({
    course_id: id('Course id from list_courses.'),
    section: z
      .number()
      .int()
      .min(0)
      .describe('Only this section number (0 = the general section). Omit for all sections.')
      .optional(),
  }),
  output: courseOutlineOut,
  async run(ctx, a) {
    const r = await getCourseOutline(ctx, a.course_id, { sectionNumber: a.section });
    return { text: renderOutline(r), data: r };
  },
});

const searchCourseContentTool = defineTool({
  name: 'search_course_content',
  title: 'Search course content',
  description:
    "Searches activity names, section names and file names across the user's courses (or one course) and returns matching activities with their cmid. " +
    'Use it when the user asks for a lecture, slide, reading or assignment by topic or title. ' +
    'It matches names only, not the text inside files; the index refreshes automatically.',
  annotations: READ_HINTS,
  input: z.object({
    query: z
      .string()
      .min(1)
      .max(200)
      .describe('Words to look for, e.g. "week 3 slides" or a file name. Case-insensitive.'),
    course_id: id('Restrict the search to this course.').optional(),
    limit: limit('Maximum number of hits. Default 20.', 50).optional(),
  }),
  output: searchContentOut,
  async run(ctx, a) {
    const r = await searchCourseContent(ctx, a.query, { courseId: a.course_id, limit: a.limit });
    return { text: renderSearch(r, a.query), data: r };
  },
});

const getActivityTool = defineTool({
  name: 'get_activity',
  title: 'Activity details',
  description:
    "Returns the full detail of one activity by cmid: for assignments the instructions, dates, accepted submission types and limits, the user's submission status and feedback; " +
    'for quizzes the dates, attempts and grades; for attendance the session summary and recent sessions; ' +
    "for questionnaires (アンケート) the window, the user's status and every question with its choices and the user's own answers; " +
    'for forums recent discussions; for resources, pages and folders the description, body and file links. ' +
    'Call it before answering questions about requirements or before preparing a submission.',
  annotations: READ_HINTS,
  input: z.object({ cmid: id('Course module id (cmid) shown in due items, course outlines and search results.') }),
  output: activityOut,
  async run(ctx, a) {
    const r = await getActivity(ctx, a.cmid);
    return { text: renderActivity(r), data: r };
  },
});

const getGradesTool = defineTool({
  name: 'get_grades',
  title: 'Grades',
  description:
    "Returns the user's grades. Pass course_id for per-course grades (collected from graded items, assignment feedback and quiz results); " +
    'Waseda hides the overall grade report, so without course_id the overview is usually empty and the result says so. ' +
    'Grades can only be read, never changed.',
  annotations: READ_HINTS,
  input: z.object({ course_id: id('Course id from list_courses. Recommended.').optional() }),
  output: gradesOut,
  async run(ctx, a) {
    const r = await getGrades(ctx, { courseId: a.course_id });
    return { text: renderGrades(r), data: r };
  },
});

export const courseTools = [
  getDueItemsTool,
  listCoursesTool,
  getCourseTool,
  searchCourseContentTool,
  getActivityTool,
  getGradesTool,
];
