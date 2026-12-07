/** Forum deadlines on the web channel: "posted" from the user's posts page per course (submission/forum-posts.ts). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withKey } from '../../src/core/services/due-key';
import { attachSubmissions } from '../../src/core/services/submission';
import type { DueItem } from '../../src/core/types';
import { makeFakeContext as makeWsContext } from '../helpers/fake-context';
import { makeFakeContext } from '../helpers/fake-context-be3';
import { fixture, makeWebApi, type WebApiOptions } from './web-channel';

// my-posts-ja.html: forum 7011 (course 99101) posts on 11-26 09:30 and 11-27 11:56, forum 7021 (course 99102) on 11-13;
// it links pages 1 and 2. my-posts-last-ja.html: one post in forum 7021 on 10-01, no further page.
const PAGE_0 = '/mod/forum/user.php?id=7001&perpage=50';
const PAGE_1 = `${PAGE_0}&page=1`;
/** Page 2 with one post (10-01 10:00) in forum 7099 and no further page. */
const PAGE_2_7099 = fixture('my-posts-last-ja.html').replaceAll('forum/view.php?id=7021', 'forum/view.php?id=7099');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T12:00:00+09:00'));
});
afterEach(() => {
  vi.useRealTimers();
});

const forum = (cmid: number, dueAt: string, over: Partial<DueItem> = {}): DueItem =>
  withKey({
    kind: 'forum',
    courseId: 99101,
    courseName: '総合日本語３Ｘ',
    cmid,
    name: `フォーラム ${cmid}`,
    opensAt: null,
    dueAt,
    midnightDue: false,
    overdue: Date.parse(dueAt) < Date.now(),
    closed: false,
    notOpenYet: false,
    url: `https://wsdmoodle.waseda.jp/mod/forum/view.php?id=${cmid}`,
    action: null,
    source: 'calendar',
    evidence: null,
    sourceUrl: null,
    isNew: false,
    submission: null,
    mark: null,
    ...over,
  });

function setup(opts: WebApiOptions) {
  const api = makeWebApi(opts);
  const { ctx } = makeFakeContext({});
  return { api, ctx: { ...ctx, moodle: async () => api } };
}

const byCmid = (items: DueItem[]) => Object.fromEntries(items.map((i) => [i.cmid, i]));

