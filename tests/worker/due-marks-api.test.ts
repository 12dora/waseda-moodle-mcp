/** PUT /api/due/marks: the console's manual marks on due items (services/due-marks.ts). */

import { beforeEach, describe, expect, it } from 'vitest';
import { createApi } from '../../src/worker/api';
import { SESSION_COOKIE, startSession } from '../../src/worker/auth';
import type { Env } from '../../src/worker/env';
import { createD1Store, type D1Store } from '../../src/worker/store-d1';
import { createTestD1 } from '../helpers/d1-sqlite';
import { MemoryKV } from '../helpers/memory-kv';

const ORIGIN = 'https://wasemoodle.example.com';
const MASTER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 9)));
const DUE_KEY = '/api/due?days=14&overdue_days=&course_id=';

const app = createApi();
let env: Env;
let store: D1Store;
let userId: number;
let cookie: string;
let ipCounter = 0;

function put(body: unknown, opts: { csrf?: boolean; signed?: boolean } = {}): Promise<Response> {
  const headers = new Headers({
    'CF-Connecting-IP': `198.51.100.${++ipCounter}`,
    'Content-Type': 'application/json',
    Origin: ORIGIN,
  });
  if (opts.signed !== false) headers.set('Cookie', cookie);
  if (opts.csrf !== false) headers.set('X-WMM', '1');
  const execCtx = {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  const req = new Request(`${ORIGIN}/api/due/marks`, { method: 'PUT', headers, body: JSON.stringify(body) });
  return Promise.resolve(app.fetch(req, env, execCtx));
}

beforeEach(async () => {
  const { db } = createTestD1();
  env = {
    DB: db,
    OAUTH_KV: new MemoryKV().asKV(),
    ASSETS: {} as Fetcher,
    MASTER_KEY,
    PUBLIC_URL: ORIGIN,
    REGISTRATION: 'allowlist',
    ALLOWED_MOODLE_USERIDS: '1001',
  } as Env;
  store = createD1Store(db);
  userId = (await store.upsertUser({ moodleUserId: 1001, fullname: 'Taro Yamada', lang: 'ja' })).id;
  const { cookieValue } = await startSession(store, userId, null);
  cookie = `${SESSION_COOKIE}=${cookieValue}`;
});

describe('PUT /api/due/marks', () => {
  it('sets, changes and clears a mark, drops the console copies and audits each change', async () => {
    await store.putConsoleCache(userId, DUE_KEY, { body: { items: [] }, createdAt: 1 });
    const done = await put({ key: 'cm:5001', state: 'done' });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ key: 'cm:5001', state: 'done' });
    expect(await store.getConsoleCache(userId, DUE_KEY)).toBeNull();

    expect(await (await put({ key: 'tx:1k2j3h', state: 'not_mine' })).json()).toEqual({
      key: 'tx:1k2j3h',
      state: 'not_mine',
    });
    expect((await store.listDueMarks(userId)).map((m) => [m.key, m.state]).sort()).toEqual([
      ['cm:5001', 'done'],
      ['tx:1k2j3h', 'not_mine'],
    ]);

    await store.putConsoleCache(userId, DUE_KEY, { body: { items: [] }, createdAt: 2 });
    const cleared = await put({ key: 'cm:5001', state: null });
    expect(await cleared.json()).toEqual({ key: 'cm:5001', state: null });
    expect((await store.listDueMarks(userId)).map((m) => m.key)).toEqual(['tx:1k2j3h']);
    expect(await store.getConsoleCache(userId, DUE_KEY)).toBeNull();

    const audit = await store.listAudit(userId, { limit: 10 });
    expect(audit.filter((a) => a.action === 'settings:due_mark').map((a) => [a.actor, a.detail])).toEqual([
      ['console', { key: 'cm:5001', state: null }],
      ['console', { key: 'tx:1k2j3h', state: 'not_mine' }],
      ['console', { key: 'cm:5001', state: 'done' }],
    ]);
  });

  it.each([
    [{ key: 'Report 3', state: 'done' }],
    [{ key: 'cm:5001', state: 'submitted' }],
    [{ key: 'cm:5001' }],
    [{ state: 'done' }],
  ])('answers 400 invalid_input for %o', async (body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_input' } });
    expect(await store.listDueMarks(userId)).toEqual([]);
  });

  it('needs the session and the CSRF header', async () => {
    expect((await put({ key: 'cm:1', state: 'done' }, { signed: false })).status).toBe(401);
    expect((await put({ key: 'cm:1', state: 'done' }, { csrf: false })).status).toBe(403);
    expect(await store.listDueMarks(userId)).toEqual([]);
  });
});
