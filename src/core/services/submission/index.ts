/**
 * The user's own progress on due items: assignment submissions, quiz attempts, questionnaire answers, and on the web
 * channel forum posts (forum-posts.ts; the web service has no per-user post list, so forums stay unchecked there).
 * The calendar keeps listing questionnaires after they are answered and quizzes whatever the attempts, so the
 * listing asks Moodle: round 1 resolves course modules to instance ids (one batched call), round 2 reads the
 * statuses (one more). On the web channel there is no batch: statuses are read from pages within the call budget
 * (web-status.ts). Best effort: any failure, or a check the budget leaves out, leaves `submission: null`.
 * With `stored`, statuses read at most 10 minutes ago answer from D1 (status-cache.ts) and only the rest is read.
 */

import type { MoodleApi, ServiceContext } from '../../context';
import { isObj } from '../../moodle/wire';
import { nowMs, toMs } from '../../time';
import type { DueItem, DueSubmission } from '../../types';
import { assignStatusRequest, parseAssignStatus } from './assign';
import { type BatchRequest, type BatchResult, callBatch } from './batch';
import { parseQuestionnaire, questionnaireRequest } from './questionnaire';
import { parseQuizState, quizAccessRequest, quizAttemptsRequest } from './quiz';
import { keepStatuses, recallStatuses } from './status-cache';
import { readWebStatuses, type WebStatusMode } from './web-status';

type Kind = 'assign' | 'quiz' | 'questionnaire';
type Target = DueItem & { cmid: number; kind: Kind | 'forum' };
type TemplateTarget = Target & { kind: Kind };
type Statuses = Map<number, DueSubmission | null>;

/** Default cap: one or two batched calls for the MCP / console due list. The overview passes a higher cap. */
const DEFAULT_CHECKED = 40;
const CHECKED_KINDS: ReadonlySet<string> = new Set<Kind>(['assign', 'quiz', 'questionnaire']);

interface AttachSubmissionsOptions {
  /** Distinct cmids to look up (nearest deadline first). Default 40. */
  maxSubmissionChecks?: number;
  /** How many pages the web channel may read for them (web-status.ts). Default 'full'. */
  webStatus?: WebStatusMode;
  /**
   * Use the stored statuses (status-cache.ts: at most 10 minutes old) and store the live reads; `refresh` reads every
   * status live (and stores it). Absent: live only, nothing stored.
   */
  stored?: { refresh: boolean };
}

interface ReadOptions {
  mode?: WebStatusMode;
  stored?: { refresh: boolean };
}

/**
 * A standard forum (mod_forum): the posts page read for it lists only those. Advanced forums (mod_hsuforum, also kind
 * 'forum') have their own posts page, not read yet: they stay unchecked and cost no request.
 */
const isStandardForum = (i: DueItem) => i.kind === 'forum' && !/\/mod\/hsuforum\//.test(i.url);

/** `web`: standard forums count too (their posts are read from a page). */
const isTarget = (i: DueItem, web: boolean): i is Target =>
  i.cmid !== null && !i.closed && (CHECKED_KINDS.has(i.kind) || (web && isStandardForum(i)));

function checkLimit(v: number | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_CHECKED;
  return Math.max(0, Math.trunc(v));
}

/** The deadline, or the opening time of an item not open yet; an open item without a deadline is undated. */
function deadlineMs(item: DueItem): number | null {
  const at = item.dueAt ?? (item.notOpenYet ? item.opensAt : null);
  return at === null ? null : toMs(at);
}

/** Closest overdue and closest upcoming first; undated last. Equal distance keeps listing order. */
function byNearness(now: number, a: DueItem, b: DueItem): number {
  const ta = deadlineMs(a);
  const tb = deadlineMs(b);
  if (ta === tb) return 0;
  if (ta === null) return 1;
  if (tb === null) return -1;
  return Math.abs(ta - now) - Math.abs(tb - now);
}

