import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetExceeded, MoodleBusy, MoodleUnavailable } from '../../../src/core/errors';
import { READ_ONLY_IN_FLIGHT } from '../../../src/core/moodle/web/request-line';
import { MAX_IN_FLIGHT, MoodleWebSession, type MoodleWebSessionOptions } from '../../../src/core/moodle/web/session';

const BASE = 'https://moodle.example.com';
const COOKIE = 'MoodleSession=abcdefghij0123456789xyz';

interface Call {
  path: string;
  /** The ajax functions of a service.php POST, in order; [] for other requests. */
  fns: string[];
  /** Their `courseid` args (null where there is none). */
  courses: Array<number | null>;
  settled: boolean;
  respond: (res?: Response) => void;
  fail: (e: unknown) => void;
}

const page = (body = '<p>ok</p>') => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
/** Headers at once, then a body that never arrives. */
const stalledBody = () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { status: 200 });

/** A session over a fetch whose answers the test gives by hand; an aborted fetch rejects unless `ignoreAbort`. */
function setup(extra: Partial<MoodleWebSessionOptions> = {}, { ignoreAbort = false } = {}) {
  const calls: Call[] = [];
  let maxPending = 0;
  const pending = () => calls.filter((c) => !c.settled).length;
  const fetchMock = vi.fn(
    (input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const call: Call = {
          path: new URL(String(input)).pathname,
          fns: ajaxEntries(init).map((e) => e.methodname),
          courses: ajaxEntries(init).map((e) => (typeof e.args?.courseid === 'number' ? e.args.courseid : null)),
          settled: false,
          respond: (res = page()) => {
            call.settled = true;
            resolve(res);
          },
          fail: (e) => {
            call.settled = true;
            reject(e);
          },
        };
        if (!ignoreAbort) {
          init?.signal?.addEventListener('abort', () => {
            call.settled = true;
            reject(new Error('aborted'));
          });
        }
        calls.push(call);
        maxPending = Math.max(maxPending, pending());
      }),
  );
  const onTimeout = vi.fn();
  const session = new MoodleWebSession({
    cookie: COOKIE,
    sesskey: 'Key0000001',
    moodleUserId: 7001,
    baseUrl: BASE,
    fetch: fetchMock as unknown as typeof fetch,
    charge: () => {},
    onTimeout,
    ...extra,
  });
  return { session, calls, fetchMock, onTimeout, maxPending: () => maxPending };
}

function ajaxEntries(init?: RequestInit): Array<{ methodname: string; args?: Record<string, unknown> }> {
  if (typeof init?.body !== 'string' || !init.body.startsWith('[')) return [];
  return JSON.parse(init.body) as Array<{ methodname: string; args?: Record<string, unknown> }>;
}

/** Moodle's answer to a service.php POST: every entry ok, its data the function name. */
const ajaxAnswer = (call: Call | undefined) =>
  new Response(JSON.stringify((call?.fns ?? []).map((fn) => ({ error: false, data: fn }))), {
    headers: { 'content-type': 'application/json' },
  });

const AJAX = '/lib/ajax/service.php';
const ajaxRespond = (call: Call | undefined) => call?.respond(ajaxAnswer(call));
const GET_STATE = 'core_courseformat_get_state';

/** Lets promise chains and stream reads run (setImmediate stays real; only timeouts and Date are faked). */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
}

/** Never rejects: `{ value }` or `{ error }`. */
const outcome = <T>(p: Promise<T>): Promise<{ value?: T; error?: unknown }> =>
  p.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

