/** The user's manual marks on due items (services/due-marks.ts, migration 0019). */

import type { Store } from '../../core/context';
import { MAX_DUE_MARKS } from '../../core/services/due-marks';
import type { DueMark, DueMarkState } from '../../core/types';

interface MarkRaw {
  item_key: string;
  state: string;
  marked_at: number;
}

type DueMarkMethods = Pick<Store, 'listDueMarks' | 'putDueMark' | 'deleteDueMark'>;

const isState = (s: string): s is DueMarkState => s === 'done' || s === 'not_mine';

export function dueMarkMethods(db: D1Database): DueMarkMethods {
  // the console lists the items with their marks: every change drops the user's stored answers (console-cache.ts)
  const clearCopies = (userId: number) => db.prepare('DELETE FROM console_cache WHERE user_id = ?').bind(userId);
  return {
    async listDueMarks(userId) {
      const { results } = await db
        .prepare('SELECT item_key, state, marked_at FROM due_marks WHERE user_id = ?')
        .bind(userId)
        .all<MarkRaw>();
      return results.flatMap((r): DueMark[] =>
        isState(r.state) ? [{ key: r.item_key, state: r.state, markedAt: r.marked_at }] : [],
      );
    },

    async putDueMark(userId, mark) {
      await db.batch([
        db
          .prepare(
            `INSERT INTO due_marks (user_id, item_key, state, marked_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id, item_key) DO UPDATE SET state = excluded.state, marked_at = excluded.marked_at`,
          )
          .bind(userId, mark.key, mark.state, mark.markedAt),
        // the cap (MAX_DUE_MARKS): the newest marks stay, the one just stored among them
        db
          .prepare(
            `DELETE FROM due_marks WHERE user_id = ? AND item_key NOT IN (
               SELECT item_key FROM due_marks WHERE user_id = ? ORDER BY marked_at DESC, item_key LIMIT ?)`,
          )
          .bind(userId, userId, MAX_DUE_MARKS),
        clearCopies(userId),
      ]);
    },

    async deleteDueMark(userId, key) {
      const [deleted] = await db.batch([
        db.prepare('DELETE FROM due_marks WHERE user_id = ? AND item_key = ?').bind(userId, key),
        clearCopies(userId),
      ]);
      return (deleted?.meta.changes ?? 0) > 0;
    },
  };
}
