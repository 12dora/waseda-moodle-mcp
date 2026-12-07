-- Round p1 (PD): get_due_items reads less from Moodle.
--
-- due_statuses: the user's progress on a due item (assignment submission, quiz attempts, questionnaire answer, forum
-- posted) as the last listing read it, per user and activity (cmid). A listing uses a row for at most 10 minutes
-- (owner decision 2026-12-07); get_due_items refresh=true reads them all again. kind: assign / quiz / questionnaire /
-- forum. status_json: the DueSubmission JSON; NULL = a tombstone: the user's own write through this service
-- (confirm_action) changed the item. gen: the row's write generation, no clocks involved: an invalidation sets the
-- tombstone and adds 1; a listing stores its answer only while gen is still the value it read before reading Moodle,
-- so a listing that started before the write can never store its older answer. cmid 0 (kind forum) is the forum
-- mark: its gen counts the user's forum posts through this service; forum rows carry the mark's gen as it was when
-- their read started and are used only while it is unchanged (one posts page answers every forum).
-- checked_at: epoch ms when the read that produced the row started (only the 10-minute age uses it). The daily purge
-- deletes rows older than a day except the forum marks; deleting the account deletes them all.
CREATE TABLE IF NOT EXISTS due_statuses (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cmid INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status_json TEXT,
  checked_at INTEGER NOT NULL,
  gen INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, cmid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_due_statuses_checked ON due_statuses (checked_at);

-- announcement_mentions: deadlines found in a course's recent announcements (news forum), per user and course, so
-- get_due_items does not read forum pages while the copy is at most 2 hours old (older: read live, then stored).
-- The scheduled sweep and live reads store them. mentions_json: JSON array of the mentions (discussion link, subject,
-- deadline, evidence, posted time); [] = the course has no announcement forum or no recent deadline in it.
-- read_at: epoch ms of the read. The daily purge deletes rows older than 2 days; deleting the account deletes them too.
CREATE TABLE IF NOT EXISTS announcement_mentions (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL,
  mentions_json TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, course_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_announcement_mentions_read ON announcement_mentions (read_at);
