import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionRow, ServiceContext } from '../../src/core/context';
import type { DueCacheMethods, StatusKind, StoredDueStatus } from '../../src/core/due-cache-store';
import { MoodleError } from '../../src/core/errors';
import { confirmAction } from '../../src/core/services/actions/confirm';
import { executeSubmission } from '../../src/core/services/actions/submission';
import { withKey } from '../../src/core/services/due-key';
import { attachSubmissions } from '../../src/core/services/submission';
import {
  dropStatusesAfter,
  oldestStoredStatus,
  recallStatuses,
  STATUS_MAX_AGE_MS,
} from '../../src/core/services/submission/status-cache';
import type { DueItem } from '../../src/core/types';
import { createTestContext } from '../helpers/fake-context-be4';
import { fixture, makeWebApi, type WebApi } from './web-channel';

/**
 * Stored submission statuses (owner decision 2026-12-07: 10 minutes). Web channel, where every status read is a page:
 * a listing within 10 minutes reads none, the user's own writes through confirm_action invalidate at once,
 * refresh reads everything live. Invented ids and names.
 */

vi.mock('../../src/core/services/actions/submission', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/services/actions/submission')>()),
  executeSubmission: vi.fn(),
}));

const T0 = new Date('2026-10-10T12:00:00+09:00').getTime();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  vi.mocked(executeSubmission).mockReset().mockResolvedValue({ message: 'Submitted.', url: null });
});
afterEach(() => {
  vi.useRealTimers();
});

function item(patch: Partial<DueItem>): DueItem {
  return withKey({
    kind: 'assign',
    courseId: 99101,
    courseName: 'Example Course',
    cmid: 7201,
    name: 'Report',
    opensAt: null,
    dueAt: '2026-10-12T23:59:00+09:00',
    midnightDue: false,
    overdue: false,
    closed: false,
    notOpenYet: false,
    url: 'https://wsdmoodle.waseda.jp/mod/assign/view.php?id=7201',
    action: null,
    source: 'calendar',
    evidence: null,
    sourceUrl: null,
    isNew: false,
    submission: null,
    mark: null,
    ...patch,
  });
}

const OVERVIEW = '/course/overview.php?id=99101&expand[]=assign&expand[]=quiz';
const QUESTIONNAIRE = '/mod/questionnaire/view.php?id=7401';
const LIGHT_OVERVIEW = '/course/overview.php?id=99101&expand[]=assign&expand[]=questionnaire&expand[]=quiz';

const overviewRow = (cmid: number, cells: Record<string, string>) =>
  `<tr data-mdl-overview-cmid="${cmid}">${Object.entries(cells)
    .map(([k, v]) => `<td data-mdl-overview-item="${k}" data-mdl-overview-value="${v}">${v}</td>`)
    .join('')}</tr>`;
const overview = (rows: string[]) =>
  `<div id="region-main"><table class="course-overview-table"><tbody>${rows.join('')}</tbody></table></div>`;

/** Course 99101: assignment 7201 not submitted, quiz 7301 with an attempt in progress, questionnaire 7401. */
function siteApi(): WebApi {
  return makeWebApi({
    pages: {
      [OVERVIEW]: overview([overviewRow(7201, { submissionstatus: '提出なし' })]),
      [LIGHT_OVERVIEW]: overview([
        overviewRow(7201, { submissionstatus: '提出なし' }),
        overviewRow(7401, { responded: '0' }),
      ]),
      [QUESTIONNAIRE]: fixture('questionnaire-view-ja.html'),
    },
    handlers: {
      mod_quiz_get_user_quiz_attempts: { attempts: [{ attempt: 1, state: 'inprogress', timefinish: 0 }] },
      mod_quiz_get_attempt_access_information: { preventnewattemptreasons: [] },
    },
  });
}

const ITEMS = [item({}), item({ kind: 'quiz', cmid: 7301 }), item({ kind: 'questionnaire', cmid: 7401 })];

