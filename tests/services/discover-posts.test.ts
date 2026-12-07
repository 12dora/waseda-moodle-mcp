import { describe, expect, it } from 'vitest';
import { InvalidInput, MoodleBusy, MoodleError, NeedsReconnect } from '../../src/core/errors';
import { listMyPosts } from '../../src/core/services/discover/my-posts';
import { parsePostsPage } from '../../src/core/services/discover/posts-page';
import { makeFakeContext } from '../helpers/fake-context-be3';
import { createTestContext } from '../helpers/fake-context-be4';
import { fixture, makeWebApi, type WebApiOptions } from './web-channel';

const BASE = 'https://wsdmoodle.waseda.jp';

describe('parsePostsPage', () => {
  const page = parsePostsPage(fixture('my-posts-ja.html'));

  it('reads one entry per post from the links, the time value and the post box', () => {
    expect(page.posts).toHaveLength(3);
    expect(page.posts[0]).toEqual({
      postId: 7300003,
      discussionId: 9003,
      courseId: 99101,
      courseName: '総合日本語３Ｘ',
      forumType: 'forum',
      forumCmid: 7011,
      forumName: '自己紹介',
      discussionSubject: 'はじめまして',
      postSubject: 'はじめまして',
      postedAt: '2026-11-27T11:56:55+09:00',
      isDiscussionStart: true,
      parentPostId: null,
      replies: null,
      excerpt: '山田です。よろしくお願いします。',
      url: `${BASE}/mod/forum/discuss.php?d=9003#p7300003`,
    });
  });

  it('tells a reply by the parent link and takes its own subject from the post box label', () => {
    expect(page.posts[1]).toMatchObject({
      postId: 7300002,
      discussionId: 9001,
      isDiscussionStart: false,
      parentPostId: 7290000,
      discussionSubject: '自己紹介',
      postSubject: 'Re: 自己紹介',
      excerpt: '返信です & 質問があります。',
    });
    expect(page.posts[2]).toMatchObject({
      courseId: 99102,
      forumCmid: 7021,
      discussionSubject: 'Question about the midterm',
    });
  });

  it('reads the pager: the pages it links to and the page size it states', () => {
    expect(page.linkedPages).toEqual([1, 2]);
    expect(page.pageSize).toBe(20);
  });

  it('gives empty lists for a page without posts or without a pager', () => {
    expect(parsePostsPage(fixture('my-posts-empty-ja.html'))).toEqual({ posts: [], linkedPages: [], pageSize: null });
    expect(parsePostsPage('<div id="region-main"><p>none</p></div>')).toEqual({
      posts: [],
      linkedPages: [],
      pageSize: null,
    });
  });

  it('skips an article without a discussion link instead of guessing', () => {
    const heading = '<h3 data-region-content="forum-post-core-subject"></h3>';
    expect(parsePostsPage(`<article data-region="post" data-post-id="5">${heading}</article>`).posts).toEqual([]);
  });
});

const unfiltered = (n: number) => `/mod/forum/user.php?id=7001&perpage=50${n > 0 ? `&page=${n}` : ''}`;

const post = (id: number, course: number) => ({ id, course });

/** A minimal posts page: one article per post (heading with course, forum and discussion links) and a pager. */
function postsHtml(posts: Array<{ id: number; course: number }>, linked: number[]): string {
  const articles = posts.map(
    ({ id, course }) =>
      `<article data-region="post" data-post-id="${id}"><h3 data-region-content="forum-post-core-subject">` +
      `<a href="${BASE}/course/view.php?id=${course}">C${course}</a> -> ` +
      `<a href="${BASE}/mod/forum/view.php?id=${course + 1000}">F</a> -> ` +
      `<a href="${BASE}/mod/forum/discuss.php?d=${id}">D${id}</a></h3></article>`,
  );
  const links = linked.map((n) => `<li><a href="${BASE}/mod/forum/user.php?id=7001&amp;page=${n}">${n}</a></li>`);
  return `<ul data-page-size="50">${links.join('')}</ul>${articles.join('')}`;
}

function webContext(pages: NonNullable<WebApiOptions['pages']>) {
  const api = makeWebApi({ pages });
  return { ctx: { ...createTestContext().ctx, moodle: async () => api }, api };
}

