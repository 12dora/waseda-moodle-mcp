/** The local entry's manual due marks (the D1 store's due_marks table, migration 0019), kept with the state file. */

import { MAX_DUE_MARKS } from '../core/services/due-marks';
import type { DueMark } from '../core/types';

/** A persisted mark with its owner. */
export interface StoredDueMark extends DueMark {
  userId: number;
}

const keyOf = (userId: number, key: string) => `${userId}:${key}`;

export class MemoryDueMarks {
  private readonly rows = new Map<string, StoredDueMark>();

  /** `changed` persists the state (called after each write, not by restore / dropUser). */
  constructor(private readonly changed: () => void) {}

  /** Rows of the state file; a malformed one (hand-edited file) is skipped. */
  restore(rows: readonly StoredDueMark[] | undefined): void {
    for (const r of Array.isArray(rows) ? rows : []) {
      const valid = typeof r?.key === 'string' && Number.isInteger(r.userId) && Number.isFinite(r.markedAt);
      if (valid && (r.state === 'done' || r.state === 'not_mine')) this.rows.set(keyOf(r.userId, r.key), { ...r });
    }
  }

  snapshot(): StoredDueMark[] {
    return [...this.rows.values()].map((r) => ({ ...r }));
  }

  list(userId: number): DueMark[] {
    return [...this.rows.values()]
      .filter((r) => r.userId === userId)
      .map(({ key, state, markedAt }) => ({ key, state, markedAt }));
  }

  /** Like the D1 store: upsert, then only the user's newest MAX_DUE_MARKS stay. */
  put(userId: number, mark: DueMark): void {
    this.rows.set(keyOf(userId, mark.key), { ...mark, userId });
    const mine = [...this.rows.values()]
      .filter((r) => r.userId === userId)
      .sort((a, b) => b.markedAt - a.markedAt || a.key.localeCompare(b.key));
    for (const r of mine.slice(MAX_DUE_MARKS)) this.rows.delete(keyOf(userId, r.key));
    this.changed();
  }

  delete(userId: number, key: string): boolean {
    const deleted = this.rows.delete(keyOf(userId, key));
    if (deleted) this.changed();
    return deleted;
  }

  dropUser(userId: number): void {
    for (const [k, r] of this.rows) if (r.userId === userId) this.rows.delete(k);
  }
}
