/** First loads of cached console reads: one at a time, and a busy Moodle is waited out instead of shown at once. */
import { moodleBusyDelayMs } from './errors';

/** How often a first load asks again after a `moodle_busy` answer, before the error is shown. */
export const BUSY_RETRIES = 2;

/** A first load that was dropped (its card went away or its key changed) before it started or while it waited. */
export const SKIPPED = Symbol('skipped');

const ignore = () => undefined;

/** The first loads waiting or running, as one chain; separate from the refresh chain so a page never waits behind it. */
let tail: Promise<unknown> = Promise.resolve();

/**
 * Runs `load` after the first loads asked before it settled. One Moodle web session serialises its requests, so the
 * cards of a page loading at once (each possibly a compute at Moodle when the server has no stored copy) would only
 * queue up there. A stored copy answers in milliseconds, so the chain costs little. `signal` aborted when the turn
 * comes skips the load (`SKIPPED`); a failed load does not hold up the next one.
 */
function inTurn<T>(load: () => Promise<T>, signal: AbortSignal): Promise<T | typeof SKIPPED> {
  const turn = tail.then<T | typeof SKIPPED>(() => (signal.aborted ? SKIPPED : load()));
  tail = turn.then(ignore, ignore);
  return turn;
}

/** Resolves after `ms`, or at once when `signal` aborts (the timer is cleared, nothing is left running). */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * A first load in its turn. When Moodle answers `moodle_busy` the load is retried after the server's `retryAfter`
 * (see moodleBusyDelayMs), at most `BUSY_RETRIES` times; the wait happens outside the chain, so other first loads
 * go on meanwhile. `onWaiting(true)` is called when the first busy answer starts the wait, `onWaiting(false)` when
 * the load ends (not after an abort: the caller no longer shows it). Any other error, or the last busy one, is thrown.
 * Aborting `signal` ends the wait at once and resolves `SKIPPED`, as does a load that settles after the abort.
 */
/** One try in turn: the answer, SKIPPED after an abort, or the wait (ms) before a retry; other errors are thrown. */
async function attempt<T>(
  load: () => Promise<T>,
  signal: AbortSignal,
  lastTry: boolean,
): Promise<{ done: T | typeof SKIPPED } | { retryIn: number }> {
  try {
    const result = await inTurn(load, signal);
    return { done: signal.aborted ? SKIPPED : result };
  } catch (e) {
    if (signal.aborted) return { done: SKIPPED };
    const delay = moodleBusyDelayMs(e);
    if (delay === null || lastTry) throw e;
    return { retryIn: delay };
  }
}

export async function firstLoad<T>(
  load: () => Promise<T>,
  signal: AbortSignal,
  onWaiting: (waiting: boolean) => void = ignore,
): Promise<T | typeof SKIPPED> {
  let waiting = false;
  try {
    for (let retries = 0; ; retries++) {
      const step = await attempt(load, signal, retries >= BUSY_RETRIES);
      if ('done' in step) return step.done;
      if (!waiting) {
        waiting = true;
        onWaiting(true);
      }
      await sleep(step.retryIn, signal);
      if (signal.aborted) return SKIPPED;
    }
  } finally {
    if (waiting && !signal.aborted) onWaiting(false);
  }
}