/** Distinct cmids, nearest deadline first. */
function pickTargets(items: readonly DueItem[], max: number, web: boolean): Target[] {
  const seen = new Set<number>();
  const out: Target[] = [];
  for (const item of items) {
    if (!isTarget(item, web) || seen.has(item.cmid)) continue;
    seen.add(item.cmid);
    out.push(item);
  }
  const now = nowMs();
  out.sort((a, b) => byNearness(now, a, b));
  return out.slice(0, max);
}

// ------------------------------------------------------------------ round 1: cmid -> instance

/** `core_course_get_course_module` answers `{cm:{…}}`; only a module of the expected type counts. */
function instanceOf(data: unknown, kind: Kind): number | null {
  const cm = isObj(data) && isObj(data.cm) ? data.cm : data;
  if (!isObj(cm) || cm.modname !== kind) return null;
  return typeof cm.instance === 'number' && cm.instance > 0 ? cm.instance : null;
}

const moduleRequest = (t: TemplateTarget): BatchRequest => ({
  fn: 'core_course_get_course_module',
  args: { cmid: t.cmid },
});

/** cmid -> instance id for the assignments and quizzes (questionnaires are read by cmid). */
async function resolveInstances(api: MoodleApi, targets: readonly TemplateTarget[]): Promise<Map<number, number>> {
  const needed = targets.filter((t) => t.kind !== 'questionnaire');
  const results = await callBatch(api, needed.map(moduleRequest));
  const out = new Map<number, number>();
  needed.forEach((t, i) => {
    const res = results[i];
    const instance = res?.ok ? instanceOf(res.data, t.kind) : null;
    if (instance !== null) out.set(t.cmid, instance);
  });
  return out;
}

// ------------------------------------------------------------------ round 2: statuses

interface Job {
  cmid: number;
  kind: Kind;
  requests: BatchRequest[];
}

function requestsFor(t: TemplateTarget, instance: number | undefined, moodleUserId: number): BatchRequest[] {
  if (t.kind === 'questionnaire') return [questionnaireRequest(t.cmid, moodleUserId)];
  if (instance === undefined) return [];
  if (t.kind === 'assign') return [assignStatusRequest(instance)];
  return [quizAttemptsRequest(instance), quizAccessRequest(instance)];
}

/** The first result carries the main data; a quiz adds its access information as the second. */
function parseJob(kind: Kind, results: readonly BatchResult[]): DueSubmission | null {
  const [main, extra] = results;
  if (!main?.ok) return null;
  if (kind === 'assign') return parseAssignStatus(main.data);
  if (kind === 'questionnaire') return parseQuestionnaire(main.data);
  return parseQuizState({ attempts: main.data, access: extra?.ok ? extra.data : null });
}

/** Forums are not read here (left absent, so unchecked). */
async function readTemplateStatuses(api: MoodleApi, targets: readonly Target[]): Promise<Statuses> {
  const own = targets.filter((t): t is TemplateTarget => t.kind !== 'forum');
  const instances = await resolveInstances(api, own);
  const jobs: Job[] = own.map((t) => ({
    cmid: t.cmid,
    kind: t.kind,
    requests: requestsFor(t, instances.get(t.cmid), api.moodleUserId),
  }));
  const results = await callBatch(
    api,
    jobs.flatMap((j) => j.requests),
  );
  const out: Statuses = new Map();
  let offset = 0;
  for (const job of jobs) {
    const mine = results.slice(offset, offset + job.requests.length);
    offset += job.requests.length;
    out.set(job.cmid, job.requests.length === 0 ? null : parseJob(job.kind, mine));
  }
  return out;
}

/** The one place the channel picks how statuses are read (web: pages within the budget, web-status.ts). */
const readStatuses = (
  api: MoodleApi,
  targets: readonly Target[],
  mode: WebStatusMode | undefined,
): Promise<Statuses> =>
  api.channel === 'web' ? readWebStatuses(api, targets, mode) : readTemplateStatuses(api, targets);

