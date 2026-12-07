/**
 * The request line of one web session. Moodle runs the lock-taking requests of one session one after another, so a
 * request sent behind our own in-flight requests spends its time waiting in Moodle's queue, not being worked on. The
 * line keeps at most `max` requests on the wire (the rest wait here, first in first out) and starts each request's
 * deadline clock only when it reaches the head: when every request sent before it has settled.
 *
 * A parallel line (the read-only ajax lane) carries requests Moodle runs without the session lock: they do not wait
 * for each other in Moodle, so each deadline clock starts when the request is sent.
 */

import { MoodleUnavailable } from '../../errors';
import { maintenanceError } from './page-errors';

/**
 * Requests of one session on the wire at once: one that Moodle runs plus one pipelined behind it. More would only
 * wait in Moodle's queue on their own deadline; the pipelined one keeps the network overlap (measured to save about a
 * fifth of the time against strictly one at a time).
 */
export const MAX_IN_FLIGHT = 2;

/**
 * Read-only ajax POSTs of one session on the wire at once, beside the line's MAX_IN_FLIGHT. A Workers invocation keeps
 * at most 6 connections open at once (D1 queries and other fetches included; the rest wait in the runtime with their
 * deadline running): 2 + 3 leaves one for D1 and the syllabus or other fetches that overlap Moodle requests.
 */
export const READ_ONLY_IN_FLIGHT = 3;

export interface Timing {
  /** From the call to the settle, the wait in the line included. */
  ms: number;
  /** Of `ms`, the time before the deadline clock started: in the line and behind earlier in-flight requests. */
  waitMs: number;
  /** The deadline aborted the request. */
  timedOut: boolean;
}

export interface Job<T> {
  timeoutMs: number;
  /**
   * Runs as the request leaves the line, before it is sent (not at enqueue: a busy mark or the end of the session set
   * meanwhile stops the request here); a throw fails this request only.
   */
  ready: () => void;
  /** The request itself; `signal` aborts at the deadline. The place is held until the returned promise settles. */
  send: (signal: AbortSignal) => Promise<T>;
  /**
   * After a request that was sent settled (any outcome), before its promise does and before its place is handed on:
   * a busy mark set here stops the next waiting request at its `ready`.
   */
  settled: (timing: Timing) => void;
}

export const discard = (res: Response) => {
  res.body?.cancel().catch(() => {});
};

const TIMED_OUT = 'The request ran out of time.';

/** Calls an owner's hook: a throw or a rejection is ignored; returns what it returned (undefined after a throw). */
export const best = <T>(f: () => T): T | undefined => {
  try {
    const v = f();
    Promise.resolve(v).catch(() => {});
    return v;
  } catch {
    return undefined;
  }
};

/** `res`, unless the deadline passed while it was on its way: then its body is cancelled unread and this throws. */
export function arrived(res: Response, signal: AbortSignal): Response {
  if (!signal.aborted) return res;
  discard(res);
  throw new Error(TIMED_OUT);
}

/**
 * `work`, or a rejection as soon as `signal` aborts (a fetch or body read that ignores the abort must not hold the
 * request's place). A Response that arrives after the abort is discarded.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error(TIMED_OUT));
      work.then((v) => (v instanceof Response ? discard(v) : undefined)).catch(() => {});
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** A request on the wire: its abort signal and its deadline clocks. */
export class Turn {
  /** Aborted when the deadline passes: `timeoutMs` after the clock started, or the hard cap after sending. */
  readonly signal: AbortSignal;
  /** When the deadline clock started (epoch ms); null while requests sent before this one are still in flight. */
  clockAt: number | null = null;
  private readonly ac = new AbortController();
  private clock: ReturnType<typeof setTimeout> | undefined;
  private readonly cap: ReturnType<typeof setTimeout>;
  private finished = false;

  constructor(
    private readonly line: RequestLine,
    private readonly timeoutMs: number,
    /** Requests sent before this one that are still in flight. */
    readonly ahead: Set<Turn>,
  ) {
    this.signal = this.ac.signal;
    // a head that never settles must not hold the requests behind it forever
    this.cap = setTimeout(() => this.ac.abort(), 2 * timeoutMs);
    if (ahead.size === 0) this.startClock();
  }