/**
 * The D1 rules (store/due-cache.ts): a listing's forum row is always written, any other only while the stored gen is
 * the one it read; an invalidation makes a tombstone and adds 1 to the gen (no clock comparison).
 */
function memoryStatuses() {
  const rows = new Map<number, StoredDueStatus>();
  const methods: Required<Pick<DueCacheMethods, 'getDueStatuses' | 'putDueStatuses' | 'invalidateDueStatus'>> = {
    getDueStatuses: vi.fn(async () => [...rows.values()]),
    putDueStatuses: vi.fn(async (_userId: number, list: readonly StoredDueStatus[]) => {
      for (const r of list) {
        const old = rows.get(r.cmid);
        if (!old || r.kind === 'forum' || old.gen === r.gen) rows.set(r.cmid, r);
      }
    }),
    invalidateDueStatus: vi.fn(async (_userId: number, target: { cmid: number; kind: StatusKind }, at: number) => {
      const gen = (rows.get(target.cmid)?.gen ?? 0) + 1;
      rows.set(target.cmid, { ...target, status: null, checkedAt: at, gen });
    }),
  };
  return { rows, methods };
}

function setup(api: WebApi = siteApi(), statuses = memoryStatuses()) {
  const t = createTestContext();
  Object.assign(t.store, statuses.methods);
  /** A new request context each time (the per-request memo must not answer). */
  const fresh = (): ServiceContext => ({ ...t.ctx, moodle: async () => api });
  /** One due listing's status step, with the deferred store write settled. */
  const listing = async (opts: { refresh?: boolean; mode?: 'full' | 'light' } = {}) => {
    const ctx = fresh();
    const out = await attachSubmissions(ctx, ITEMS, {
      webStatus: opts.mode,
      stored: { refresh: opts.refresh === true },
    });
    await Promise.all(t.deferred.splice(0));
    return { out, at: oldestStoredStatus(ctx, out) };
  };
  return { api, t, statuses, fresh, listing };
}

const reads = (api: WebApi) => [...api.pageCalls, ...api.calls.map((c) => c.fn)].sort();
const minutes = (n: number) => n * 60_000;
const statusOf = (out: DueItem[], cmid: number) => out.find((i) => i.cmid === cmid)?.submission?.status;

