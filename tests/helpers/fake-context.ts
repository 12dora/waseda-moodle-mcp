/**
 * Test doubles for services: a fake MoodleApi (fn -> canned response or function), an in-memory Store
 * covering the commonly needed methods (anything else throws), and a ServiceContext that wires them.
 * Generic on purpose; other service tests can reuse it.
 */

import type {
  ActionRow,
  AuditRow,
  CourseListRow,
  CourseSnapshotRow,
  DraftUploadResult,
  MailApi,
  MoodleApi,
  ServiceContext,
  Signer,
  Store,
  UploadDraftRow,
  UserRow,
} from '../../src/core/context';
import { MoodleError } from '../../src/core/errors';
import { blocksClaim, SUPERSEDED_RESULT, supersedableIds } from '../../src/core/services/actions/target';
import type { DueMark, InferredSchedule, Scope, UserSettings } from '../../src/core/types';
import { ACTION_STATUS_FROM, DEFAULT_SETTINGS } from '../../src/core/types';

// ------------------------------------------------------------------ fake Moodle

type FakeParams = Record<string, unknown>;
/** A value is returned as-is; an Error is thrown; a function is called with the params (its result obeys the same rules). */
type FakeResponse = unknown | Error | ((params: FakeParams, callIndex: number) => unknown | Promise<unknown>);

interface FakeMoodle extends MoodleApi {
  calls: Array<{ fn: string; params: FakeParams }>;
  /** Number of real (non-memoised) calls to `fn`. */
  count(fn: string): number;
  /** Replace or add a response after construction. */
  set(fn: string, response: FakeResponse): void;
}

interface FakeMoodleOptions {
  baseUrl?: string;
  moodleUserId?: number;
  /** Memoise reads per (fn, params) like the real client does. Default true. */
  memoize?: boolean;
  fetchFile?: MoodleApi['fetchFile'];
  uploadToDraft?: MoodleApi['uploadToDraft'];
}

const WRITE_FN = /save|submit|add|send|(?<!get_)update|create|delete|(?<!over)view_|mark/;

function makeFakeMoodle(responses: Record<string, FakeResponse> = {}, opts: FakeMoodleOptions = {}): FakeMoodle {
  const table = new Map<string, FakeResponse>(Object.entries(responses));
  const memo = new Map<string, Promise<unknown>>();
  const calls: FakeMoodle['calls'] = [];
  const memoize = opts.memoize ?? true;

  const run = async (fn: string, params: FakeParams): Promise<unknown> => {
    calls.push({ fn, params });
    if (!table.has(fn)) throw new MoodleError(`No fake response registered for ${fn}`, 'fake_missing');
    const res = table.get(fn);
    const value = typeof res === 'function' ? await res(params, calls.length - 1) : res;
    if (value instanceof Error) throw value;
    return structuredClone(value);
  };

  const api: FakeMoodle = {
    baseUrl: opts.baseUrl ?? 'https://moodle.example.edu',
    moodleUserId: opts.moodleUserId ?? 1001,
    channel: 'ws',
    get callsMade() {
      return calls.length;
    },
    calls,
    count: (fn) => calls.filter((c) => c.fn === fn).length,
    set: (fn, response) => {
      table.set(fn, response);
      memo.clear();
    },
    call: <T>(fn: string, params: FakeParams = {}) => {
      if (!memoize || WRITE_FN.test(fn)) return run(fn, params) as Promise<T>;
      const key = `${fn}\u0000${JSON.stringify(params)}`;
      let p = memo.get(key);
      if (!p) {
        p = run(fn, params);
        memo.set(key, p);
      }
      return p as Promise<T>;
    },
    fetchFile: opts.fetchFile ?? (() => Promise.reject(new Error('fake fetchFile not provided'))),
    uploadToDraft:
      opts.uploadToDraft ??
      ((): Promise<DraftUploadResult> => Promise.reject(new Error('fake uploadToDraft not provided'))),
  };
  return api;
}

// ------------------------------------------------------------------ fake Store

interface FakeStoreState {
  users: Map<number, UserRow>;
  courseSnapshots: Map<string, CourseSnapshotRow>; // `${userId}:${courseId}`
  actions: Map<string, ActionRow>;
  uploadDrafts: Map<string, UploadDraftRow>;
  audit: AuditRow[];
  /** Every putCourseSnapshot call, in order. */
  snapshotWrites: CourseSnapshotRow[];
  syllabusCache: Map<string, { json: string; fetchedAt: number }>;
  sweptAt: Map<number, number>;
  inferredSchedules: Map<string, InferredSchedule>; // `${userId}:${courseId}`
  dueMarks: Map<string, DueMark & { userId: number }>; // `${userId}:${key}`
  /** Stored course lists by user id (only with the `courseLists` option; else the store has none). */
  courseLists: Map<number, CourseListRow>;
  /** Every putCourseList call, in order. */
  courseListWrites: Array<{ userId: number; parts: string[] }>;
}

