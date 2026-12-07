/** Stored forum discussion lists (migration 0022, core/forum-list-store.ts). */

import type { ForumListMethods, StoredForumList } from '../../core/forum-list-store';
import { parseJson, toJson } from './rows';

interface ListRaw {
  forum_cmid: number;
  num_discussions: number;
  complete: number;
  rows_json: string;
  fetched_at: number;
}

/** Most lists one INSERT carries (6 bound values each, D1 allows 100 per statement); a call lists at most 15 forums. */
const LISTS_PER_STATEMENT = 15;

function toList(r: ListRaw): StoredForumList[] {
  const rows = parseJson<unknown>(r.rows_json, null);
  if (!Array.isArray(rows)) return [];
  const complete = r.complete === 1;
  return [{ forumCmid: r.forum_cmid, numDiscussions: r.num_discussions, complete, rows, fetchedAt: r.fetched_at }];
}

export function forumListMethods(db: D1Database): Required<ForumListMethods> {
  return {
    async getForumLists(userId, cmids) {
      if (cmids.length === 0) return [];
      const marks = cmids.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT forum_cmid, num_discussions, complete, rows_json, fetched_at FROM forum_lists
           WHERE user_id = ? AND forum_cmid IN (${marks})`,
        )
        .bind(userId, ...cmids)
        .all<ListRaw>();
      return results.flatMap(toList);
    },

    async putForumLists(userId, lists) {
      const statements: D1PreparedStatement[] = [];
      for (let i = 0; i < lists.length; i += LISTS_PER_STATEMENT) {
        const chunk = lists.slice(i, i + LISTS_PER_STATEMENT);
        const values = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
        const args = chunk.flatMap((l) => [
          userId,
          l.forumCmid,
          l.numDiscussions,
          l.complete ? 1 : 0,
          toJson(l.rows),
          l.fetchedAt,
        ]);
        statements.push(
          db
            .prepare(
              `INSERT INTO forum_lists (user_id, forum_cmid, num_discussions, complete, rows_json, fetched_at)
               VALUES ${values}
               ON CONFLICT(user_id, forum_cmid) DO UPDATE SET num_discussions = excluded.num_discussions,
                 complete = excluded.complete, rows_json = excluded.rows_json, fetched_at = excluded.fetched_at`,
            )
            .bind(...args),
        );
      }
      if (statements.length > 0) await db.batch(statements);
    },

    async dropForumLists(userId, cmid) {
      const statement =
        cmid === undefined
          ? db.prepare('DELETE FROM forum_lists WHERE user_id = ?').bind(userId)
          : db.prepare('DELETE FROM forum_lists WHERE user_id = ? AND forum_cmid = ?').bind(userId, cmid);
      await statement.run();
    },
  };
}