describe('listMyPosts', () => {
  it('reads the first page of the user listing in one request and names the next page', async () => {
    const { ctx, api } = webContext({ '/mod/forum/user.php?id=7001&perpage=20': fixture('my-posts-ja.html') });
    const r = await listMyPosts(ctx);
    expect(api.pageCalls).toEqual(['GET /mod/forum/user.php?id=7001&perpage=20']);
    expect(r.posts.map((p) => p.postId)).toEqual([7300003, 7300002, 7300001]);
    expect(r).toMatchObject({ page: 0, nextPage: 1 });
  });

  it('with a course reads the unfiltered pages (never the course-filtered one) and keeps that course', async () => {
    const filtered = '/mod/forum/user.php?id=7001&course=99102&perpage=50';
    const { ctx, api } = webContext({
      [filtered]: fixture('my-posts-course-filtered-ja.html'),
      [unfiltered(0)]: fixture('my-posts-ja.html'),
      [unfiltered(1)]: fixture('my-posts-last-ja.html'),
    });
    const r = await listMyPosts(ctx, { courseId: 99102 });
    expect(api.pageCalls).toEqual([`GET ${unfiltered(0)}`, `GET ${unfiltered(1)}`]);
    expect(api.pageCalls.some((c) => c.includes('course='))).toBe(false);
    expect(r.posts.map((p) => p.postId)).toEqual([7300001, 7300000]);
    expect(r).toMatchObject({ page: 0, lastPage: 1, nextPage: null });
  });

  it('shows why: a course-filtered page has headings without course or forum links', () => {
    const posts = parsePostsPage(fixture('my-posts-course-filtered-ja.html')).posts;
    expect(posts).toHaveLength(3);
    for (const p of posts) expect(p).toMatchObject({ courseId: null, forumCmid: null });
  });

  it('with a course continues from the given unfiltered page and filters across pages', async () => {
    const { ctx, api } = webContext({
      [unfiltered(2)]: postsHtml([post(1, 99101), post(2, 99102)], [1, 3]),
      [unfiltered(3)]: postsHtml([post(3, 99103), post(4, 99102)], [2]),
    });
    const r = await listMyPosts(ctx, { courseId: 99102, page: 2 });
    expect(api.pageCalls).toEqual([`GET ${unfiltered(2)}`, `GET ${unfiltered(3)}`]);
    expect(r.posts.map((p) => p.postId)).toEqual([2, 4]);
    expect(r).toMatchObject({ page: 2, lastPage: 3, nextPage: null });
  });

  it('reads at most 3 pages per call and names the next unfiltered page', async () => {
    const pages: Record<string, string> = {};
    for (let n = 0; n < 5; n++) pages[unfiltered(n)] = postsHtml([post(10 + n, 99102)], n < 4 ? [n + 1] : []);
    const { ctx, api } = webContext(pages);
    const r = await listMyPosts(ctx, { courseId: 99102 });
    expect(api.pageCalls).toEqual([0, 1, 2].map((n) => `GET ${unfiltered(n)}`));
    expect(r.posts.map((p) => p.postId)).toEqual([10, 11, 12]);
    expect(r).toMatchObject({ page: 0, lastPage: 2, nextPage: 3 });
    const again = await listMyPosts(ctx, { courseId: 99102, page: r.nextPage ?? 0 });
    expect(again.posts.map((p) => p.postId)).toEqual([13, 14]);
    expect(again).toMatchObject({ page: 3, lastPage: 4 });
  });

  it('returns the posts found so far when a later page fails, with that page as the next one', async () => {
    const { ctx } = webContext({
      [unfiltered(0)]: postsHtml([post(1, 99102)], [1]),
      [unfiltered(1)]: () => {
        throw new MoodleBusy(Date.now());
      },
    });
    const r = await listMyPosts(ctx, { courseId: 99102 });
    expect(r.posts.map((p) => p.postId)).toEqual([1]);
    expect(r).toMatchObject({ page: 0, lastPage: 0, nextPage: 1 });
  });

  it('rethrows a first page failure and an ended session on a later page', async () => {
    const first = webContext({ [unfiltered(0)]: () => Promise.reject(new MoodleBusy(Date.now())) });
    await expect(listMyPosts(first.ctx, { courseId: 99102 })).rejects.toBeInstanceOf(MoodleBusy);
    const later = webContext({
      [unfiltered(0)]: postsHtml([post(1, 99102)], [1]),
      [unfiltered(1)]: () => Promise.reject(new NeedsReconnect()),
    });
    await expect(listMyPosts(later.ctx, { courseId: 99102 })).rejects.toBeInstanceOf(NeedsReconnect);
  });

  it('stops after the first page once a full page of the course posts was found', async () => {
    const full = Array.from({ length: 50 }, (_, i) => post(100 + i, 99102));
    const { ctx, api } = webContext({ [unfiltered(0)]: postsHtml(full, [1]) });
    const r = await listMyPosts(ctx, { courseId: 99102 });
    expect(api.pageCalls).toEqual([`GET ${unfiltered(0)}`]);
    expect(r.posts).toHaveLength(50);
    expect(r).toMatchObject({ page: 0, lastPage: 0, nextPage: 1 });
  });

  it('answers an empty list with the next page while Moodle has more, and with none at the end', async () => {
    const { ctx } = webContext({
      [unfiltered(0)]: postsHtml([post(1, 99101)], [1]),
      [unfiltered(1)]: postsHtml([post(2, 99101)], [0, 2]),
      [unfiltered(2)]: postsHtml([post(3, 99101)], [1, 3]),
      [unfiltered(3)]: postsHtml([post(4, 99101)], [2]),
    });
    expect(await listMyPosts(ctx, { courseId: 99102 })).toEqual({ posts: [], page: 0, lastPage: 2, nextPage: 3 });
    expect(await listMyPosts(ctx, { courseId: 99102, page: 3 })).toEqual({
      posts: [],
      page: 3,
      lastPage: 3,
      nextPage: null,
    });
  });

  it('answers an empty list for a user without posts', async () => {
    const { ctx } = webContext({ '/mod/forum/user.php?id=7001&perpage=20': fixture('my-posts-empty-ja.html') });
    expect(await listMyPosts(ctx)).toEqual({ posts: [], page: 0, lastPage: 0, nextPage: null });
  });

  it('lets a Moodle refusal through and rejects a bad course id', async () => {
    const api = makeWebApi({});
    const ctx = { ...createTestContext().ctx, moodle: async () => api };
    await expect(listMyPosts(ctx)).rejects.toBeInstanceOf(MoodleError);
    await expect(listMyPosts(ctx, { courseId: -1 })).rejects.toBeInstanceOf(InvalidInput);
  });

  it('is not available on the web-service channel', async () => {
    const { ctx } = makeFakeContext({});
    await expect(listMyPosts(ctx)).rejects.toMatchObject({ code: 'servicenotavailable' });
  });
});