interface FakeStore {
  store: Store;
  state: FakeStoreState;
}

/** The course list methods (services/course-list.ts), like the D1 store: a part left out keeps the stored one. */
function courseListImpl(state: FakeStoreState): Partial<Store> {
  return {
    getCourseList: async (userId) => state.courseLists.get(userId) ?? null,
    putCourseList: async (userId, { courses, access }) => {
      const cur = state.courseLists.get(userId) ?? { courses: null, coursesAt: null, access: null, accessAt: null };
      const parts = [courses ? 'courses' : '', access ? 'access' : ''].filter(Boolean);
      state.courseListWrites.push({ userId, parts });
      state.courseLists.set(userId, {
        courses: courses?.json ?? cur.courses,
        coursesAt: courses?.at ?? cur.coursesAt,
        access: access?.json ?? cur.access,
        accessAt: access?.at ?? cur.accessAt,
      });
    },
    deleteCourseList: async (userId) => void state.courseLists.delete(userId),
  };
}

function makeFakeStore(opts: { courseLists?: boolean } = {}): FakeStore {
  const state: FakeStoreState = {
    users: new Map(),
    courseSnapshots: new Map(),
    actions: new Map(),
    uploadDrafts: new Map(),
    audit: [],
    snapshotWrites: [],
    syllabusCache: new Map(),
    sweptAt: new Map(),
    inferredSchedules: new Map(),
    dueMarks: new Map(),
    courseLists: new Map(),
    courseListWrites: [],
  };

  const impl: Partial<Store> = {
    getUser: async (id) => state.users.get(id) ?? null,

    updateSettings: async (id, settings) => {
      const cur = state.users.get(id);
      if (cur) state.users.set(id, { ...cur, settings });
    },
    getSyllabusCache: async (idnumbers) => {
      const out = new Map<string, { json: string; fetchedAt: number }>();
      for (const id of idnumbers) {
        const row = state.syllabusCache.get(id);
        if (row) out.set(id, row);
      }
      return out;
    },
    putSyllabusCache: async (idnumber, json, fetchedAt) => void state.syllabusCache.set(idnumber, { json, fetchedAt }),
    listSweepUsers: async (limit) =>
      [...state.users.values()]
        .sort((a, b) => (state.sweptAt.get(a.id) ?? -1) - (state.sweptAt.get(b.id) ?? -1) || a.id - b.id)
        .slice(0, limit),
    markSwept: async (userId, at) => void state.sweptAt.set(userId, at),
    setScopeCourseIds: async (userId, ids) => {
      const cur = state.users.get(userId);
      if (cur) state.users.set(userId, { ...cur, scopeCourseIds: [...ids] });
    },

    getInferredSchedules: async (userId) => {
      const out = new Map<number, InferredSchedule>();
      for (const [k, v] of state.inferredSchedules) {
        const [owner, courseId] = k.split(':').map(Number);
        if (owner === userId && courseId !== undefined) out.set(courseId, v);
      }
      return out;
    },
    putInferredSchedules: async (userId, schedules) => {
      for (const [courseId, s] of schedules) state.inferredSchedules.set(`${userId}:${courseId}`, s);
    },

    listDueMarks: async (userId) =>
      [...state.dueMarks.values()]
        .filter((m) => m.userId === userId)
        .map(({ key, state: s, markedAt }) => ({ key, state: s, markedAt })),
    putDueMark: async (userId, mark) => void state.dueMarks.set(`${userId}:${mark.key}`, { ...mark, userId }),
    deleteDueMark: async (userId, key) => state.dueMarks.delete(`${userId}:${key}`),

    getCourseSnapshots: async (userId) => [...state.courseSnapshots.values()].filter((r) => r.userId === userId),
    putCourseSnapshot: async (row) => {
      state.snapshotWrites.push(row);
      state.courseSnapshots.set(`${row.userId}:${row.courseId}`, row);
    },
    touchCourseSnapshot: async (userId, courseId, checkedAt) => {
      const cur = state.courseSnapshots.get(`${userId}:${courseId}`);
      if (cur) state.courseSnapshots.set(`${userId}:${courseId}`, { ...cur, checkedAt });
    },

    createAction: async (row) => void state.actions.set(row.id, row),
    getAction: async (id) => state.actions.get(id) ?? null,
    updateAction: async (id, patch) => {
      const cur = state.actions.get(id);
      if (!cur || (patch.status !== undefined && cur.status !== ACTION_STATUS_FROM[patch.status])) return false;
      state.actions.set(id, { ...cur, ...patch });
      return true;
    },
    claimAction: async (id, userId, now) => {
      const cur = state.actions.get(id);
      if (!cur || cur.userId !== userId || cur.status !== 'pending' || cur.expiresAt <= now) return false;
      if ([...state.actions.values()].some((s) => blocksClaim(s, cur, now))) return false;
      state.actions.set(id, { ...cur, status: 'executing' });
      return true;
    },
    supersedeActions: async (userId, target, now) => {
      const ids = supersedableIds(state.actions.values(), userId, target, now);
      for (const id of ids) {
        const cur = state.actions.get(id);
        if (cur) state.actions.set(id, { ...cur, status: 'superseded', result: SUPERSEDED_RESULT });
      }
      return ids;
    },
    listActions: async (userId, o) =>
      [...state.actions.values()]
        .filter(
          (a) =>
            a.userId === userId &&
            (!o.status || a.status === o.status) &&
            (o.target === undefined || a.target === o.target) &&
            (o.before === undefined || a.createdAt < o.before),
        )
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, o.limit),

    createUploadDraft: async (row) => void state.uploadDrafts.set(row.id, row),
    getUploadDraft: async (id) => state.uploadDrafts.get(id) ?? null,
    consumeUploadDraft: async (id) => {
      const cur = state.uploadDrafts.get(id);
      if (!cur || cur.expiresAt <= Date.now()) return false;
      state.uploadDrafts.set(id, { ...cur, expiresAt: 0 });
      return true;
    },
    appendUploadedFile: async (id, file) => {
      const cur = state.uploadDrafts.get(id);
      if (cur) {
        state.uploadDrafts.set(id, { ...cur, files: [...cur.files, file], totalBytes: cur.totalBytes + file.size });
      }
    },

    audit: async (row) => void state.audit.push(row),
    listAudit: async (userId, o) =>
      state.audit
        .filter((r) => r.userId === userId)
        .reverse()
        .slice(0, o.limit),
  };

  if (opts.courseLists) Object.assign(impl, courseListImpl(state));

  // Methods nobody implemented fail loudly instead of returning undefined.
  const store = new Proxy(impl, {
    get(target, prop) {
      if (prop in target) return target[prop as keyof Store];
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      return () => {
        throw new Error(`FakeStore.${prop} is not implemented`);
      };
    },
  }) as Store;

  return { store, state };
}

