/** Scope look-ups by course id that read the course list live when a stored copy lacks the course. */

import type { ServiceContext } from '../context';
import { refreshCourseList } from './course-list';
import { type CourseScope, resolveScope } from './scope';

/**
 * The scope, computed again from the live course list (once per request) when one of `ids` is missing from a stored
 * copy: a course enrolled since the copy was taken. Ids Moodle does not list either stay missing.
 */
export async function scopeIncluding(ctx: ServiceContext, ids: readonly number[]): Promise<CourseScope> {
  const scope = await resolveScope(ctx);
  const known = new Set(scope.courses.map((c) => c.id));
  if (ids.every((id) => known.has(id)) || !refreshCourseList(ctx)) return scope;
  return resolveScope(ctx, { recompute: true });
}
