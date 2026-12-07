import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionRow } from '../../src/core/context';
import { MoodleError } from '../../src/core/errors';
import type { ForumListMethods, StoredForumList } from '../../src/core/forum-list-store';
import { confirmAction } from '../../src/core/services/actions/confirm';
import { dropForumLists, dropForumListsAfter, FORUM_LIST_MAX_AGE_MS } from '../../src/core/services/forum-lists';
import { getDiscussion } from '../../src/core/services/forums';
import { listDiscussions } from '../../src/core/services/forums-list';
import { forumPosts } from '../fixtures/be3/forums';
import { createTestContext } from '../helpers/fake-context-be4';
import { makeWebApi, type WebApi } from './web-channel';

/**
 * Web channel: list_discussions reuses a forum's stored discussion list while the overview shows the same discussion
 * count, the list is at most 10 minutes old and it holds the rows asked for.
 */

const COURSES = [
  { id: 99101, name: 'Example Course' },
  { id: 99102, name: 'Example Seminar' },
];

vi.mock('../../src/core/services/courses', () => ({
  listCourses: vi.fn(async () => COURSES),
  listAllCourses: vi.fn(async () => COURSES),
}));

type Raw = Record<string, unknown>;

const state = (cms: Array<{ id: number; module: string }>) =>
  JSON.stringify({
    course: { id: '1' },
    cm: cms.map((c) => ({ id: String(c.id), module: c.module, sectionnumber: 1 })),
  });

const STATES: Record<number, string> = {
  99101: state([
    { id: 7001, module: 'forum' },
    { id: 7002, module: 'forum' },
  ]),
  99102: state([{ id: 7101, module: 'forum' }]),
};

const COURSE_OF: Record<number, number> = { 8001: 99101, 8002: 99101, 8101: 99102 };
const CMID_OF: Record<number, number> = { 8001: 7001, 8002: 7002, 8101: 7101 };

/** The discussions each forum holds now (newest first) and the count its overview row shows. */
let held: Record<number, number[]>;
let shownCount: Record<number, number | undefined>;

const discussion = (id: number): Raw => ({
  id: id * 10,
  discussion: id,
  subject: `Topic ${id}`,
  message: null,
  userfullname: 'Taro Yamada',
  created: 1791860400 + id,
  timemodified: 1791860400 + id,
  numreplies: 0,
});