  startClock(): void {
    if (this.clockAt !== null || this.finished) return;
    this.clockAt = Date.now();
    this.clock = setTimeout(() => this.ac.abort(), this.timeoutMs);
  }

  /** The request settled (any outcome): stops its clocks and leaves the wire (run frees its place). Idempotent. */
  done(): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.clock);
    clearTimeout(this.cap);
    this.line.settled(this);
  }
}

export class RequestLine {
  /** Requests on the wire. */
  private readonly onWire = new Set<Turn>();
  /** Places taken: requests on the wire plus those handed a place that have not gone out yet. */
  private held = 0;
  private readonly waiting: Array<() => void> = [];

  private readonly max: number;

  /** `parallel`: the requests do not queue behind each other in Moodle, so every deadline starts at the send. */
  constructor(
    max = MAX_IN_FLIGHT,
    private readonly parallel = false,
  ) {
    this.max = Number.isFinite(max) ? Math.max(1, Math.trunc(max)) : MAX_IN_FLIGHT;
  }

  /** A parallel line (requests Moodle runs without the session lock): READ_ONLY_IN_FLIGHT at once by default. */
  static parallel(max = READ_ONLY_IN_FLIGHT): RequestLine {
    return new RequestLine(max, true);
  }

  /**
   * Runs one request: waits for a place (first in first out), calls `ready`, sends with a deadline that starts at
   * the head of the line (parallel line: at the send; hard cap: twice `timeoutMs` after sending), and frees the place
   * on every outcome.
   */
  async run<T>(job: Job<T>): Promise<T> {
    const queued = Date.now();
    const wait = this.place();
    if (wait) await wait;
    try {
      job.ready();
    } catch (e) {
      this.free();
      throw e;
    }
    const turn = new Turn(this, job.timeoutMs, new Set(this.parallel ? [] : this.onWire));
    this.onWire.add(turn);
    try {
      return await untilAborted(job.send(turn.signal), turn.signal);
    } finally {
      turn.done();
      const now = Date.now();
      try {
        job.settled({ ms: now - queued, waitMs: (turn.clockAt ?? now) - queued, timedOut: turn.signal.aborted });
      } finally {
        this.free(); // only now: what `settled` recorded (a busy mark) applies to the next request
      }
    }
  }

  /** Takes a place: null when one is free and nobody waits (go at once), else a promise for when one is handed on. */
  private place(): Promise<void> | null {
    if (this.held < this.max && this.waiting.length === 0) {
      this.held++;
      return null;
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  /** Gives a place back: the next waiting request gets it. */
  private free(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.held = Math.max(0, this.held - 1);
  }

  /** Called by Turn.done: requests that were waiting only for this one start their clocks now. */
  settled(turn: Turn): void {
    this.onWire.delete(turn);
    for (const t of this.onWire) {
      if (t.ahead.delete(turn) && t.ahead.size === 0) t.startClock();
    }
  }
}

/** `url` without its sesskey (it authorises writes); ids and names stay. */
function withoutSesskey(url: string): URL {
  const u = new URL(url);
  u.searchParams.delete('sesskey');
  return u;
}

/** A request's path and query for a trace log, without the sesskey. */
export function tracePath(url: string): string {
  const u = withoutSesskey(url);
  return `${u.pathname}${u.search}`;
}

/** A page address safe to show the user: no sesskey (forms and confirmations carry it in the query). */
export const userUrl = (url: string): string => withoutSesskey(url).toString();

/** A 5xx answer: Moodle's maintenance page (always 503) says so; anything else is just unreachable. */
export async function unavailable(res: Response): Promise<MoodleUnavailable> {
  if (res.status !== 503) {
    discard(res);
    return new MoodleUnavailable();
  }
  return maintenanceError(await res.text().catch(() => '')) ?? new MoodleUnavailable();
}
