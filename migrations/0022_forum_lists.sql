-- Round p1 (PE): list_discussions reuses a forum's discussion list while the forum is unchanged. One row per user and
-- forum activity (cmid) holds the list of the forum's first page as the view page showed it (JSON array of the
-- discussions as the web channel answers mod_forum_get_forum_discussions; no message bodies). num_discussions: the
-- course overview's discussion count when the list was read; the next list_discussions re-reads the forum when the
-- overview shows another count or the row is older than 10 minutes (replies inside existing discussions do not change
-- the count). complete: the list holds every discussion of the forum (the read asked for more rows than it got).
-- fetched_at: epoch ms. The user's own writes and get_discussion (which marks posts read) delete the row (or all of
-- the user's rows); the daily purge deletes rows older than a day; deleting the account deletes them too.
CREATE TABLE IF NOT EXISTS forum_lists (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  forum_cmid INTEGER NOT NULL,
  num_discussions INTEGER NOT NULL,
  complete INTEGER NOT NULL,
  rows_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, forum_cmid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_forum_lists_fetched ON forum_lists (fetched_at);
