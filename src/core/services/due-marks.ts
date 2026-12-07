/**
 * The user's manual marks on due items (migration 0019): "done" (the item counts as handed in, like a submitted
 * assignment) and "not mine" (hidden from the due lists, the calendar feed and the counts). Set from the console and by
 * the agent (mark_due_item); nothing in Moodle changes. Keys come from the items themselves (services/due-key.ts).
 */

import type { ServiceContext } from '../context';
import { InvalidInput } from '../errors';
import { isoJst, nowMs } from '../time';
import type { DueItem, DueMark, DueMarkState } from '../types';
import { DUE_KEY_PATTERN } from './due-key';

/**
 * Marks kept per user; storing one more drops the oldest. Keys of past deadlines are never cleaned up otherwise (the
 * server cannot tell a finished term's key from a live one without reading Moodle), so the cap bounds the table.
 */
export const MAX_DUE_MARKS = 500;

const STATES: readonly DueMarkState[] = ['done', 'not_mine'];

type MarkContext = Pick<ServiceContext, 'store' | 'user'>;

/** One read per listing; best effort: without the marks the items are listed as Moodle has them. */
export async function loadDueMarks(ctx: MarkContext): Promise<Map<string, DueMark>> {
  try {
    const marks = await ctx.store.listDueMarks(ctx.user.id);
    return new Map(marks.map((m) => [m.key, m]));
  } catch (e) {
    console.error('[waseda-moodle] due marks read failed:', e instanceof Error ? e.name : typeof e);
    return new Map();
  }
}

/** "done" counts as handed in (Moodle's own submitted status, when it has one, is kept); never overdue then. */
function markedDone(item: DueItem, mark: DueMark): DueItem {
  const own = item.submission?.status === 'submitted' ? item.submission : null;
  const submission = own ?? {
    status: 'submitted' as const,
    canContinue: false,
    submittedAt: isoJst(mark.markedAt),
    graded: item.submission?.graded ?? false,
    note: null,
    via: 'manual' as const,
  };
  return { ...item, submission, overdue: false, mark: 'done' };
}

/** Applies the marks by key; unmarked items come back unchanged. */
export function applyDueMarks(items: readonly DueItem[], marks: ReadonlyMap<string, DueMark>): DueItem[] {
  if (marks.size === 0) return [...items];
  return items.map((item): DueItem => {
    const mark = marks.get(item.key);
    if (!mark) return item;
    return mark.state === 'done' ? markedDone(item, mark) : { ...item, mark: 'not_mine' };
  });
}

/** Items the user marked as not theirs: hidden from due lists, the calendar feed and the counts. */
export const isNotMine = (item: DueItem): boolean => item.mark === 'not_mine';

interface DueMarkResult {
  key: string;
  /** null = the mark was cleared. */
  state: DueMarkState | null;
}

/** Validates a key / state pair from the console or the agent. `state` null clears the mark. */
function parseMark(key: unknown, state: unknown): DueMarkResult {
  if (typeof key !== 'string' || !DUE_KEY_PATTERN.test(key)) {
    throw new InvalidInput('key must be a due item key such as "cm:123456" or "tx:1a2b3c" (from the due list).');
  }
  if (state !== null && !STATES.includes(state as DueMarkState)) {
    throw new InvalidInput('state must be "done", "not_mine" or null.');
  }
  return { key, state: state as DueMarkState | null };
}

/**
 * Stores or clears one mark (the Worker store also drops the user's console copies, which list the items) and audits
 * it. `actor` is the audit actor ("console" or `mcp:<source>`).
 */
export async function setDueMark(
  ctx: MarkContext,
  input: { key: unknown; state: unknown },
  actor: string,
): Promise<DueMarkResult> {
  const { key, state } = parseMark(input.key, input.state);
  const at = nowMs();
  if (state === null) await ctx.store.deleteDueMark(ctx.user.id, key);
  else await ctx.store.putDueMark(ctx.user.id, { key, state, markedAt: at });
  await ctx.store.audit({ userId: ctx.user.id, at, actor, action: 'settings:due_mark', detail: { key, state } });
  return { key, state };
}
