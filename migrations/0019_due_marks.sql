-- Round 17: the user's manual marks on due items, set in the console and by the agent (mark_due_item). 'done' = the
-- item counts as handed in (like a submitted assignment: not overdue, left out of the calendar feed); 'not_mine' = the
-- item is not the user's task (hidden from the due lists, the feed and the counts). Nothing in Moodle changes.
-- item_key: the due item's stable key (services/due-key.ts): `cm:<cmid>`, or `tx:<hash>` for text mentions and items
-- without a cmid. marked_at: epoch ms of the last change. At most 500 marks per user: storing one more drops the
-- oldest (keys of past deadlines are never cleaned up otherwise). Clearing a mark deletes its row; deleting the
-- account deletes them all. A change also deletes the user's console_cache copies (they list the items).
CREATE TABLE IF NOT EXISTS due_marks (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('done', 'not_mine')),
  marked_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, item_key)
) WITHOUT ROWID;
-- the console's stored answers predate the items' key / mark fields: drop them so the console never shows an item it
-- cannot mark (each is computed again on the next console read)
DELETE FROM console_cache;