beforeEach(() => {
  held = { 8001: [11], 8002: [21], 8101: [31] };
  shownCount = { 8001: 1, 8002: 1, 8101: 1 };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 11, 7, 3, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

function forumsOf(courseIds: number[]): Raw[] {
  return Object.keys(COURSE_OF)
    .map(Number)
    .filter((id) => courseIds.includes(COURSE_OF[id] as number))
    .map((id) => ({
      id,
      cmid: CMID_OF[id],
      course: COURSE_OF[id],
      name: `Forum ${id}`,
      numdiscussions: shownCount[id],
      istracked: false,
    }));
}

function siteApi(over: { spent?: number; handlers?: Raw } = {}): WebApi {
  return makeWebApi({
    spent: over.spent,
    handlers: {
      core_courseformat_get_state: (p: Raw) => STATES[p.courseid as number],
      mod_forum_get_forums_by_courses: (p: Raw) => forumsOf(p.courseids as number[]),
      mod_hsuforum_get_forums_by_courses: [],
      mod_forum_get_forum_discussions: (p: Raw) => {
        const ids = held[p.forumid as number] ?? [];
        const from = (p.page as number) * (p.perpage as number);
        return { discussions: ids.slice(from, from + (p.perpage as number)).map(discussion) };
      },
      mod_forum_get_discussion_posts: forumPosts,
      ...over.handlers,
    },
  });
}

/** An in-memory forum list store with call counters (stands in for D1's one query per call). */
function memoryLists() {
  const rows = new Map<string, StoredForumList>();
  const key = (userId: number, cmid: number) => `${userId}:${cmid}`;
  const methods = {
    getForumLists: vi.fn(async (userId: number, cmids: readonly number[]) =>
      cmids.flatMap((c) => rows.get(key(userId, c)) ?? []),
    ),
    putForumLists: vi.fn(async (userId: number, lists: readonly StoredForumList[]) => {
      for (const l of lists) rows.set(key(userId, l.forumCmid), l);
    }),
    dropForumLists: vi.fn(async (userId: number, cmid?: number) => {
      for (const k of [...rows.keys()]) {
        if (k.startsWith(`${userId}:`) && (cmid === undefined || k === key(userId, cmid))) rows.delete(k);
      }
    }),
  } satisfies Required<ForumListMethods>;
  return { rows, methods };
}

function setup(api: WebApi = siteApi(), lists = memoryLists()) {
  const t = createTestContext();
  Object.assign(t.store, lists.methods);
  const ctx = { ...t.ctx, moodle: async () => api };
  /** One list_discussions call, with the deferred store write settled. */
  const list = async (opts: { limit?: number } = {}) => {
    const r = await listDiscussions(ctx, opts);
    await Promise.all(t.deferred.splice(0));
    return r;
  };
  return { api, ctx, lists, list, deferred: t.deferred };
}

const discussionCalls = (api: WebApi) => api.calls.filter((c) => c.fn === 'mod_forum_get_forum_discussions');
const forumIdsRead = (api: WebApi) => discussionCalls(api).map((c) => c.params.forumid);
const minutes = (n: number) => n * 60_000;

describe('list_discussions with stored lists (web channel)', () => {
  it('reads every forum the first time, then none while the forums are unchanged', async () => {
    const { api, lists, list } = setup();
    const first = await list();
    expect(forumIdsRead(api).sort()).toEqual([8001, 8002, 8101]);
    expect(lists.rows.size).toBe(3);
    // one D1 read and one D1 write for the whole call
    expect(lists.methods.getForumLists).toHaveBeenCalledTimes(1);
    expect(lists.methods.putForumLists).toHaveBeenCalledTimes(1);

    api.calls.length = 0;
    vi.setSystemTime(Date.now() + minutes(9));
    const second = await list();
    expect(discussionCalls(api)).toHaveLength(0);
    expect(second).toEqual(first);
    // nothing was read live, so nothing is written back
    expect(lists.methods.getForumLists).toHaveBeenCalledTimes(2);
    expect(lists.methods.putForumLists).toHaveBeenCalledTimes(1);
  });

  it('re-reads only the forum whose discussion count changed', async () => {
    const { api, list } = setup();
    await list();
    held[8002] = [22, 21];
    shownCount[8002] = 2;
    api.calls.length = 0;
    const r = await list();
    expect(forumIdsRead(api)).toEqual([8002]);
    expect(r.discussions.map((d) => d.discussionId).sort()).toEqual([11, 21, 22, 31]);
  });

  it('re-reads every forum once the stored lists are older than 10 minutes', async () => {
    const { api, list } = setup();
    await list();
    api.calls.length = 0;
    vi.setSystemTime(Date.now() + FORUM_LIST_MAX_AGE_MS + 1);
    await list();
    expect(forumIdsRead(api).sort()).toEqual([8001, 8002, 8101]);
    // the new lists answer again
    api.calls.length = 0;
    await list();
    expect(discussionCalls(api)).toHaveLength(0);
  });

  it('reads a forum whose overview shows no discussion count', async () => {
    const { api, list } = setup();
    shownCount[8001] = undefined;
    await list();
    api.calls.length = 0;
    await list();
    expect(forumIdsRead(api)).toEqual([8001]);
  });

  it('reads live when the stored list holds fewer rows than asked for, then keeps the longer list', async () => {
    const { api, list } = setup();
    held[8002] = [23, 22, 21];
    shownCount[8002] = 3;
    await list({ limit: 1 }); // 1 row per forum: the list of forum 8002 is a prefix of 3
    api.calls.length = 0;
    await list({ limit: 20 });
    expect(forumIdsRead(api)).toEqual([8002]); // the others hold everything they have
    api.calls.length = 0;
    const r = await list({ limit: 20 });
    expect(discussionCalls(api)).toHaveLength(0);
    expect(r.discussions.filter((d) => d.forumId === 8002)).toHaveLength(3);
  });

  it('falls back to live reads when the store fails', async () => {
    const { api, lists, list } = setup();
    lists.methods.getForumLists.mockRejectedValue(new Error('D1 down'));
    const r = await list();
    expect(forumIdsRead(api).sort()).toEqual([8001, 8002, 8101]);
    expect(r.discussions).toHaveLength(3);
    expect(lists.methods.putForumLists).not.toHaveBeenCalled();
  });

  it('settles cleanly when the deferred write of the lists is rejected', async () => {
    const { lists, list } = setup();
    lists.methods.putForumLists.mockRejectedValue(new Error('D1 down'));
    const r = await list();
    expect(r.discussions).toHaveLength(3);
    expect(lists.methods.putForumLists).toHaveBeenCalledTimes(1);
    expect(lists.rows.size).toBe(0);
  });

  it('serves stored lists beyond the live read budget: only live reads count against it', async () => {
    const first = setup();
    await first.list();
    // 32 spent + 2 structure reads + 1 overview leaves one request for reading forums
    const tight = setup(siteApi({ spent: 32 }), first.lists);
    const r = await tight.list();
    expect(discussionCalls(tight.api)).toHaveLength(0);
    expect(r.discussions.map((d) => d.discussionId).sort()).toEqual([11, 21]);
    expect(r.skippedForums).toBe(1); // 99102's forum, left out of the course plan (not a stored-list forum)
  });

  it('counts only the forums it has to read live against the budget', async () => {
    const first = setup();
    await first.list();
    held[8001] = [12, 11];
    held[8002] = [22, 21];
    shownCount[8001] = 2;
    shownCount[8002] = 2;
    const tight = setup(siteApi({ spent: 32 }), first.lists);
    const r = await tight.list();
    expect(forumIdsRead(tight.api)).toEqual([8001]); // one live read fits; 8002 is skipped, not served stale
    expect(r.skippedForums).toBe(2);
  });

  it('serves a stored forum with no request while the live one takes the only request, in forum order', async () => {
    held[8001] = [12, 11];
    held[8002] = [22, 21];
    shownCount[8001] = 2;
    shownCount[8002] = 2;
    const first = setup();
    await first.list({ limit: 1 }); // both forums stored with one row of two
    held[8001] = [13, 12, 11];
    shownCount[8001] = 3; // 8001 changed (miss); 8002 did not (hit)
    const tight = setup(siteApi({ spent: 32 }), first.lists); // one request left for reading forums
    const r = await tight.list({ limit: 1 });
    expect(forumIdsRead(tight.api)).toEqual([8001]);
    expect(r.discussions.map((d) => d.discussionId)).toEqual([22]); // 8002's, from the stored list
    // 8101 belongs to the course the plan left out; the stored 8002 did not count against the one live read
    expect(r.skippedForums).toBe(1);
    // the live forum stays first, as in the forum list: the stored one is not moved ahead of it
    expect(r.truncatedForums.map((f) => f.forumId)).toEqual([8001, 8002]);
  });

  it('does not use the store on the app-token channel', async () => {
    const api = { ...siteApi(), channel: 'ws' as const } as WebApi;
    const { lists, list } = setup(api);
    await list();
    expect(lists.methods.getForumLists).not.toHaveBeenCalled();
    expect(lists.methods.putForumLists).not.toHaveBeenCalled();
  });

  it('does not use the store for one forum asked for by cmid (its view page was just read)', async () => {
    const { lists, ctx } = setup();
    await listDiscussions(ctx, { forumCmid: 7001, courseId: 99101 });
    expect(lists.methods.getForumLists).not.toHaveBeenCalled();
  });
});

describe('invalidation', () => {
  it('get_discussion drops the stored list of its forum; all lists when its forum cannot be told', async () => {
    const { api, lists, ctx, list } = setup();
    await list();
    await getDiscussion(ctx, { forumType: 'forum', discussionId: 701, forumCmid: 7002 });
    expect(lists.methods.dropForumLists).toHaveBeenCalledWith(ctx.user.id, 7002);
    expect([...lists.rows.keys()].sort()).toEqual([`${ctx.user.id}:7001`, `${ctx.user.id}:7101`]);
    api.calls.length = 0;
    await list();
    expect(forumIdsRead(api)).toEqual([8002]);

    await getDiscussion(ctx, { forumType: 'forum', discussionId: 701 });
    // this fixture's posts do not lead back to a listed forum: every stored list goes
    expect(lists.methods.dropForumLists).toHaveBeenLastCalledWith(ctx.user.id, undefined);
    expect(lists.rows.size).toBe(0);
  });

  it('actions that change a list drop all of the user lists; others leave them', async () => {
    const { api, lists, ctx, list } = setup();
    await list();
    await dropForumListsAfter(ctx, 'message');
    await dropForumListsAfter(ctx, 'forum_subscription');
    expect(lists.rows.size).toBe(3);
    const kinds = ['forum_reply', 'forum_discussion', 'forum_post_edit', 'forum_post_delete', 'mark_read'] as const;
    for (const kind of kinds) {
      api.calls.length = 0;
      await list(); // fills the lists again after the previous kind dropped them
      expect(lists.rows.size).toBe(3);
      await dropForumListsAfter(ctx, kind);
      expect(lists.rows.size).toBe(0);
    }
  });

  describe('through confirmAction', () => {
    /** An api whose reply write succeeds, is refused after a request left, or is refused before any left. */
    function writingApi(outcome: 'posted' | 'refused after write' | 'refused before write'): WebApi {
      let sent = 0;
      const api = siteApi({
        handlers: {
          mod_forum_add_discussion_post: () => {
            if (outcome !== 'refused before write') sent++;
            if (outcome === 'posted') return { postid: 99 };
            throw new MoodleError('Moodle refused the post.', 'invalidparameter');
          },
        },
      });
      Object.defineProperty(api, 'writesSent', { get: () => sent });
      return api;
    }

    const replyRow = (userId: number): ActionRow => ({
      id: 'act_reply1',
      userId,
      kind: 'forum_reply',
      status: 'pending',
      approval: 'chat',
      title: 'Reply to Topic 11',
      details: [],
      warnings: [],
      payload: {
        channel: 'web',
        forumType: 'forum',
        postId: 110,
        forumId: null,
        discussionId: 11,
        subject: 'Re: Topic 11',
        message: 'Thank you.',
      },
      target: null,
      source: 'Test',
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      executedAt: null,
      result: null,
      error: null,
    });

    async function confirmWithLists(outcome: Parameters<typeof writingApi>[0]) {
      const s = setup(writingApi(outcome));
      await s.list();
      expect(s.lists.rows.size).toBe(3);
      await s.ctx.store.createAction(replyRow(s.ctx.user.id));
      const result = await confirmAction(s.ctx, 'act_reply1', 'console');
      return { s, result };
    }

    it('drops the stored lists after the reply was posted', async () => {
      const { s, result } = await confirmWithLists('posted');
      expect(result.status).toBe('executed');
      expect(s.lists.rows.size).toBe(0);
    });

    it('drops them when the write may have gone through before the error', async () => {
      const { s, result } = await confirmWithLists('refused after write');
      expect(result.status).toBe('failed');
      expect(s.lists.rows.size).toBe(0);
    });

    it('keeps them when the write never left', async () => {
      const { s, result } = await confirmWithLists('refused before write');
      expect(result.status).toBe('failed');
      expect(s.lists.rows.size).toBe(3);
    });

    it('settles when dropping the lists fails', async () => {
      const s = setup(writingApi('posted'));
      s.lists.methods.dropForumLists.mockRejectedValue(new Error('D1 down'));
      await s.ctx.store.createAction(replyRow(s.ctx.user.id));
      expect((await confirmAction(s.ctx, 'act_reply1', 'console')).status).toBe('executed');
    });
  });

  it('a failing or missing store never fails the caller', async () => {
    const { lists, ctx } = setup();
    lists.methods.dropForumLists.mockRejectedValue(new Error('D1 down'));
    await expect(dropForumLists(ctx)).resolves.toBeUndefined();
    const bare = createTestContext();
    await expect(dropForumLists(bare.ctx, 7001)).resolves.toBeUndefined();
  });
});
