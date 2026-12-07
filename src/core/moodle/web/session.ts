/**
 * The web session transport (WebSession): one user's MoodleSession cookie + sesskey against MOODLE_URL.
 * Lock-taking ajax calls of one tick share one /lib/ajax/service.php POST, read-only ones (ajax-batch.ts) go in small
 * POSTs of their own over a parallel lane; pages are fetched without automatic redirects (each hop is checked: the
 * cookie only ever goes to baseUrl) and memoised by path; every other request goes through the request line
 * (request-line.ts). Never logs cookies, sesskeys or bodies.
 */

import { InvalidInput, MoodleBusy, MoodleError, MoodleUnavailable, NeedsReconnect, WmmError } from '../../errors';
import { isWriteCall, trackWrite } from '../client';
import { MOODLE_URL } from '../launch';
import { sessionCookie } from '../wire';
import { batches, batchFailure, type Pending, readOnlyBatch, settle } from './ajax-batch';
import { pageConfig } from './html';
import { pageError, underMaintenance } from './page-errors';
import { arrived, best, discard, RequestLine, type Timing, tracePath, unavailable, userUrl } from './request-line';
import type { WebPage, WebRequest, WebSession } from './types';

export interface MoodleWebSessionOptions {
  /** 'MoodleSession=<value>' (see normalizeSessionCookie). */
  cookie: string;
  sesskey?: string | null;
  moodleUserId: number;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Runs as each request leaves the request line (the client's budget, busy check); a throw fails that one only. */
  charge: () => void;
  timeoutMs?: number; // default 25_000 per request (headers and body), from the head of the line (request-line.ts)
  maxInFlight?: number; // requests on the wire at once, default MAX_IN_FLIGHT
  /** Moodle rotated the cookie, or a (new) sesskey was read: store it. Best effort. */
  onUpdate?: (update: { cookie?: string; sesskey?: string }) => void | Promise<void>;
  /** Moodle sent the request to its login page: the session is over. Called once. */
  onEnded?: () => void | Promise<void>;
  /** A request ran out of time (Moodle may run on). Best effort; returning the busy mark (epoch ms) -> MoodleBusy. */
  onTimeout?: () => number | undefined;
  /** A request took `slowMs` or more, or ran out of time (diagnostics; path without query). Best effort. */
  onSlow?: (e: SlowRequest) => void;
  slowMs?: number; // default SLOW_MS; 0 = every request, with its query minus the sesskey (tracing)
}

export { MAX_IN_FLIGHT } from './request-line';

interface SlowRequest extends Timing {
  method: string;
  path: string;
  /** null: no answer (timeout or network failure). */
  status: number | null;
}

/** What became of a request that went out: how long it took, its HTTP status, the busy mark of a timeout. */
type Sent = { timing: Timing | null; status: number | null; mark?: number | undefined };

/** Requests at least this slow are reported to onSlow. */
const SLOW_MS = 10_000;

/** Calls whose point is the request itself (keepalive) or that consume what they read: never from the memo. */
const FRESH = new Set(['core_session_touch', 'core_session_time_remaining', 'core_fetch_notifications']);

const ENDED_MSG = 'The Moodle session has ended. Reconnect to continue.';
const MAX_HOPS = 3;
const LOGIN_PATHS = new Set(['/login/index.php', '/auth/saml2/login.php']);
const LOGIN_BODY = /<body\s+id="page-login-index"/;
/** Request-level codes that mean the session is over. */
const ENDED_CODES = new Set(['servicerequireslogin', 'requireloginerror']);

interface Answer {
  status: number;
  /** Absolute Location of a 3xx answer, null otherwise. */
  location: string | null;
  body: string;
  /** A rotated session cookie (Set-Cookie); stored only once the answer passed the checks. */
  cookie: string | null;
}

export class MoodleWebSession implements WebSession {
  readonly baseUrl: string;
  readonly moodleUserId: number;
  private cookie: string;
  private key: string | null;
  private keyRead: Promise<string> | null = null;
  private ended = false;
  private writes = 0;
  private readonly origin: string;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly opts: MoodleWebSessionOptions;
  private readonly pages = new Map<string, Promise<WebPage>>();
  /** Read-only ajax answers by (function, args), like the GET page memo; a write clears both. */
  private readonly reads = new Map<string, Promise<unknown>>();
  private queue: Pending[] = [];
  private readonly line: RequestLine;
  /** Read-only ajax POSTs: no session lock in Moodle, so they neither wait in nor occupy the line. */
  private readonly readLine = RequestLine.parallel();

