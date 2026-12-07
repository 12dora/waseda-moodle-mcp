/**
 * list_my_posts: the user's own forum posts, Moodle's own order (most recently changed first), from the posts page
 * of the user's profile (`/mod/forum/user.php`). The page is a plain listing: it has no unread state and no
 * mark-as-read action, so reading it does not mark any post read (the discussion and its ajax post list do).
 * With a course the UNFILTERED pages are read and filtered here (see readCoursePosts).
 */

import type { MoodleApi, ServiceContext } from '../../context';
import { NeedsReconnect } from '../../errors';
import { settleChannel } from '../../moodle/web/channel';
import { webSessionOf } from '../activity/web';
import { clampInt } from '../shared';
import { optionalPositiveInt } from '../validate';
import { parsePostsPage } from './posts-page';
import type { MyPost, MyPostsList } from './types';

const MAX_PAGE = 1000;
/** Asked for per page without a course (Moodle's default is 5); the pager states the size actually used. */
const PER_PAGE = 20;
/** Asked for per page with a course; also the number of the course's posts that makes a call stop early. */
const COURSE_PER_PAGE = 50;
/** Unfiltered pages one call reads while the course's posts found so far are fewer than COURSE_PER_PAGE. */
const MAX_COURSE_PAGES = 3;

/**
 * The posts page path; the due list's forum check (submission/forum-posts.ts) asks for larger pages. There is
 * deliberately no course parameter: with `&course=<id>` Moodle prints the post headings WITHOUT their course/forum
 * links (seen live 2026-12-07), so no post could be told apart; a course is filtered here, from the unfiltered page.
 */
export function myPostsPath(api: MoodleApi, page: number, perPage = PER_PAGE): string {
  const query = new URLSearchParams({ id: String(api.moodleUserId), perpage: String(perPage) });
  if (page > 0) query.set('page', String(page));
  return `/mod/forum/user.php?${query.toString()}`;
}

type ParsedPage = ReturnType<typeof parsePostsPage>;
type PageReader = (page: number, perPage: number) => Promise<ParsedPage>;

/**
 * One course's posts: reads unfiltered pages from `start` and keeps the course's posts, up to MAX_COURSE_PAGES pages
 * while fewer than COURSE_PER_PAGE of them were found and Moodle has more pages. `nextPage` is the next UNFILTERED
 * page to read (null when the last page was read). When a later page cannot be read the posts of the earlier pages are
 * returned with `nextPage` = the failed page.
 */
async function readCoursePosts(read: PageReader, courseId: number, start: number): Promise<MyPostsList> {
  const posts: MyPost[] = [];
  let page = start;
  for (let n = 1; ; n++) {
    let parsed: ParsedPage;
    try {
      parsed = await read(page, COURSE_PER_PAGE);
    } catch (e) {
      // a later page failed: keep what the earlier pages gave and let the caller resume at the failed page; a first
      // page error and an ended session are never hidden
      if (n === 1 || e instanceof NeedsReconnect) throw e;
      return { posts, page: start, lastPage: page - 1, nextPage: page };
    }
    posts.push(...parsed.posts.filter((p) => p.courseId === courseId));
    const nextPage = parsed.linkedPages.includes(page + 1) ? page + 1 : null;
    if (nextPage === null || n >= MAX_COURSE_PAGES || posts.length >= COURSE_PER_PAGE) {
      return { posts, page: start, lastPage: page, nextPage };
    }
    page = nextPage;
  }
}

/** One page of the user's own posts, or (with a course) the course's posts from the next unfiltered pages. */
export async function listMyPosts(
  ctx: ServiceContext,
  opts: { courseId?: number; page?: number } = {},
): Promise<MyPostsList> {
  const courseId = optionalPositiveInt(opts.courseId, 'course_id');
  const page = clampInt(opts.page, 0, 0, MAX_PAGE);
  const api = await ctx.moodle();
  await settleChannel(api); // a fresh client may still fall back from the token channel to the session
  const web = webSessionOf(api, `${api.baseUrl}/mod/forum/user.php?id=${api.moodleUserId}`);
  const read: PageReader = async (n, perPage) => parsePostsPage((await web.page(myPostsPath(api, n, perPage))).html);
  if (courseId !== undefined) return readCoursePosts(read, courseId, page);
  const parsed = await read(page, PER_PAGE);
  const nextPage = parsed.linkedPages.includes(page + 1) ? page + 1 : null;
  return { posts: parsed.posts, page, lastPage: page, nextPage };
}