// ------------------------------------------------------------------ memo + apply

/** One lookup per cmid per request: the MCP tool and the console API may both list due items. */
const memos = new WeakMap<ServiceContext, Map<number, Promise<DueSubmission | null>>>();

function memoOf(ctx: ServiceContext): Map<number, Promise<DueSubmission | null>> {
  const found = memos.get(ctx);
  if (found) return found;
  const created = new Map<number, Promise<DueSubmission | null>>();
  memos.set(ctx, created);
  return created;
}

async function fetchStatuses(ctx: ServiceContext, targets: readonly Target[], mode?: WebStatusMode): Promise<Statuses> {
  try {
    return await readStatuses(await ctx.moodle(), targets, mode);
  } catch (e) {
    console.error('[waseda-moodle] submission check failed:', e instanceof Error ? e.name : typeof e);
    return new Map();
  }
}

/** Stored statuses that still answer, the rest read live (and stored when `opts.stored`). */
async function recallOrRead(ctx: ServiceContext, targets: readonly Target[], opts: ReadOptions): Promise<Statuses> {
  // read before Moodle: the generations the live answers are stored under (refresh: no hits, same read)
  const recall = await recallStatuses(ctx, opts.stored ? targets : [], opts.stored?.refresh !== true);
  const live = targets.filter((t) => !recall.hits.has(t.cmid));
  const started = { at: nowMs(), mode: opts.mode, recall };
  const read = live.length > 0 ? await fetchStatuses(ctx, live, opts.mode) : new Map<number, DueSubmission | null>();
  if (opts.stored) keepStatuses(ctx, live, read, started);
  const out: Statuses = new Map(read);
  for (const [cmid, hit] of recall.hits) out.set(cmid, hit.status);
  return out;
}

async function statesFor(ctx: ServiceContext, targets: readonly Target[], opts: ReadOptions): Promise<Statuses> {
  const memo = memoOf(ctx);
  const fresh = targets.filter((t) => !memo.has(t.cmid));
  if (fresh.length > 0) {
    const run = recallOrRead(ctx, fresh, opts);
    for (const t of fresh)
      memo.set(
        t.cmid,
        run.then((m) => m.get(t.cmid) ?? null),
      );
  }
  const out: Statuses = new Map();
  for (const t of targets) out.set(t.cmid, (await memo.get(t.cmid)) ?? null);
  return out;
}

/** A submitted (or posted to) item is no longer outstanding: it cannot be overdue, even when done late. */
function withState(item: DueItem, state: DueSubmission | null): DueItem {
  return { ...item, submission: state, overdue: state?.status === 'submitted' ? false : item.overdue };
}

/** Whether forums are checked: only the web channel can read the user's posts (a page per course). */
async function readsForums(ctx: ServiceContext, items: readonly DueItem[]): Promise<boolean> {
  if (!items.some((i) => isTarget(i, true) && i.kind === 'forum')) return false;
  return (await ctx.moodle()).channel === 'web';
}

/**
 * Adds `submission` to assignments, quizzes and questionnaires (and forums on the web channel) with a cmid, not
 * closed; everything else keeps its value. Never throws: on any failure the items come back unchanged.
 */
export async function attachSubmissions(
  ctx: ServiceContext,
  items: DueItem[],
  opts: AttachSubmissionsOptions = {},
): Promise<DueItem[]> {
  try {
    const web = await readsForums(ctx, items);
    const targets = pickTargets(items, checkLimit(opts.maxSubmissionChecks), web);
    if (targets.length === 0) return items;
    const states = await statesFor(ctx, targets, { mode: opts.webStatus, stored: opts.stored });
    return items.map((item) => {
      if (!isTarget(item, web) || !states.has(item.cmid)) return item;
      return withState(item, states.get(item.cmid) ?? null);
    });
  } catch {
    return items;
  }
}
