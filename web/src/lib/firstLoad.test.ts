import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { BUSY_RETRIES, firstLoad, SKIPPED } from './firstLoad';

const deferred = <T>() => {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const busy = (retryAfter?: number) =>
  new ApiError(503, 'moodle_busy', 'busy', { error: { code: 'moodle_busy', retryAfter } });

/** Lets queued promise callbacks run (the chain advances through several `then`s). */
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('firstLoad: one at a time', () => {
  it('runs first loads one after another, in the order asked', async () => {
    const log: string[] = [];
    const gate = deferred<string>();
    const live = new AbortController();
    const a = firstLoad(() => {
      log.push('a:start');
      return gate.promise;
    }, live.signal);
    const b = firstLoad(async () => {
      log.push('b:start');
      return 'b';
    }, live.signal);
    const c = firstLoad(async () => {
      log.push('c:start');
      return 'c';
    }, live.signal);
    await flush();
    expect(log).toEqual(['a:start']);
    gate.resolve('a');
    expect(await a).toBe('a');
    expect(await b).toBe('b');
    expect(await c).toBe('c');
    expect(log).toEqual(['a:start', 'b:start', 'c:start']);
  });

  it('skips a load aborted before its turn and does not let it block the chain', async () => {
    const gate = deferred<string>();
    const live = new AbortController();
    const gone = new AbortController();
    const skipped = vi.fn(async () => 'never');
    const head = firstLoad(() => gate.promise, live.signal);
    const dropped = firstLoad(skipped, gone.signal);
    const after = firstLoad(async () => 'after', live.signal);
    gone.abort();
    gate.resolve('head');
    expect(await head).toBe('head');
    expect(await dropped).toBe(SKIPPED);
    expect(await after).toBe('after');
    expect(skipped).not.toHaveBeenCalled();
  });

  it('a failed load is thrown to its caller and does not hold up the next one', async () => {
    const live = new AbortController();
    const failed = firstLoad(() => Promise.reject(new ApiError(502, 'moodle_unavailable', 'down')), live.signal);
    const next = firstLoad(async () => 'ok', live.signal);
    await expect(failed).rejects.toMatchObject({ code: 'moodle_unavailable' });
    expect(await next).toBe('ok');
  });
  it('a load that settles after its abort resolves SKIPPED (answer or error)', async () => {
    const ok = deferred<string>();
    const okCtl = new AbortController();
    const answered = firstLoad(() => ok.promise, okCtl.signal);
    await flush();
    okCtl.abort();
    ok.resolve('late');
    await expect(answered).resolves.toBe(SKIPPED);

    const failCtl = new AbortController();
    const failed = firstLoad(async () => {
      await flush();
      throw new Error('late failure');
    }, failCtl.signal);
    await Promise.resolve();
    failCtl.abort();
    await expect(failed).resolves.toBe(SKIPPED);
  });
});

describe('firstLoad: Moodle busy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries after the server retryAfter, then returns the answer', async () => {
    const load = vi.fn<() => Promise<string>>().mockRejectedValueOnce(busy(12)).mockResolvedValue('copy');
    const states: boolean[] = [];
    const done = firstLoad(load, new AbortController().signal, (w) => states.push(w));
    await vi.advanceTimersByTimeAsync(11_999);
    expect(load).toHaveBeenCalledTimes(1);
    expect(states).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toBe('copy');
    expect(load).toHaveBeenCalledTimes(2);
    expect(states).toEqual([true, false]);
  });

  it('waits 30 s without retryAfter and keeps the wait within 5-60 s', async () => {
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new ApiError(503, 'moodle_busy', 'busy'))
      .mockRejectedValueOnce(busy(1))
      .mockResolvedValue('ok');
    const done = firstLoad(load, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_999); // 1 s is raised to 5 s
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toBe('ok');
  });

  it('retries at most twice, then shows the busy error', async () => {
    expect(BUSY_RETRIES).toBe(2);
    const load = vi.fn<() => Promise<string>>().mockRejectedValue(busy(5));
    const states: boolean[] = [];
    const done = firstLoad(load, new AbortController().signal, (w) => states.push(w));
    const settled = expect(done).rejects.toMatchObject({ code: 'moodle_busy' });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    expect(load).toHaveBeenCalledTimes(3);
    expect(states).toEqual([true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry other errors', async () => {
    const load = vi.fn<() => Promise<string>>().mockRejectedValue(new ApiError(502, 'moodle_unavailable', 'down'));
    await expect(firstLoad(load, new AbortController().signal)).rejects.toMatchObject({ code: 'moodle_unavailable' });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('aborting during the wait cancels the retry and leaves no timer', async () => {
    const load = vi.fn<() => Promise<string>>().mockRejectedValue(busy(20));
    const states: boolean[] = [];
    const ctl = new AbortController();
    const done = firstLoad(load, ctl.signal, (w) => states.push(w));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(1);
    ctl.abort();
    expect(await done).toBe(SKIPPED);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(states).toEqual([true]); // no state change after the abort
  });

  it('other first loads go on while one waits out a busy answer', async () => {
    const live = new AbortController();
    const waiting = firstLoad(
      vi.fn<() => Promise<string>>().mockRejectedValueOnce(busy(30)).mockResolvedValue('late'),
      live.signal,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await firstLoad(async () => 'other', live.signal)).toBe('other');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await waiting).toBe('late');
  });
});