  constructor(opts: MoodleWebSessionOptions) {
    this.opts = opts;
    this.cookie = opts.cookie;
    this.key = opts.sesskey || null;
    this.moodleUserId = opts.moodleUserId;
    this.baseUrl = (opts.baseUrl ?? MOODLE_URL).replace(/\/+$/, '');
    this.origin = new URL(this.baseUrl).origin;
    this.doFetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 25_000;
    this.line = new RequestLine(opts.maxInFlight);
  }

  /** Requests that may have changed Moodle (see MoodleApi.writesSent). */
  get writesSent(): number {
    return this.writes;
  }

  // ------------------------------------------------------------------ transport

  /**
   * One request with the cookie to a baseUrl URL through the request line (default: the session's lock-taking one;
   * charged as it leaves the line), never
   * following redirects, `read` under the deadline and in its place on the wire. Network failures, timeouts and 5xx
   * -> MoodleUnavailable (a timeout -> MoodleBusy when onTimeout returns the busy mark). A rotated cookie is not taken
   * from here: the caller stores it once the answer passed its checks (a dead session's answer carries a visitor one).
   */
  private async exchange<T>(
    url: string,
    init: RequestInit,
    read: (res: Response) => Promise<T>,
    { timeoutMs = this.timeoutMs, line = this.line }: { timeoutMs?: number | undefined; line?: RequestLine } = {},
  ): Promise<T> {
    if (this.ended) throw new NeedsReconnect(ENDED_MSG);
    if (new URL(url).origin !== this.origin) throw new InvalidInput('Only Waseda Moodle pages can be fetched.');
    const sent: Sent = { timing: null, status: null };
    try {
      return await line.run({
        timeoutMs,
        ready: () => {
          if (this.ended) throw new NeedsReconnect(ENDED_MSG);
          this.opts.charge();
        },
        send: async (signal) => {
          const headers = { ...(init.headers as Record<string, string> | undefined), Cookie: this.cookie };
          const res = arrived(await this.doFetch(url, { ...init, headers, redirect: 'manual', signal }), signal);
          sent.status = res.status;
          if (res.status >= 500) throw await unavailable(res);
          return read(res);
        },
        settled: (timing) => this.noteSent(sent, timing, url, init.method ?? 'GET'),
      });
    } catch (e) {
      if (!sent.timing) throw e; // refused before sending (charge, ended)
      if (typeof sent.mark === 'number') throw new MoodleBusy(sent.mark);
      throw e instanceof WmmError ? e : new MoodleUnavailable();
    }
  }

  /**
   * Records a request that went out, before the line lets the next one go: a timeout tells the owner at once (its busy
   * mark then stops the queued requests at their charge), slow requests go to onSlow.
   */
  private noteSent(sent: Sent, timing: Timing, url: string, method: string): void {
    sent.timing = timing;
    if (timing.timedOut) sent.mark = best(() => this.opts.onTimeout?.());
    const { slowMs = SLOW_MS } = this.opts;
    if (!this.opts.onSlow || (timing.ms < slowMs && !timing.timedOut)) return;
    const slow = {
      method,
      path: slowMs === 0 ? tracePath(url) : new URL(url).pathname,
      ...timing,
      status: sent.status,
    };
    best(() => this.opts.onSlow?.(slow));
  }

  /**
   * The raw answer (headers within the deadline, body streamed) of one request with the cookie: file downloads and
   * uploads. `url` must be on baseUrl. Redirects are not followed (check them with checkLocation). The deadline
   * (default: the session's) and the place in the line end with the headers (Moodle has released the session then).
   * Store a rotated cookie with acceptCookie once the answer is known to be good.
   */
  send(url: string, init: RequestInit & { duplex?: 'half' }, timeoutMs?: number): Promise<Response> {
    return this.exchange(url, init, async (res) => res, { timeoutMs });
  }

  private answer(url: string, init: RequestInit, line = this.line): Promise<Answer> {
    return this.exchange(url, init, (res) => this.read(res), { line });
  }

  private async read(res: Response): Promise<Answer> {
    const raw = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    const cookie = sessionCookie(res);
    if (raw === null) return { status: res.status, location: null, body: await res.text(), cookie };
    discard(res);
    return { status: res.status, location: this.absolute(raw), body: '', cookie };
  }

  private absolute(location: string): string {
    try {
      return new URL(location, `${this.baseUrl}/`).toString();
    } catch {
      throw new MoodleUnavailable('Moodle redirected the request unexpectedly.');
    }
  }

