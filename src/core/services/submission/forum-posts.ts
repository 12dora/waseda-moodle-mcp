/**
 * Forum deadlines on the web channel: a forum counts as done once the user has ANY post in it (a new discussion or a
 * reply), at any time; it is done late when none of them is at or before the deadline. Read from the user's posts page
 * (`/mod/forum/user.php`, discover/my-posts.ts; newest first, no read-state side effect) WITHOUT the course filter:
 * filtered to a course, Moodle prints the post headings without their course/forum links, so no post could be matched
 * to its forum (seen live 2026-12-07). One page answers the forums of every course, so the status planner
 * (web-status.ts) gives all forum targets one read. A second page is read only for a forum still unmatched while page 1
 * reaches back less than LOOKBACK before its deadline (an older post is unlikely to be the answer to it), and only
 * while the status plan has pages to spare. A forum without a matching post on the pages read is `none` (known not
 * posted), unless the pages it needed were not all read (cutShort): then it stays unchecked (null). Only standard
 * forums come here (mod_hsuforum posts are not on this page; submission/index.ts leaves them out).
 */

import type { MoodleApi } from '../../context';
import { isoJst, toMs } from '../../time';
import type { DueSubmission, IsoJst } from '../../types';
import { webSessionOf } from '../activity/web';
import { myPostsPath } from '../discover/my-posts';
import { parsePostsPage } from '../discover/posts-page';
import type { MyPost } from '../discover/types';

export interface ForumEntry {
  cmid: number;
  dueAt: IsoJst | null;
}

/** Pages the status plan did not use: a second posts page takes one. */
export interface SparePages {
  pages: number;
}

type Status = [number, DueSubmission | null];

const PER_PAGE = 50;
const LOOKBACK_MS = 60 * 86_400_000;

interface PostsRead {
  posts: MyPost[];
  more: boolean;
}

async function readPage(api: MoodleApi, page: number): Promise<PostsRead | null> {
  try {
    const html = (await webSessionOf(api).page(myPostsPath(api, undefined, page, PER_PAGE))).html;
    const parsed = parsePostsPage(html);
    return { posts: parsed.posts, more: parsed.linkedPages.includes(page + 1) };
  } catch {
    return null;
  }
}

const postTimes = (posts: readonly MyPost[]): number[] =>
  posts.flatMap((p) => (p.postedAt === null ? [] : [toMs(p.postedAt)]));

/** Page 1 may not reach back far enough for this forum: its oldest post is newer than the deadline - LOOKBACK. */
function needsOlder(entry: ForumEntry, first: PostsRead, matched: ReadonlySet<number>): boolean {
  if (matched.has(entry.cmid)) return false;
  const times = postTimes(first.posts);
  if (times.length === 0) return false;
  const since = entry.dueAt === null ? Number.NEGATIVE_INFINITY : toMs(entry.dueAt) - LOOKBACK_MS;
  return Math.min(...times) > since;
}

/** The user's posts in one forum (at least one): submitted, late when none is at or before the deadline. */
function postedState(posts: readonly MyPost[], dueAt: IsoJst | null): DueSubmission {
  const times = postTimes(posts);
  const first = times.length > 0 ? Math.min(...times) : null;
  const due = dueAt === null ? null : toMs(dueAt);
  // a post without a readable time may be on time: only known times make it late
  const late = due !== null && times.length === posts.length && times.every((t) => t > due);
  return {
    status: 'submitted',
    canContinue: false,
    submittedAt: first === null ? null : isoJst(first),
    graded: false,
    note: null,
    via: 'forum_posts',
    late,
  };
}

const NOT_POSTED: DueSubmission = {
  status: 'none',
  canContinue: true,
  submittedAt: null,
  graded: false,
  note: null,
  via: 'forum_posts',
};

/**
 * The statuses of the forum entries (filled while planning: later targets join the one posts read). An unreadable
 * first page leaves them all unchecked (null).
 */
export async function forumPostsStatus(
  api: MoodleApi,
  spare: SparePages,
  entries: readonly ForumEntry[],
): Promise<Status[]> {
  const first = await readPage(api, 0);
  if (!first) return entries.map(({ cmid }): Status => [cmid, null]);
  const posts = [...first.posts];
  const matched = new Set(posts.flatMap((p) => (p.forumCmid === null ? [] : [p.forumCmid])));
  const older = first.more ? entries.filter((e) => needsOlder(e, first, matched)) : [];
  let second: PostsRead | null = null;
  if (older.length > 0 && spare.pages > 0) {
    spare.pages--;
    second = await readPage(api, 1);
    posts.push(...(second?.posts ?? []));
  }
  const olderCmids = new Set(older.map((e) => e.cmid));
  return entries.map((entry): Status => {
    const mine = posts.filter((p) => p.forumCmid === entry.cmid);
    if (mine.length > 0) return [entry.cmid, postedState(mine, entry.dueAt)];
    return [entry.cmid, olderCmids.has(entry.cmid) && cutShort(entry, second) ? null : { ...NOT_POSTED }];
  });
}

/**
 * Page 2 was needed for this forum but not read (no spare page, or it failed), or it still ends before the forum's
 * look-back window: a missing post proves nothing, so the forum stays unchecked (null), never "not posted".
 */
function cutShort(entry: ForumEntry, second: PostsRead | null): boolean {
  return second === null || (second.more && needsOlder(entry, second, new Set()));
}
