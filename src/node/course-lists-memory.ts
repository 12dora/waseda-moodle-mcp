/** The local entry's course list copies (the D1 store's course_lists table, migration 0020); not persisted. */

import type { CourseListPart, CourseListRow } from '../core/context';

export class MemoryCourseLists {
  private readonly rows = new Map<number, CourseListRow>();

  get(userId: number): CourseListRow | null {
    const r = this.rows.get(userId);
    return r ? { ...r } : null;
  }

  /** Like the D1 store: a part left out keeps the stored one. */
  put(userId: number, parts: { courses?: CourseListPart; access?: CourseListPart }): void {
    const cur = this.rows.get(userId) ?? { courses: null, coursesAt: null, access: null, accessAt: null };
    const { courses, access } = parts;
    this.rows.set(userId, {
      courses: courses?.json ?? cur.courses,
      coursesAt: courses?.at ?? cur.coursesAt,
      access: access?.json ?? cur.access,
      accessAt: access?.at ?? cur.accessAt,
    });
  }

  delete(userId: number): void {
    this.rows.delete(userId);
  }
}
