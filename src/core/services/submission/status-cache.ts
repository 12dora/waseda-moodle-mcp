/**
 * Stored submission statuses (migration 0021; owner decision 2026-12-07): a due listing uses the status a listing read
 * at most STATUS_MAX_AGE_MS ago instead of reading Moodle again (on the web channel every status read is a serialised
 * page). Freshness: the row's read started at most 10 minutes ago, and nothing this service wrote changed the item
 * since. Invalidation, without comparing clocks across isolates: confirm_action of a submission or questionnaire turns
 * its cmid's row into a tombstone and bumps its generation; a forum post (new discussion, reply, deletion) bumps the
 * forum mark's generation (one posts page answers every forum). A listing reads the generations before it reads
 * Moodle and stores its answers under them: the store refuses a non-forum row whose generation moved meanwhile, and a
 * forum row carrying an older mark generation is never used. Miss (no row, too old, tombstone, no store support, a
 * failing read): the status is read live, as before. Work done in Moodle itself shows up after at most 10 minutes;
 * get_due_items refresh=true reads every status live.
 */

import type { ServiceContext } from '../../context';
import type { StatusKind, StoredDueStatus } from '../../due-cache-store';
import { nowMs } from '../../time';
import type { ActionKind, DueItem, DueSubmission } from '../../types';
import type { WebStatusMode } from './web-status';

/** How long a stored status answers (owner decision: 10 minutes). */
export const STATUS_MAX_AGE_MS = 10 * 60_000;

/** The row that marks the user's last forum post through this service (no activity has cmid 0). */
const FORUM_MARK_CMID = 0;

export interface StatusTarget {
  cmid: number;
  kind: StatusKind;
}

interface Recalled {
  status: DueSubmission;
  /** When the read that produced it started (epoch ms). */
  at: number;
}

type Known = StoredDueStatus & { status: DueSubmission };

function usable(row: StoredDueStatus, t: StatusTarget, now: number, forumGen: number): row is Known {
  if (row.status === null || row.kind !== t.kind) return false;
  const age = now - row.checkedAt;
  if (age < 0 || age > STATUS_MAX_AGE_MS) return false;
  return t.kind !== 'forum' || row.gen === forumGen;
}

/** What one D1 read before the live read gives: the answering statuses and the generations to store under. */
export interface StatusRecall {
  hits: Map<number, Recalled>;
  /** Each target's row generation as read (absent = no row = 0). */
  gens: ReadonlyMap<number, number>;
  /** The forum mark's generation as read (0 = never posted through this service, or unknown). */
  forumGen: number;
}

const EMPTY_RECALL: StatusRecall = { hits: new Map(), gens: new Map(), forumGen: 0 };

/** When each stored status used in this request was read (cmid → epoch ms); live reads are not listed. */
const recalledAt = new WeakMap<ServiceContext, Map<number, number>>();

function noteRecalled(ctx: ServiceContext, hits: ReadonlyMap<number, Recalled>): void {
  if (hits.size === 0) return;
  const times = recalledAt.get(ctx) ?? new Map<number, number>();
  for (const [cmid, hit] of hits) times.set(cmid, hit.at);
  recalledAt.set(ctx, times);
}

/**
 * The oldest stored status (epoch ms) among the items that carry one, or null when every status was read live in
 * this request (or none was checked).
 */
export function oldestStoredStatus(ctx: ServiceContext, items: readonly DueItem[]): number | null {
  const times = recalledAt.get(ctx);
  if (!times) return null;
  let oldest: number | null = null;
  for (const item of items) {
    const at = item.cmid !== null && item.submission !== null ? times.get(item.cmid) : undefined;
    if (at !== undefined && (oldest === null || at < oldest)) oldest = at;
  }
  return oldest;
}

/**
 * One D1 read for the targets: the stored statuses that still answer (none with `use` false: refresh) and the
 * generations the live reads are stored under. Any failure: no hits, generation 0 (a tombstone is then still kept,
 * a forum row stored under 0 is not used after a post).
 */