  private noteCookie(fresh: string | null): void {
    if (!fresh || fresh === this.cookie) return;
    this.cookie = fresh;
    best(() => this.opts.onUpdate?.({ cookie: fresh }));
  }

  /** Stores the cookie a good answer of `send` rotated (not for login redirects, error answers or 5xx). */
  acceptCookie(res: Response): void {
    this.noteCookie(sessionCookie(res));
  }

  /** Runs one request that may change Moodle, counted in writesSent unless Moodle refused the session. */
  sending<T>(run: () => Promise<T>): Promise<T> {
    return trackWrite(run, () => this.writes++);
  }

  private noteSesskey(key: string | null): void {
    if (!key || key === this.key) return;
    this.key = key;
    best(() => this.opts.onUpdate?.({ sesskey: key }));
  }

  /** The session is over: tells the owner once; every later request fails without network use. */
  private end(): NeedsReconnect {
    if (!this.ended) {
      this.ended = true;
      best(() => this.opts.onEnded?.());
    }
    return new NeedsReconnect(ENDED_MSG);
  }

  /** Throws NeedsReconnect when an answer says the session is over (an ended-session error code or the login page). */
  checkSignedIn(body: string, code = ''): void {
    if (ENDED_CODES.has(code) || LOGIN_BODY.test(body)) throw this.end();
  }

  /** Throws NeedsReconnect when a redirect target is Moodle's login page or the single sign-on. */
  checkLocation(location: string): void {
    const u = new URL(this.absolute(location));
    // a signed-out session is always sent to Moodle's own login page first (measured), never straight to the IdP
    const login = u.origin === this.origin && LOGIN_PATHS.has(u.pathname);
    if (login) throw this.end();
  }

  /**
   * Throws for the login page and Moodle error pages (carrying the page address, without a sesskey, for the user to
   * check); otherwise picks up the page's sesskey.
   */
  private checkBody(html: string, status: number, url: string): void {
    this.checkSignedIn(html);
    const where = { url: userUrl(url) };
    const error = pageError(html, where.url);
    if (error) throw error;
    if (status === 404) throw new MoodleError('Moodle could not find that page.', 'invalidrecord', '', where);
    if (status === 403) throw new MoodleError('Moodle refused access to that page.', 'nopermissions', '', where);
    if (status >= 400) throw new MoodleError('Moodle refused the request.', 'moodle_error', '', where);
    this.noteSesskey(pageConfig(html).sesskey);
  }

  // ------------------------------------------------------------------ pages

  /** A path relative to baseUrl ('/…'); absolute baseUrl URLs are reduced to theirs. */
  private relative(path: string): string {
    if (path.startsWith('/') && !path.startsWith('//')) return path;
    const u = URL.canParse(path) ? new URL(path) : null;
    if (!u || u.origin !== this.origin) throw new InvalidInput('Only Waseda Moodle pages can be fetched.');
    return `${u.pathname}${u.search}`;
  }

  async page(path: string, req: WebRequest = {}): Promise<WebPage> {
    const target = this.relative(path);
    if (req.method === 'POST') {
      // before and after: a read that overlapped the write must not survive it
      this.forgetPages();
      return this.post(target, req.form ?? new URLSearchParams()).finally(() => this.forgetPages());
    }
    if (req.follow === false) return this.get(target, false);
    const hit = this.pages.get(target);
    if (hit) return hit;
    const p = this.get(target, true);
    this.pages.set(target, p);
    p.catch(() => {
      if (this.pages.get(target) === p) this.pages.delete(target);
    });
    return p;
  }

  /** Drops the memoised pages and ajax reads (after a write). */
  forgetPages(): void {
    this.pages.clear();
    this.reads.clear();
  }

  /** The first page already fetched in this session (memo) whose HTML matches `pattern`; null = none. */
  async seenPage(pattern: RegExp): Promise<WebPage | null> {
    for (const p of [...this.pages.values()]) {
      const page = await p.catch(() => null);
      if (page && pattern.test(page.html)) return page;
    }
    return null;
  }

  private async get(path: string, follow: boolean): Promise<WebPage> {
    let url = `${this.baseUrl}${path}`;
    for (let hop = 0; ; hop++) {
      const a = await this.answer(url, { method: 'GET' });
      if (a.location === null) {
        this.checkBody(a.body, a.status, url);
        this.noteCookie(a.cookie);
        return { url, status: a.status, html: a.body, location: null };
      }
      this.checkLocation(a.location);
      this.noteCookie(a.cookie);
      const local = new URL(a.location).origin === this.origin;
      if (!follow || !local) return { url, status: a.status, html: '', location: a.location };
      if (hop >= MAX_HOPS) throw new MoodleUnavailable('Moodle redirected the request too many times.');
      url = a.location;
    }
  }

