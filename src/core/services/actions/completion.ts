/**
 * Manual activity completion toggles. The state: ws core_completion_get_activities_completion_status; web the
 * activity's course-page snippet (no page view). The change: core_completion_update_activity_completion_status_manually
 * (ajax-enabled, both channels).
 */

import type { MoodleApi, ServiceContext } from '../../context';
import { InvalidInput, NeedsReconnect, NotFound } from '../../errors';
import { decodeEntities } from '../../html';
import { parseCmItem } from '../../moodle/web/parse/course-page';
import type { WebSession } from '../../moodle/web/types';
import type { ActionPreview } from '../../types';
import { listAllCourses } from '../courses';
import {
  type ActionOutcome,
  assertWriteAllowed,
  isRec,
  num,
  positiveInt,
  type Raw,
  refusal,
  savePreview,
  str,
} from './shared';

export interface PrepareCompletionInput {
  cmid: number;
  completed: boolean;
}

type CompletionPayload = {
  cmid: number;
  completed: boolean;
  url: string;
};

const AUTOMATIC = 'Completion of this activity is tracked automatically; it cannot be set by hand.';

/** Activities that count once handed in: a manual mark does not hand anything in. */
const HANDED_IN: Record<string, string> = {
  assign: 'the assignment',
  quiz: 'the quiz',
  questionnaire: 'the questionnaire answers',
};

interface CourseModule {
  courseId: number;
  name: string;
  modname: string;
}

async function loadModule(api: MoodleApi, cmid: number): Promise<CourseModule> {
  const res = await api.call<Raw>('core_course_get_course_module', { cmid });
  const cm = isRec(res.cm) ? res.cm : null;
  const courseId = cm ? num(cm.course) : null;
  if (!cm || courseId === null) throw new NotFound('Activity not found.');
  const name = str(cm.name);
  return {
    courseId,
    name: name ? decodeEntities(name) : `activity ${cmid}`,
    modname: str(cm.modname) ?? 'course',
  };
}

/** Whether the activity is currently complete; throws unless completion is tracked manually. */
async function manualCompletionState(api: MoodleApi, courseId: number, cmid: number): Promise<boolean> {
  const res = await api.call<Raw>(
    'core_completion_get_activities_completion_status',
    { courseid: courseId, userid: api.moodleUserId },
    { cmid },
  );
  const statuses = Array.isArray(res.statuses) ? res.statuses : [];
  const entry = statuses.find((s): s is Raw => isRec(s) && num(s.cmid) === cmid);
  const tracking = entry ? num(entry.tracking) : null;
  if (!entry || (tracking !== 1 && tracking !== 2)) {
    throw new InvalidInput('This activity has no completion tracking.');
  }
  if (tracking === 2) {
    throw new InvalidInput(AUTOMATIC);
  }
  return (num(entry.state) ?? 0) > 0;
}

async function courseNameOf(ctx: ServiceContext, courseId: number): Promise<string> {
  const fallback = `course ${courseId}`;
  try {
    const courses = await listAllCourses(ctx, [courseId]);
    return courses.find((c) => c.id === courseId)?.name ?? fallback;
  } catch (e) {
    if (e instanceof NeedsReconnect) throw e;
    return fallback;
  }
}

interface CurrentState {
  cm: Pick<CourseModule, 'name' | 'modname'>;
  wasDone: boolean;
  /** ` (course name)` when known. */
  where: string;
}

/**
 * Web channel: the activity's own course-page snippet (ajax core_course_get_module) carries its name and manual
 * toggle. Opening the activity page instead would count as a view, which on Waseda marks a resource done by itself.
 */
async function webState(web: WebSession, cmid: number): Promise<CurrentState> {
  const html = await web.ajax<unknown>('core_course_get_module', { id: cmid });
  const cm = typeof html === 'string' ? parseCmItem(html) : null;
  if (!cm) throw new NotFound('Activity not found.');
  if (cm.tracking === 0) throw new InvalidInput('This activity has no completion tracking.');
  if (cm.tracking === 2) throw new InvalidInput(AUTOMATIC);
  return { cm: { name: cm.name || `activity ${cmid}`, modname: cm.modname }, wasDone: cm.done, where: '' };
}

async function currentState(ctx: ServiceContext, api: MoodleApi, cmid: number): Promise<CurrentState> {
  if (api.web) return webState(api.web, cmid);
  const cm = await loadModule(api, cmid);
  const wasDone = await manualCompletionState(api, cm.courseId, cmid);
  return { cm, wasDone, where: ` (${await courseNameOf(ctx, cm.courseId)})` };
}

export async function prepareCompletion(ctx: ServiceContext, input: PrepareCompletionInput): Promise<ActionPreview> {
  assertWriteAllowed(ctx);
  const cmid = positiveInt(input.cmid, 'cmid');
  if (typeof input.completed !== 'boolean') throw new InvalidInput('completed must be true or false.');
  const api = await ctx.moodle();
  const { cm, wasDone, where } = await currentState(ctx, api, cmid);
  const state = input.completed ? 'complete' : 'incomplete';
  const handedIn = input.completed ? HANDED_IN[cm.modname] : undefined;
  const payload: CompletionPayload = {
    cmid,
    completed: input.completed,
    url: `${api.baseUrl}/mod/${cm.modname}/view.php?id=${cmid}`,
  };
  return savePreview(ctx, {
    kind: 'completion',
    title: `Mark '${cm.name}' ${state}`,
    details: [`Activity: ${cm.name}${where}`, `Mark as: ${input.completed ? 'complete' : 'not complete'}`],
    warnings: [
      ...(wasDone === input.completed ? [`It is already marked ${state}.`] : []),
      ...(handedIn ? [`Marking it done does not submit ${handedIn}.`] : []),
    ],
    payload,
  });
}

export async function executeCompletion(api: MoodleApi, payload: Raw): Promise<ActionOutcome> {
  const p = payload as CompletionPayload;
  const res = await api.call<Raw>('core_completion_update_activity_completion_status_manually', {
    cmid: p.cmid,
    completed: p.completed,
  });
  if (isRec(res) && res.status === false) throw refusal('did not change the completion state', res);
  return { message: p.completed ? 'Marked complete.' : 'Marked incomplete.', url: p.url };
}