export async function recallStatuses(
  ctx: ServiceContext,
  targets: readonly StatusTarget[],
  use = true,
): Promise<StatusRecall> {
  if (targets.length === 0) return EMPTY_RECALL;
  let rows: StoredDueStatus[] | undefined;
  try {
    rows = await ctx.store.getDueStatuses?.(ctx.user.id);
  } catch (e) {
    console.error('[waseda-moodle] stored statuses read failed:', e instanceof Error ? e.name : typeof e);
    return EMPTY_RECALL;
  }
  if (!rows) return EMPTY_RECALL;
  const now = nowMs();
  const byCmid = new Map(rows.map((r) => [r.cmid, r]));
  const forumGen = byCmid.get(FORUM_MARK_CMID)?.gen ?? 0;
  const hits = new Map<number, Recalled>();
  const gens = new Map<number, number>();
  for (const t of targets) {
    const row = byCmid.get(t.cmid);
    if (!row) continue;
    gens.set(t.cmid, row.gen);
    if (use && usable(row, t, now, forumGen)) hits.set(t.cmid, { status: row.status, at: row.checkedAt });
  }
  noteRecalled(ctx, hits);
  return { hits, gens, forumGen };
}

/**
 * The live reads worth storing: known statuses only (null = unknown, read again next time). The light plan reads
 * questionnaires from the overview, where a saved draft looks unanswered: those are not stored.
 */
/** When the live read started, under which plan, and the generations read before it. */
interface Started {
  at: number;
  mode: WebStatusMode | undefined;
  recall: StatusRecall;
}

function storable(
  targets: readonly StatusTarget[],
  read: ReadonlyMap<number, DueSubmission | null>,
  started: Started,
): StoredDueStatus[] {
  const { gens, forumGen } = started.recall;
  return targets.flatMap((t): StoredDueStatus[] => {
    const status = read.get(t.cmid);
    if (!status || (started.mode === 'light' && t.kind === 'questionnaire')) return [];
    const gen = t.kind === 'forum' ? forumGen : (gens.get(t.cmid) ?? 0);
    return [{ cmid: t.cmid, kind: t.kind, status, checkedAt: started.at, gen }];
  });
}

/** Stores the live reads after the response (one D1 batch, 16 rows a statement; a failure costs a later live read). */
export function keepStatuses(
  ctx: ServiceContext,
  targets: readonly StatusTarget[],
  read: ReadonlyMap<number, DueSubmission | null>,
  started: Started,
): void {
  const rows = storable(targets, read, started);
  const put = ctx.store.putDueStatuses?.bind(ctx.store);
  if (rows.length === 0 || !put) return;
  // a store that throws before returning its promise must not fail the listing either
  ctx.defer(
    Promise.resolve()
      .then(() => put(ctx.user.id, rows))
      .catch(() => undefined),
  );
}

/** Writes that change whether the user posted in a forum. */
const FORUM_POST_KINDS: ReadonlySet<ActionKind> = new Set<ActionKind>([
  'forum_reply',
  'forum_discussion',
  'forum_post_delete',
]);

const SUBMISSION_KINDS: Partial<Record<ActionKind, StatusKind>> = {
  assign_submit: 'assign',
  questionnaire_submit: 'questionnaire',
};

function invalidated(kind: ActionKind, payload: Record<string, unknown>): StatusTarget | null {
  if (FORUM_POST_KINDS.has(kind)) return { cmid: FORUM_MARK_CMID, kind: 'forum' };
  const statusKind = SUBMISSION_KINDS[kind];
  const cmid = payload.cmid;
  if (!statusKind || typeof cmid !== 'number' || !Number.isSafeInteger(cmid) || cmid <= 0) return null;
  return { cmid, kind: statusKind };
}

/**
 * After an action ran (or may have): a submission or questionnaire answer invalidates its cmid's stored status, a
 * forum post every stored forum status (the mark's generation). Awaited, retried once; a lasting failure is logged
 * (the row then ends by age).
 */
export async function dropStatusesAfter(
  ctx: ServiceContext,
  kind: ActionKind,
  payload: Record<string, unknown>,
): Promise<void> {
  const target = invalidated(kind, payload);
  const invalidate = ctx.store.invalidateDueStatus?.bind(ctx.store);
  if (!target || !invalidate) return;
  const at = nowMs();
  try {
    await invalidate(ctx.user.id, target, at);
  } catch {
    await Promise.resolve()
      .then(() => invalidate(ctx.user.id, target, at))
      .catch((e) =>
        console.error('[waseda-moodle] status invalidation failed:', e instanceof Error ? e.name : typeof e),
      );
  }
}