  /** A form POST may write: counted in writesSent (unless the login check refused it). */
  private post(path: string, form: URLSearchParams): Promise<WebPage> {
    const url = `${this.baseUrl}${path}`;
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    };
    return this.sending(async () => {
      const a = await this.answer(url, init);
      if (a.location !== null) this.checkLocation(a.location);
      else this.checkBody(a.body, a.status, url);
      this.noteCookie(a.cookie);
      return { url, status: a.status, html: a.body, location: a.location };
    });
  }

  // ------------------------------------------------------------------ sesskey

  sesskey(): Promise<string> {
    if (this.key) return Promise.resolve(this.key);
    this.keyRead ??= this.readSesskey().finally(() => {
      this.keyRead = null;
    });
    return this.keyRead;
  }

  /** Moodle refused `rejected` (the request's sesskey): reads the current one (shared), unless already renewed. */
  async renewSesskey(rejected?: string): Promise<string> {
    if (rejected && this.key && this.key !== rejected) return this.key;
    if (!this.keyRead) this.key = null;
    return this.sesskey();
  }

  /** Any light page carries M.cfg.sesskey (checkBody records it). */
  private async readSesskey(): Promise<string> {
    const path = '/user/preferences.php';
    this.pages.delete(path);
    await this.page(path);
    if (!this.key) throw new MoodleUnavailable('Moodle did not provide a session key.');
    return this.key;
  }

  // ------------------------------------------------------------------ ajax

  ajax<T = unknown>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    if (isWriteCall(fn, args)) {
      this.forgetPages();
      return this.enqueue<T>(fn, args).finally(() => this.forgetPages());
    }
    if (FRESH.has(fn)) return this.enqueue<T>(fn, args);
    const key = `${fn}:${JSON.stringify(args)}`;
    const hit = this.reads.get(key);
    if (hit) return hit as Promise<T>;
    const p = this.enqueue<T>(fn, args);
    this.reads.set(key, p);
    p.catch(() => {
      if (this.reads.get(key) === p) this.reads.delete(key);
    });
    return p;
  }

  private enqueue<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    return new Promise<unknown>((resolve, reject) => {
      if (this.queue.length === 0) queueMicrotask(() => this.flush());
      this.queue.push({ fn, args, resolve, reject });
    }) as Promise<T>;
  }

  private flush(): void {
    const pending = this.queue;
    this.queue = [];
    for (const batch of batches(pending)) void this.sendBatch(batch);
  }

  private async sendBatch(batch: Pending[]): Promise<void> {
    const run = () => this.postBatch(batch, true);
    try {
      const answers = await (batch.some((p) => isWriteCall(p.fn, p.args)) ? this.sending(run) : run());
      for (const [i, p] of batch.entries()) settle(p, answers[i]);
    } catch (e) {
      for (const p of batch) p.reject(e);
    }
  }

  private async postBatch(batch: Pending[], retry: boolean): Promise<unknown[]> {
    const key = await this.sesskey();
    const info = batch.length === 1 ? (batch[0]?.fn ?? '') : `${batch.length}_calls`;
    const url = `${this.baseUrl}/lib/ajax/service.php?${new URLSearchParams({ sesskey: key, info })}`;
    const body = JSON.stringify(batch.map((p, index) => ({ index, methodname: p.fn, args: p.args })));
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body };
    const a = await this.answer(url, init, readOnlyBatch(batch) ? this.readLine : this.line);
    if (a.location !== null) {
      this.checkLocation(a.location);
      throw new MoodleUnavailable();
    }
    const parsed = this.parseAjax(a.body);
    const failure = batchFailure(parsed);
    if (!failure) {
      this.noteCookie(a.cookie);
      return parsed as unknown[];
    }
    if (failure.code === 'invalidsesskey' && retry) {
      await this.renewSesskey(key);
      return this.postBatch(batch, false);
    }
    this.checkSignedIn('', failure.code);
    if (failure.code === 'unavailable') throw new MoodleUnavailable();
    if (failure.code === 'sitemaintenance') throw underMaintenance();
    throw new MoodleError(failure.message || 'Moodle returned an error.', failure.code);
  }

  private parseAjax(body: string): unknown {
    try {
      return JSON.parse(body);
    } catch {
      this.checkSignedIn(body);
      throw new MoodleUnavailable();
    }
  }
}
