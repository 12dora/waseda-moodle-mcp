/**
 * Stored discussion lists (migration 0022): list_discussions re-reads a forum's view page only when the forum shows a
 * change. Web channel only (the web service answers a list in one call). A stored list answers a forum while
 *   - the course overview's discussion count is the one stored with it (a new or deleted discussion changes it),
 *   - it is at most FORUM_LIST_MAX_AGE_MS old (replies inside existing discussions and read marks do not change the
 *     count, so they show up after that time at the latest), and
 *   - it holds the rows asked for (or every discussion of the forum).
 * The user's own writes and get_discussion (it marks posts read) delete the stored lists. Anything else (no store
 * support, a failing query, a list that does not fit) is a miss: the forum is read live as before.
 */

import type { MoodleApi, ServiceContext } from '../context';
import type { StoredForumList } from '../forum-list-store';
import { nowMs } from '../time';
import type { ActionKind } from '../types';
import type { ForumRef, RawDiscussion } from './forums';

/** How long a stored list answers without a look at the forum. */
export const FORUM_LIST_MAX_AGE_MS = 10 * 60_000;

/** Which rows of a forum's list a caller wants: Moodle page `page` of `limit` rows. */
interface Want {
  limit: number;
  page: number;
}

interface ForumListCache {
  /** The wanted rows from the stored list when it still answers; null = read the forum. */
  lookup(ref: ForumRef, want: Want): RawDiscussion[] | null;
  /** Remembers a live read (only the first page is kept: it is the start of the list). */
  note(ref: ForumRef, want: Want, rows: RawDiscussion[]): void;
  /** Stores what `note` remembered, after the response (one D1 statement; failures are ignored). */
  flush(): void;
}

export const NO_FORUM_LIST_CACHE: ForumListCache = {
  lookup: () => null,
  note: () => undefined,
  flush: () => undefined,
};

function answers(stored: StoredForumList, ref: ForumRef, want: Want, now: number): boolean {
  if (ref.numDiscussions === null || stored.numDiscussions !== ref.numDiscussions) return false;
  const age = now - stored.fetchedAt;
  if (age < 0 || age > FORUM_LIST_MAX_AGE_MS) return false;
  return stored.complete || stored.rows.length >= (want.page + 1) * want.limit;
}

/**
 * The stored lists of `refs` (the forums a call may read; one D1 query), as a cache for that call. D1 use per call: one
 * read, and one write when a forum was read live.
 */
export async function openForumListCache(
  ctx: ServiceContext,
  api: MoodleApi,
  refs: readonly ForumRef[],
): Promise<ForumListCache> {
  const { store } = ctx;
  if (api.channel !== 'web' || typeof store.getForumLists !== 'function' || typeof store.putForumLists !== 'function') {
    return NO_FORUM_LIST_CACHE;
  }
  const get = store.getForumLists.bind(store);
  const put = store.putForumLists.bind(store);
  const cmids = refs.flatMap((r) => (r.cmid !== null && r.numDiscussions !== null ? [r.cmid] : []));
  let stored: StoredForumList[];
  try {
    stored = await get(ctx.user.id, cmids);
  } catch {
    return NO_FORUM_LIST_CACHE; // a miss, not an error
  }
  const byCmid = new Map(stored.map((s) => [s.forumCmid, s]));
  const fresh = new Map<number, StoredForumList>();
  return {
    lookup(ref, want) {
      const s = ref.cmid === null ? undefined : byCmid.get(ref.cmid);
      if (!s || !answers(s, ref, want, nowMs())) return null;
      return s.rows.slice(want.page * want.limit, (want.page + 1) * want.limit) as RawDiscussion[];
    },
    note(ref, want, rows) {
      if (want.page !== 0 || ref.cmid === null || ref.numDiscussions === null) return;
      const complete = rows.length < want.limit || rows.length >= ref.numDiscussions;
      const numDiscussions = ref.numDiscussions;
      fresh.set(ref.cmid, { forumCmid: ref.cmid, numDiscussions, complete, rows, fetchedAt: nowMs() });
    },
    flush() {
      if (fresh.size === 0) return;
      const lists = [...fresh.values()];
      ctx.defer(put(ctx.user.id, lists).catch(() => undefined));
    },
  };
}

/** The user's stored list of forum `cmid`, or of every forum without it; best effort (the age limit ends a miss). */
export async function dropForumLists(ctx: ServiceContext, cmid?: number): Promise<void> {
  try {
    await ctx.store.dropForumLists?.(ctx.user.id, cmid);
  } catch {
    // the stored lists end by age at the latest
  }
}

/** Action kinds that change what a discussion list shows (new, edited or deleted posts, read marks). */
const LIST_CHANGING_KINDS: ReadonlySet<ActionKind> = new Set([
  'forum_reply',
  'forum_discussion',
  'forum_post_edit',
  'forum_post_delete',
  'mark_read',
]);

/** After an action ran (or may have): its kind decides whether the stored lists go. */
export async function dropForumListsAfter(ctx: ServiceContext, kind: ActionKind): Promise<void> {
  if (LIST_CHANGING_KINDS.has(kind)) await dropForumLists(ctx);
}