// ------------------------------------------------------------------ fake Signer + context

const fakeSigner: Signer = {
  async sign(payload, ttlSec) {
    const json = JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec });
    return `fake.${btoa(String.fromCharCode(...new TextEncoder().encode(json)))}`;
  },
  async verify<T extends Record<string, unknown>>(ticket: string) {
    if (!ticket.startsWith('fake.')) return null;
    try {
      const bytes = Uint8Array.from(atob(ticket.slice(5)), (c) => c.charCodeAt(0));
      const payload = JSON.parse(new TextDecoder().decode(bytes)) as T & { exp: number };
      return payload.exp < Math.floor(Date.now() / 1000) ? null : payload;
    } catch {
      return null;
    }
  },
};

function makeUser(patch: Partial<Omit<UserRow, 'settings'>> & { settings?: Partial<UserSettings> } = {}): UserRow {
  const { settings, ...rest } = patch;
  return {
    id: 1,
    moodleUserId: 1001,
    fullname: 'Taro Yamada',
    lang: 'en',
    createdAt: 0,
    lastSeenAt: null,
    ...rest,
    settings: { ...DEFAULT_SETTINGS, ...settings },
  };
}

export interface FakeContextOptions extends FakeMoodleOptions {
  responses?: Record<string, FakeResponse>;
  user?: Parameters<typeof makeUser>[0];
  scopes?: Scope[];
  mode?: 'worker' | 'stdio';
  publicUrl?: string;
  source?: string;
  /** Mail client of a user with a mail connection (tests/helpers/fake-mail.ts); omitted = no mail connection. */
  mail?: MailApi;
  /**
   * The store keeps course lists (services/course-list.ts). Off by default: the course list methods then fail, which
   * the service treats as "no copy", so every request reads Moodle as before.
   */
  courseLists?: boolean;
}

export interface FakeContext {
  ctx: ServiceContext;
  api: FakeMoodle;
  store: Store;
  state: FakeStoreState;
  /** Promises passed to ctx.defer. */
  deferred: Promise<unknown>[];
}

export function makeFakeContext(opts: FakeContextOptions = {}): FakeContext {
  const api = makeFakeMoodle(opts.responses, opts);
  const fake = makeFakeStore({ courseLists: opts.courseLists });
  const deferred: Promise<unknown>[] = [];
  const user = makeUser({ moodleUserId: api.moodleUserId, ...opts.user });
  fake.state.users.set(user.id, user);
  const ctx: ServiceContext = {
    user,
    store: fake.store,
    signer: fakeSigner,
    moodle: async () => api,
    publicUrl: opts.publicUrl ?? 'https://wasemoodle.example.com',
    mode: opts.mode ?? 'worker',
    scopes: opts.scopes ?? ['moodle:read'],
    source: opts.source ?? 'Test',
    defer: (p) => void deferred.push(p),
  };
  const { mail } = opts;
  if (mail) ctx.mail = async () => mail;
  return { ctx, api, store: fake.store, state: fake.state, deferred };
}