describe('stored submission statuses (web channel)', () => {
  it('reads every status once, then none for 10 minutes; the list states the status time', async () => {
    const { api, statuses, listing } = setup();
    const first = await listing();
    // before: an overview page, the quiz reads (one page) and the questionnaire page on every listing
    expect(reads(api)).toEqual(
      [
        `GET ${OVERVIEW}`,
        `GET ${QUESTIONNAIRE}`,
        'mod_quiz_get_attempt_access_information',
        'mod_quiz_get_user_quiz_attempts',
      ].sort(),
    );
    expect(first.at).toBeNull(); // all live
    expect([...statuses.rows.keys()].sort()).toEqual([7201, 7301, 7401]);
    // one D1 read and one D1 write per listing
    expect(statuses.methods.getDueStatuses).toHaveBeenCalledTimes(1);
    expect(statuses.methods.putDueStatuses).toHaveBeenCalledTimes(1);

    api.calls.length = 0;
    api.pageCalls.length = 0;
    vi.setSystemTime(T0 + minutes(9));
    const second = await listing();
    expect(reads(api)).toEqual([]); // after: no Moodle request
    expect(second.out.map((i) => i.submission)).toEqual(first.out.map((i) => i.submission));
    expect(second.at).toBe(T0);
    expect(statuses.methods.putDueStatuses).toHaveBeenCalledTimes(1); // nothing new to store
  });

  it('reads a status again once it is older than 10 minutes', async () => {
    const { api, listing } = setup();
    await listing();
    api.calls.length = 0;
    api.pageCalls.length = 0;
    vi.setSystemTime(T0 + STATUS_MAX_AGE_MS + 1);
    const again = await listing();
    expect(reads(api)).toHaveLength(4);
    expect(again.at).toBeNull();
  });

  it('refresh reads every status live and stores the new time', async () => {
    const { api, statuses, listing } = setup();
    await listing();
    api.calls.length = 0;
    api.pageCalls.length = 0;
    vi.setSystemTime(T0 + minutes(2));
    const forced = await listing({ refresh: true });
    expect(reads(api)).toHaveLength(4);
    expect(forced.at).toBeNull();
    expect(statuses.rows.get(7201)?.checkedAt).toBe(T0 + minutes(2));
  });

  it('a failing or missing store reads live, never fails the listing', async () => {
    const broken = memoryStatuses();
    broken.methods.getDueStatuses = vi.fn(async () => {
      throw new Error('D1 down');
    });
    const { api, listing } = setup(siteApi(), broken);
    const r = await listing();
    expect(reads(api)).toHaveLength(4);
    expect(statusOf(r.out, 7301)).toBe('in-progress');
    const plain = createTestContext(); // no status methods (the local stdio store)
    const out = await attachSubmissions({ ...plain.ctx, moodle: async () => siteApi() }, ITEMS, {
      stored: { refresh: false },
    });
    expect(statusOf(out, 7201)).toBe('none');
  });

  it('never stores a light-plan questionnaire (the overview reads a saved draft as unanswered)', async () => {
    const { statuses, listing } = setup();
    await listing({ mode: 'light' });
    expect(statuses.rows.has(7401)).toBe(false);
    expect(statuses.rows.has(7201)).toBe(true);
  });

  it("the user's own submission drops that status at once; a listing that read before cannot store it back", async () => {
    const { api, statuses, listing, fresh } = setup();
    await listing();
    // no clock is involved: same millisecond as the listing's read
    await dropStatusesAfter(fresh(), 'assign_submit', { cmid: 7201 });
    expect(statuses.rows.get(7201)).toMatchObject({ status: null, gen: 1 });
    // a listing that read the generations before the write (gen 0) stores its answer after it: refused
    const stale = { status: 'none' as const, canContinue: true, submittedAt: null, graded: false, note: null };
    await statuses.methods.putDueStatuses(1, [
      { cmid: 7201, kind: 'assign', status: stale, checkedAt: T0 + 60_000, gen: 0 },
    ]);
    expect(statuses.rows.get(7201)?.status).toBeNull();
    api.calls.length = 0;
    api.pageCalls.length = 0;
    vi.setSystemTime(T0 + minutes(2));
    const after = await listing();
    expect(reads(api)).toEqual([`GET ${OVERVIEW}`]); // only the assignment's page; quiz + questionnaire stored
    expect(after.at).toBe(T0);
    // the re-read is stored under the tombstone's gen and answers again
    expect(statuses.rows.get(7201)).toMatchObject({ status: { status: 'none' }, gen: 1 });
  });

  it('a forum post through this service bumps the forum mark: every stored forum status stops answering', async () => {
    const statuses = memoryStatuses();
    const posted = { status: 'submitted' as const, canContinue: false, submittedAt: null, graded: false, note: null };
    await statuses.methods.putDueStatuses(1, [
      // stored by an isolate whose clock runs 5 min ahead: its row looks newer than the post below
      { cmid: 7501, kind: 'forum', status: posted, checkedAt: T0 + minutes(5), gen: 0 },
      { cmid: 7201, kind: 'assign', status: posted, checkedAt: T0 - minutes(1), gen: 0 },
    ]);
    const { fresh } = setup(siteApi(), statuses);
    await dropStatusesAfter(fresh(), 'forum_reply', { postId: 110 }); // the post, at T0
    expect(statuses.rows.get(0)?.checkedAt).toBeLessThan(T0 + minutes(5)); // a clock comparison would keep 7501
    vi.setSystemTime(T0 + minutes(6)); // 7501 is 1 min old: within the age limit
    const recall = await recallStatuses(fresh(), [
      { cmid: 7501, kind: 'forum' },
      { cmid: 7201, kind: 'assign' },
    ]);
    expect([...recall.hits.keys()]).toEqual([7201]);
    expect(recall.forumGen).toBe(1);
  });

  it('invalidates by action kind: submissions and questionnaires by cmid, forum posts by the mark, others not', async () => {
    const statuses = memoryStatuses();
    const { fresh } = setup(siteApi(), statuses);
    const calls = () => vi.mocked(statuses.methods.invalidateDueStatus).mock.calls.map((c) => c[1]);
    await dropStatusesAfter(fresh(), 'questionnaire_submit', { cmid: 7401 });
    await dropStatusesAfter(fresh(), 'forum_discussion', { forumId: 3 });
    await dropStatusesAfter(fresh(), 'forum_post_delete', { postId: 9 });
    await dropStatusesAfter(fresh(), 'forum_post_edit', { postId: 9 });
    await dropStatusesAfter(fresh(), 'mark_read', {});
    await dropStatusesAfter(fresh(), 'completion', { cmid: 7201 });
    await dropStatusesAfter(fresh(), 'assign_submit', { cmid: 'x' });
    expect(calls()).toEqual([
      { cmid: 7401, kind: 'questionnaire' },
      { cmid: 0, kind: 'forum' },
      { cmid: 0, kind: 'forum' },
    ]);
    expect(statuses.rows.get(0)?.gen).toBe(2);
  });

  describe('through confirmAction', () => {
    const submitRow = (userId: number): ActionRow => ({
      id: 'act_submit1',
      userId,
      kind: 'assign_submit',
      status: 'pending',
      approval: 'chat',
      title: 'Submit Report',
      details: [],
      warnings: [],
      payload: { channel: 'web', cmid: 7201 },
      target: 'assign_submit:7201',
      source: 'Test',
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      executedAt: null,
      result: null,
      error: null,
    });

    it('drops the stored status of the submitted assignment after the write', async () => {
      const { api, t, statuses, listing, fresh } = setup();
      await listing();
      await t.store.createAction(submitRow(t.ctx.user.id));
      const result = await confirmAction(fresh(), 'act_submit1', 'console');
      expect(result.status).toBe('executed');
      expect(statuses.rows.get(7201)?.status).toBeNull();
      api.calls.length = 0;
      api.pageCalls.length = 0;
      await listing();
      expect(reads(api)).toEqual([`GET ${OVERVIEW}`]);
    });

    it('drops it when the write may have gone through before the error', async () => {
      vi.mocked(executeSubmission).mockImplementation(async (api) => {
        (api as { writesSent?: number }).writesSent = 1; // the submit request left
        throw new MoodleError('Moodle refused the submission.', 'invalidparameter');
      });
      const { t, statuses, listing, fresh } = setup();
      await listing();
      await t.store.createAction(submitRow(t.ctx.user.id));
      const result = await confirmAction(fresh(), 'act_submit1', 'console');
      expect(result.status).toBe('failed');
      expect(statuses.methods.invalidateDueStatus).toHaveBeenCalledTimes(1);
      expect(statuses.rows.get(7201)?.status).toBeNull();
    });

    it('keeps it when the write never left', async () => {
      vi.mocked(executeSubmission).mockRejectedValue(new Error('refused before sending'));
      const { t, statuses, listing, fresh } = setup();
      await listing();
      vi.setSystemTime(T0 + 1_000);
      await t.store.createAction(submitRow(t.ctx.user.id));
      const result = await confirmAction(fresh(), 'act_submit1', 'console');
      expect(result.status).toBe('failed');
      expect(statuses.methods.invalidateDueStatus).not.toHaveBeenCalled();
      expect(statuses.methods.putDueStatuses).toHaveBeenCalledTimes(1); // the listing's write only
      expect(statuses.rows.get(7201)?.status).toMatchObject({ status: 'none' });
    });
  });
});
