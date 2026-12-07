/**
 * Where an activity lives, for getActivity. Web channel: a fresh stored snapshot (sweep/stored.ts) gives course, kind
 * and name, and the course-format state (core_courseformat_get_state: read-only ajax, not queued behind the
 * session's page requests, shared with the loaders that read the course contents) proves the user may still see the
 * module now. That replaces core_course_get_module (a lock-taking ajax) plus the activity's view page. Any doubt
 * (no fresh snapshot, hidden there, the state does not list the module as visible to the user or names another kind,
 * the state cannot be read) → Moodle's lookup as before, which refuses modules the user cannot see.
 */

import type { MoodleApi, ServiceContext } from '../../context';
import { MoodleError } from '../../errors';
import type { WebSession } from '../../moodle/web/types';
import { isObj } from '../../moodle/wire';
import { type CourseModuleInfo, getCourseModule } from '../shared';
import { findStoredModule } from '../sweep/stored';

/** Kinds whose real instance id only the forum pages know (elsewhere the web channel uses the cmid). */
const REAL_INSTANCE = new Set(['forum', 'hsuforum']);

/** The state's entry for `cmid` says the user can see it and that it is a `modname`. Unreadable = false. */
async function stateShows(web: WebSession, courseId: number, cmid: number, modname: string): Promise<boolean> {
  let raw: unknown;
  try {
    raw = await web.ajax<unknown>('core_courseformat_get_state', { courseid: courseId });
  } catch (e) {
    if (e instanceof MoodleError) return false;
    throw e;
  }
  let state: unknown = raw;
  try {
    if (typeof raw === 'string') state = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isObj(state) || !Array.isArray(state.cm)) return false;
  const cm = state.cm.find((c: unknown) => isObj(c) && Number(c.id) === cmid);
  return isObj(cm) && cm.uservisible !== false && cm.module === modname;
}

export async function locateModule(ctx: ServiceContext, api: MoodleApi, cmid: number): Promise<CourseModuleInfo> {
  const stored = api.channel === 'web' && api.web ? await findStoredModule(ctx, cmid) : null;
  if (!stored || !api.web || !(await stateShows(api.web, stored.courseId, cmid, stored.module.t))) {
    return getCourseModule(api, cmid);
  }
  const { courseId, module } = stored;
  // a forum's instance stays unknown (0): its loader matches by cmid
  const instance = REAL_INSTANCE.has(module.t) ? 0 : cmid;
  return { cmid, courseId, modname: module.t, instance, name: module.N ?? module.n };
}
