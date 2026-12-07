-- Round p1: the user's enrolled-course list as Moodle answered it (services/course-list.ts), so tools skip the slow
-- timeline call while a copy is fresh (owner decision 2026-12-07: at most 1 h old; the hourly sweep re-reads it).
-- courses: JSON array of the timeline courses (core_course_get_enrolled_courses_by_timeline_classification,
-- allincludinghidden) trimmed to the fields the scope reads; courses_at: when Moodle answered it (epoch ms).
-- access: JSON array of [course id, lastaccess unix s]; access_at likewise. A part is NULL until first stored.
-- A connect deletes the row; deleting the account deletes it too.
CREATE TABLE IF NOT EXISTS course_lists (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  courses TEXT,
  courses_at INTEGER,
  access TEXT,
  access_at INTEGER
);