describe('MoodleWebSession request line', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => vi.useRealTimers());

  it('keeps at most MAX_IN_FLIGHT (2) requests on the wire and sends the rest in FIFO order', async () => {
    expect(MAX_IN_FLIGHT).toBe(2);
    const { session, calls, maxPending } = setup();
    const pages = ['/a', '/b', '/c', '/d', '/e'].map((p) => session.page(p));
    await flush();
    expect(calls.map((c) => c.path)).toEqual(['/a', '/b']);
    calls[0]?.respond();
    await flush();
    expect(calls.map((c) => c.path)).toEqual(['/a', '/b', '/c']);
    calls[2]?.respond();
    await flush();
    expect(calls.map((c) => c.path)).toEqual(['/a', '/b', '/c', '/d']);
    calls[1]?.respond();
    await flush();
    expect(calls.map((c) => c.path)).toEqual(['/a', '/b', '/c', '/d', '/e']);
    calls[3]?.respond();
    calls[4]?.respond();
    await expect(Promise.all(pages)).resolves.toHaveLength(5);
    expect(maxPending()).toBe(2);
  });

  it('honours maxInFlight', async () => {
    const { session, calls, maxPending } = setup({ maxInFlight: 1 });
    const pages = ['/a', '/b', '/c'].map((p) => session.page(p));
    for (let i = 0; i < 3; i++) {
      await flush();
      expect(calls).toHaveLength(i + 1);
      calls[i]?.respond();
    }
    await Promise.all(pages);
    expect(maxPending()).toBe(1);
  });

  it('starts the deadline of a pipelined request when the one ahead settles', async () => {
    const { session, calls, onTimeout } = setup();
    const a = session.page('/a');
    const b = session.page('/b');
    await flush();
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20_000);
    calls[0]?.respond();
    await flush();
    // 30 s after b was sent, but only 10 s of them were Moodle's own time on b
    await vi.advanceTimersByTimeAsync(10_000);
    calls[1]?.respond();
    await expect(Promise.all([a, b])).resolves.toHaveLength(2);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('a hanging head times out at timeoutMs; the requests behind it are judged on their own clocks', async () => {
    const { session, calls, onTimeout } = setup();
    const a = outcome(session.page('/a'));
    const b = session.page('/b');
    const c = session.page('/c');
    await flush();
    await vi.advanceTimersByTimeAsync(24_999);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect((await a).error).toBeInstanceOf(MoodleUnavailable);
    // c went out when a gave its place up; b's clock started then, c's waits for b
    expect(calls.map((x) => x.path)).toEqual(['/a', '/b', '/c']);
    await vi.advanceTimersByTimeAsync(24_000);
    calls[1]?.respond();
    await flush();
    await vi.advanceTimersByTimeAsync(20_000);
    calls[2]?.respond();
    await expect(Promise.all([b, c])).resolves.toHaveLength(2);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('aborts a request at twice its timeoutMs after sending even while the one ahead is still running', async () => {
    const { session, calls, onTimeout } = setup();
    const upload = outcome(session.send(`${BASE}/repository/repository_ajax.php`, { method: 'POST' }, 120_000));
    const b = outcome(session.page('/b'));
    await flush();
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(49_999);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await b).error).toBeInstanceOf(MoodleUnavailable);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    // the upload, the head, keeps its own clock (120 s from its send)
    await vi.advanceTimersByTimeAsync(70_000);
    expect((await upload).error).toBeInstanceOf(MoodleUnavailable);
    expect(onTimeout).toHaveBeenCalledTimes(2);
  });

  it('charges when a request leaves the line; a refusal fails that request only and frees its place', async () => {
    let charges = 0;
    const charge = vi.fn(() => {
      charges++;
      if (charges === 3) throw new BudgetExceeded();
    });
    const { session, calls } = setup({ charge });
    const pages = ['/a', '/b', '/c', '/d'].map((p) => outcome(session.page(p)));
    await flush();
    expect(charge).toHaveBeenCalledTimes(2); // queued requests are not charged yet
    calls[0]?.respond();
    await flush();
    expect((await pages[2])?.error).toBeInstanceOf(BudgetExceeded);
    expect(calls.map((c) => c.path)).toEqual(['/a', '/b', '/d']);
    calls[1]?.respond();
    calls[2]?.respond();
    const settled = await Promise.all(pages);
    expect(settled.map((s) => 'error' in s)).toEqual([false, false, true, false]);
    // every place came back: two more requests go out together
    const more = [session.page('/e'), session.page('/f')];
    await flush();
    expect(calls.slice(3).map((c) => c.path)).toEqual(['/e', '/f']);
    calls[3]?.respond();
    calls[4]?.respond();
    await Promise.all(more);
  });

  it('a busy mark set while requests wait stops them before they reach Moodle', async () => {
    let busyUntil = 0;
    const { session, calls } = setup({
      charge: () => {
        if (busyUntil > Date.now()) throw new MoodleBusy(busyUntil);
      },
    });
    const pages = ['/a', '/b', '/c', '/d'].map((p) => outcome(session.page(p)));
    await flush();
    busyUntil = Date.now() + 120_000;
    calls[0]?.respond();
    calls[1]?.respond();
    const settled = await Promise.all(pages);
    expect(settled.map((s) => ('error' in s ? s.error : null))).toEqual([
      null,
      null,
      expect.any(MoodleBusy),
      expect.any(MoodleBusy),
    ]);
    expect(calls).toHaveLength(2);
  });

  it('a timeout fails with MoodleBusy when onTimeout returns the busy mark, MoodleUnavailable otherwise', async () => {
    const marked = setup({ onTimeout: vi.fn(() => Date.now() + 120_000) });
    const busy = outcome(marked.session.page('/a'));
    await flush();
    await vi.advanceTimersByTimeAsync(25_000);
    const e = (await busy).error;
    expect(e).toBeInstanceOf(MoodleBusy);
    expect(e).toMatchObject({ code: 'moodle_busy', retryAfterSec: 120 });

    const noMark = vi.fn(() => undefined);
    const plain = setup({ onTimeout: noMark });
    const down = outcome(plain.session.page('/a'));
    await flush();
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await down).error).toBeInstanceOf(MoodleUnavailable);
    expect(noMark).toHaveBeenCalledTimes(1);
  });

  it('send() gives its place and its deadline up with the response headers', async () => {
    const { session, calls, onTimeout } = setup({ maxInFlight: 1 });
    const file = session.send(`${BASE}/pluginfile.php/1/mod_resource/content/0/a.pdf`, { method: 'GET' });
    const next = session.page('/b');
    await flush();
    expect(calls).toHaveLength(1);
    calls[0]?.respond(stalledBody());
    const res = await file;
    await flush();
    expect(calls.map((c) => c.path)).toEqual(['/pluginfile.php/1/mod_resource/content/0/a.pdf', '/b']);
    calls[1]?.respond();
    await next;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onTimeout).not.toHaveBeenCalled();
    await res.body?.cancel();
  });

  it('a page holds its place until the body is read', async () => {
    const { session, calls } = setup({ maxInFlight: 1 });
    const a = outcome(session.page('/a'));
    const b = session.page('/b');
    await flush();
    calls[0]?.respond(stalledBody());
    await flush();
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await a).error).toBeInstanceOf(MoodleUnavailable);
    await flush();
    expect(calls).toHaveLength(2);
    calls[1]?.respond();
    await b;
  });

  it('reports the wait before the deadline clock started (waitMs) apart from the total (ms)', async () => {
    const onSlow = vi.fn();
    const { session, calls } = setup({ onSlow });
    const pages = ['/a', '/b', '/c'].map((p) => session.page(p));
    await flush();
    await vi.advanceTimersByTimeAsync(12_000);
    calls[0]?.respond(); // a: 12 s, no wait; c goes out, b's clock starts
    await flush();
    await vi.advanceTimersByTimeAsync(3_000);
    calls[1]?.respond(); // b: 15 s in all, 12 s of them behind a
    await flush();
    await vi.advanceTimersByTimeAsync(11_000);
    calls[2]?.respond(); // c: 26 s in all, 15 s of them in the line and behind b
    await Promise.all(pages);
    const reports = Object.fromEntries(onSlow.mock.calls.map(([r]) => [r.path, r]));
    expect(reports['/a']).toMatchObject({ ms: 12_000, waitMs: 0, timedOut: false, status: 200 });
    expect(reports['/b']).toMatchObject({ ms: 15_000, waitMs: 12_000, timedOut: false });
    expect(reports['/c']).toMatchObject({ ms: 26_000, waitMs: 15_000, timedOut: false });
  });

  it('a timeout sets the busy mark before the next queued request is charged: no queued request is sent', async () => {
    let busyUntil = 0;
    const onTimeout = vi.fn(() => {
      busyUntil = Date.now() + 120_000;
      return busyUntil;
    });
    const charge = vi.fn(() => {
      if (busyUntil > Date.now()) throw new MoodleBusy(busyUntil);
    });
    const { session, calls } = setup({ charge, onTimeout });
    const pages = ['/a', '/b', '/c', '/d'].map((p) => outcome(session.page(p)));
    await flush();
    await vi.advanceTimersByTimeAsync(25_000);
    await flush();
    expect((await pages[0])?.error).toBeInstanceOf(MoodleBusy);
    expect((await pages[2])?.error).toBeInstanceOf(MoodleBusy);
    expect((await pages[3])?.error).toBeInstanceOf(MoodleBusy);
    expect(calls.map((x) => x.path)).toEqual(['/a', '/b']);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await pages[1])?.error).toBeInstanceOf(MoodleBusy); // b on its own clock, 25 s after a gave up
    expect(calls).toHaveLength(2);
  });

  it('a pipelined request times out exactly timeoutMs after the one ahead settled', async () => {
    const { session, calls, onTimeout } = setup();
    const a = session.page('/a');
    const b = outcome(session.page('/b'));
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    calls[0]?.respond();
    await a;
    await vi.advanceTimersByTimeAsync(24_999); // 34_999 ms after b was sent
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); // 35_000: 25 s of b's own time, well before the 50 s hard cap
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect((await b).error).toBeInstanceOf(MoodleUnavailable);
  });

  it('a failed fetch and a 5xx answer give their place to the next request', async () => {
    const { session, calls, onTimeout } = setup({ maxInFlight: 1 });
    const a = outcome(session.page('/a'));
    const b = outcome(session.page('/b'));
    const c = session.page('/c');
    await flush();
    calls[0]?.fail(new TypeError('fetch failed'));
    expect((await a).error).toBeInstanceOf(MoodleUnavailable);
    await flush();
    expect(calls.map((x) => x.path)).toEqual(['/a', '/b']);
    calls[1]?.respond(new Response('oops', { status: 502 }));
    expect((await b).error).toBeInstanceOf(MoodleUnavailable);
    await flush();
    expect(calls.map((x) => x.path)).toEqual(['/a', '/b', '/c']);
    calls[2]?.respond();
    await expect(c).resolves.toMatchObject({ status: 200 });
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it.each([
    ['page', (s: MoodleWebSession): Promise<unknown> => s.page('/a')],
    ['send', (s: MoodleWebSession) => s.send(`${BASE}/pluginfile.php/1/a.pdf`, { method: 'GET' })],
  ])('%s: a fetch ignoring the abort frees its place at the deadline; its late body is cancelled', async (_n, run) => {
    const { session, calls, onTimeout } = setup({ maxInFlight: 1 }, { ignoreAbort: true });
    const first = outcome(run(session));
    const next = session.page('/b');
    await flush();
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await first).error).toBeInstanceOf(MoodleUnavailable);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    await flush();
    expect(calls).toHaveLength(2);
    const cancel = vi.fn();
    const late = new ReadableStream({ pull: () => new Promise(() => {}), cancel });
    calls[0]?.respond(new Response(late, { status: 200 }));
    await flush();
    expect(cancel).toHaveBeenCalledTimes(1);
    calls[1]?.respond();
    await next;
  });

  it('falls back to MAX_IN_FLIGHT for a maxInFlight that is not a number', async () => {
    const { session, calls } = setup({ maxInFlight: Number.NaN });
    const pages = ['/a', '/b', '/c'].map((p) => session.page(p));
    await flush();
    expect(calls).toHaveLength(2);
    for (const c of calls) c.respond();
    await flush();
    calls[2]?.respond();
    await Promise.all(pages);
  });

  describe('read-only ajax lane', () => {
    const states = (session: MoodleWebSession, n: number) =>
      Array.from({ length: n }, (_, i) => outcome(session.ajax(GET_STATE, { courseid: i + 1 })));

    it('sends one tick of read-only calls as parallel POSTs while pages hold the line (lane cap kept)', async () => {
      expect(READ_ONLY_IN_FLIGHT).toBe(3);
      const { session, calls, onTimeout } = setup();
      const pages = ['/a', '/b', '/c'].map((p) => session.page(p));
      await flush();
      // 15 get_state calls: 4 POSTs (4, 4, 4, 3), at most 3 on the wire; none waits for the pages
      const answers = states(session, 15);
      await flush();
      const posts = () => calls.filter((c) => c.path === AJAX);
      expect(calls.filter((c) => c.path !== AJAX).map((c) => c.path)).toEqual(['/a', '/b']);
      expect(posts().map((c) => c.courses)).toEqual([
        [1, 2, 3, 4],
        [5, 6, 7, 8],
        [9, 10, 11, 12],
      ]);
      ajaxRespond(posts()[1]); // any lane POST that settles frees a place: the queued one goes next, in order
      await flush();
      expect(posts()[3]?.courses).toEqual([13, 14, 15]);
      expect(calls.some((c) => c.path === '/c')).toBe(false); // the line did not move
      for (const c of posts()) if (!c.settled) ajaxRespond(c);
      const settled = await Promise.all(answers);
      expect(settled.map((o) => o.value)).toEqual(Array(15).fill(GET_STATE));
      calls[0]?.respond();
      calls[1]?.respond();
      await flush();
      calls.find((c) => c.path === '/c')?.respond();
      await Promise.all(pages);
      expect(onTimeout).not.toHaveBeenCalled();
    });

    it('every lane POST has its own deadline from its send, not from the settling of the ones before it', async () => {
      const { session, calls, onTimeout } = setup();
      // 13 calls: POSTs of 4, 3, 3, 3; three go out at t = 0, the fourth waits for a place
      const answers = states(session, 13);
      await flush();
      const posts = () => calls.filter((c) => c.path === AJAX);
      expect(posts()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(15_000);
      ajaxRespond(posts()[0]);
      await flush();
      expect(posts()).toHaveLength(4); // sent at t = 15 s
      await vi.advanceTimersByTimeAsync(9_999);
      expect(onTimeout).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1); // t = 25 s: the 2nd and 3rd POSTs time out (a line would wait to 40 s)
      expect(onTimeout).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(14_999); // t = 39.999 s: the 4th is 24.999 s old
      expect(onTimeout).toHaveBeenCalledTimes(2);
      ajaxRespond(posts()[3]);
      const settled = await Promise.all(answers);
      expect(settled.map((o) => (o.error ? 'error' : 'ok'))).toEqual([
        ...Array(4).fill('ok'),
        ...Array(6).fill('error'),
        ...Array(3).fill('ok'),
      ]);
      expect(settled[5]?.error).toBeInstanceOf(MoodleUnavailable);
    });

    it('a mixed tick: one lock-taking POST through the line, the read-only calls in POSTs of their own', async () => {
      const { session, calls } = setup({ maxInFlight: 1 });
      const page = session.page('/a');
      await flush();
      const answers = Promise.all([
        session.ajax('core_course_get_module', { id: 1 }),
        session.ajax(GET_STATE, { courseid: 1 }),
        session.ajax('core_session_touch'),
        session.ajax('core_user_get_user_preferences', { name: 'x' }),
      ]);
      await flush();
      // the line (1 place) is held by the page: only the read-only POSTs went out
      expect(calls.map((c) => c.fns)).toEqual([[], [GET_STATE], ['core_user_get_user_preferences']]);
      ajaxRespond(calls[1]);
      ajaxRespond(calls[2]);
      calls[0]?.respond();
      await flush();
      expect(calls[3]?.fns).toEqual(['core_course_get_module', 'core_session_touch']);
      ajaxRespond(calls[3]);
      await expect(answers).resolves.toEqual([
        'core_course_get_module',
        GET_STATE,
        'core_session_touch',
        'core_user_get_user_preferences',
      ]);
      await page;
    });

    it('a lane timeout marks the session busy before queued lane and line requests are charged', async () => {
      let busyUntil = 0;
      const onTimeout = vi.fn(() => {
        busyUntil = Date.now() + 120_000;
        return busyUntil;
      });
      const charge = vi.fn(() => {
        if (busyUntil > Date.now()) throw new MoodleBusy(busyUntil);
      });
      const { session, calls } = setup({ charge, onTimeout }, { ignoreAbort: true });
      // t = 0: 13 get_state calls, three lane POSTs on the wire, the fourth queued on the lane
      const answers = states(session, 13);
      await flush();
      await vi.advanceTimersByTimeAsync(5_000);
      // t = 5 s: /a and /b on the line, /c queued behind them (their deadlines end after the lane's)
      const pages = ['/a', '/b', '/c'].map((p) => outcome(session.page(p)));
      await flush();
      expect(calls.map((c) => (c.path === AJAX ? c.courses.length : c.path))).toEqual([4, 3, 3, '/a', '/b']);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(onTimeout).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1); // t = 25 s: the three lane POSTs time out
      await flush();
      expect(onTimeout).toHaveBeenCalledTimes(3);
      const settled = await Promise.all(answers);
      expect(settled.every((o) => o.error instanceof MoodleBusy)).toBe(true);
      expect(settled[0]?.error).toMatchObject({ retryAfterSec: 120 });
      expect(calls).toHaveLength(5); // the queued lane POST never went out
      // a late answer is discarded unread
      const cancel = vi.fn();
      calls[0]?.respond(new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel })));
      await flush();
      expect(cancel).toHaveBeenCalledTimes(1);
      // the line: /a answers, the queued /c is stopped at its charge
      calls[3]?.respond();
      await flush();
      expect((await pages[2])?.error).toBeInstanceOf(MoodleBusy);
      expect(calls).toHaveLength(5);
      calls[4]?.respond();
      expect((await pages[0])?.value).toMatchObject({ status: 200 });
      expect((await pages[1])?.value).toMatchObject({ status: 200 });
      expect(charge).toHaveBeenCalledTimes(7); // 3 lane POSTs + /a + /b, then the refused lane POST and /c
    });
  });
});
