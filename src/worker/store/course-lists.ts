/** The users' enrolled-course list copies (services/course-list.ts, migration 0020). One row per user. */

import type { Store } from '../../core/context';

interface ListRaw {
  courses: string | null;
  courses_at: number | null;
  access: string | null;
  access_at: number | null;
}

type CourseListMethods = Pick<Store, 'getCourseList' | 'putCourseList' | 'deleteCourseList'>;

export function courseListMethods(db: D1Database): CourseListMethods {
  return {
    async getCourseList(userId) {
      const r = await db
        .prepare('SELECT courses, courses_at, access, access_at FROM course_lists WHERE user_id = ?')
        .bind(userId)
        .first<ListRaw>();
      return r ? { courses: r.courses, coursesAt: r.courses_at, access: r.access, accessAt: r.access_at } : null;
    },

    // one statement; a part left out (NULL here) keeps the stored one
    async putCourseList(userId, { courses, access }) {
      await db
        .prepare(
          `INSERT INTO course_lists (user_id, courses, courses_at, access, access_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             courses = COALESCE(excluded.courses, courses), courses_at = COALESCE(excluded.courses_at, courses_at),
             access = COALESCE(excluded.access, access), access_at = COALESCE(excluded.access_at, access_at)`,
        )
        .bind(userId, courses?.json ?? null, courses?.at ?? null, access?.json ?? null, access?.at ?? null)
        .run();
    },

    async deleteCourseList(userId) {
      await db.prepare('DELETE FROM course_lists WHERE user_id = ?').bind(userId).run();
    },
  };
}