describe('forum deadlines on the web channel', () => {
  it('reads the unfiltered posts page once for forums of several courses (a course filter drops the forum links)', async () => {
    const { api, ctx } = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    const a = forum(7011, '2026-11-26T23:59:00+09:00');
    const b = forum(7021, '2026-11-20T23:59:00+09:00', { courseId: 99102 });
    const out = byCmid(await attachSubmissions(ctx, [a, b]));
    expect(out[7011]?.submission).toMatchObject({ status: 'submitted', via: 'forum_posts' });
    expect(out[7021]?.submission).toMatchObject({ status: 'submitted', via: 'forum_posts' });
    expect(api.pageCalls).toEqual([`GET ${PAGE_0}`]);
  });

  it('counts any post in the forum as done (earliest post time), on time or late, a page per course', async () => {
    const { api, ctx } = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    const onTime = forum(7011, '2026-11-26T23:59:00+09:00');
    const late = forum(7011, '2026-11-20T23:59:00+09:00');
    const out = await attachSubmissions(ctx, [onTime]);
    expect(out[0]?.submission).toEqual({
      status: 'submitted',
      canContinue: false,
      submittedAt: '2026-11-26T09:30:00+09:00',
      graded: false,
      note: null,
      via: 'forum_posts',
      late: false,
    });
    expect(out[0]?.overdue).toBe(false);
    expect(api.pageCalls).toEqual([`GET ${PAGE_0}`]);

    const again = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    const [lateOut] = await attachSubmissions(again.ctx, [late]);
    expect(lateOut?.submission).toMatchObject({ status: 'submitted', via: 'forum_posts', late: true });
    expect(lateOut?.overdue).toBe(false); // done, even if late
  });

  it('reads a second page only for a forum still unmatched whose deadline page 1 may not reach back to', async () => {
    const { api, ctx } = setup({
      pages: { [PAGE_0]: fixture('my-posts-ja.html'), [PAGE_1]: fixture('my-posts-last-ja.html') },
    });
    // page 1's oldest post (11-13) is newer than 12-20 - 60 days: older posts may still be this forum's; page 2
    // (my-posts-last) has none of 7099 and no further page, so 7099 is known not posted
    const items = [forum(7011, '2026-12-10T23:59:00+09:00'), forum(7099, '2026-12-20T23:59:00+09:00')];
    const out = byCmid(await attachSubmissions(ctx, items));
    expect(api.pageCalls).toEqual([`GET ${PAGE_0}`, `GET ${PAGE_1}`]);
    expect(out[7011]?.submission).toMatchObject({ status: 'submitted', late: false });
    expect(out[7099]?.submission).toEqual({
      status: 'none',
      canContinue: true,
      submittedAt: null,
      graded: false,
      note: null,
      via: 'forum_posts',
    });
    expect(out[7099]?.overdue).toBe(false);
  });

  it('matches a post found on page 2 (earliest time, on time)', async () => {
    const { api, ctx } = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html'), [PAGE_1]: PAGE_2_7099 } });
    const [out] = await attachSubmissions(ctx, [forum(7099, '2026-12-20T23:59:00+09:00')]);
    expect(api.pageCalls).toEqual([`GET ${PAGE_0}`, `GET ${PAGE_1}`]);
    expect(out?.submission).toMatchObject({
      status: 'submitted',
      submittedAt: '2026-10-01T10:00:00+09:00',
      via: 'forum_posts',
      late: false,
    });
  });

  it('leaves a forum unchecked (null, not "none") when its page 2 was not read or ends too early', async () => {
    const due = '2026-12-20T23:59:00+09:00';
    // 40 - 33 spent - 6 kept = 1 page: page 1 only, none to spare for page 2
    const noSpare = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html'), [PAGE_1]: PAGE_2_7099 }, spent: 33 });
    const spareOut = byCmid(await attachSubmissions(noSpare.ctx, [forum(7011, due), forum(7099, due)]));
    expect(noSpare.api.pageCalls).toEqual([`GET ${PAGE_0}`]);
    expect(spareOut[7011]?.submission).toMatchObject({ status: 'submitted' });
    expect(spareOut[7099]?.submission).toBeNull();

    const failed = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    const [failedOut] = await attachSubmissions(failed.ctx, [forum(7099, due)]);
    expect(failed.api.pageCalls).toEqual([`GET ${PAGE_0}`, `GET ${PAGE_1}`]);
    expect(failedOut?.submission).toBeNull();

    // page 2 links a page 3 and still does not reach back to 12-20 - 60 days
    const short = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html'), [PAGE_1]: fixture('my-posts-ja.html') } });
    const [shortOut] = await attachSubmissions(short.ctx, [forum(7099, due)]);
    expect(shortOut?.submission).toBeNull();
  });

  it('counts a post exactly at the deadline as on time, and an untimed post as not late', async () => {
    const atDue = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    const [onTime] = await attachSubmissions(atDue.ctx, [forum(7011, '2026-11-26T09:30:00+09:00')]);
    expect(onTime?.submission).toMatchObject({ status: 'submitted', late: false });

    const untimed = fixture('my-posts-last-ja.html').replace(/<time datetime="[^"]*">/, '<time>');
    const noTime = setup({ pages: { [PAGE_0]: untimed } });
    const [out] = await attachSubmissions(noTime.ctx, [forum(7021, '2026-09-01T23:59:00+09:00')]);
    expect(out?.submission).toMatchObject({ status: 'submitted', submittedAt: null, late: false });
  });

  it('reads a course page once per request (memo) and shares the page budget with assignments', async () => {
    const { api, ctx } = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    await attachSubmissions(ctx, [forum(7011, '2026-11-26T23:59:00+09:00')]);
    await attachSubmissions(ctx, [forum(7011, '2026-11-26T23:59:00+09:00')]);
    expect(api.pageCalls).toEqual([`GET ${PAGE_0}`]);

    // 1 page left: the nearer assignment's overview page takes it, the forum stays unchecked
    const tight = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') }, spent: 33 });
    const assign = forum(7201, '2026-12-02T23:59:00+09:00', { kind: 'assign', url: '' });
    const out = byCmid(await attachSubmissions(tight.ctx, [assign, forum(7011, '2026-12-20T23:59:00+09:00')]));
    expect(tight.api.pageCalls).toEqual(['GET /course/overview.php?id=99101&expand[]=assign&expand[]=quiz']);
    expect(out[7011]?.submission).toBeNull();
  });

  it('leaves advanced forums (hsuforum) unchecked without any request', async () => {
    const { api, ctx } = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    const url = 'https://wsdmoodle.waseda.jp/mod/hsuforum/view.php?id=7011';
    const [out] = await attachSubmissions(ctx, [forum(7011, '2026-11-26T23:59:00+09:00', { url })]);
    expect(out?.submission).toBeNull();
    expect(api.pageCalls).toEqual([]);
  });

  it('stays on page 1 when it reaches back far enough before the deadline: unmatched = not posted', async () => {
    const { api, ctx } = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    const [out] = await attachSubmissions(ctx, [forum(7098, '2027-02-10T23:59:00+09:00')]);
    expect(api.pageCalls).toEqual([`GET ${PAGE_0}`]);
    expect(out?.submission).toMatchObject({ status: 'none', via: 'forum_posts' });
  });

  it('leaves forums unchecked when the page fails, the budget is spent, or the forum is closed', async () => {
    const failing = setup({ pages: {} });
    const [unread] = await attachSubmissions(failing.ctx, [forum(7011, '2026-11-26T23:59:00+09:00')]);
    expect(unread?.submission).toBeNull();
    expect(unread?.overdue).toBe(true);

    const spent = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') }, spent: 34 });
    const [skipped] = await attachSubmissions(spent.ctx, [forum(7011, '2026-11-26T23:59:00+09:00')]);
    expect(spent.api.pageCalls).toEqual([]);
    expect(skipped?.submission).toBeNull();

    const closed = setup({ pages: { [PAGE_0]: fixture('my-posts-ja.html') } });
    await attachSubmissions(closed.ctx, [forum(7011, '2026-11-26T23:59:00+09:00', { closed: true })]);
    expect(closed.api.pageCalls).toEqual([]);
  });

  it('does not check forums on the token channel (the web service has no per-user post list)', async () => {
    const { ctx, api } = makeWsContext();
    const [out] = await attachSubmissions(ctx, [forum(5005, '2026-11-26T23:59:00+09:00')]);
    expect(out?.submission).toBeNull();
    expect(api.calls).toEqual([]);
  });
});
