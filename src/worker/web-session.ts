/**
 * The stored Moodle web session as a MoodleWebSession sees it (the web channel of worker/context), and the one check
 * a request waiting out a busy session sends through it (busy-wait).
 */

import type { InvocationBudget } from '../core/budget';
import type { CredentialRow, UserRow } from '../core/context';
import type { MasterKey } from '../core/crypto';
import { MoodleError, NeedsReconnect } from '../core/errors';
import { MoodleWebSession, type MoodleWebSessionOptions } from '../core/moodle/web/session';
import { type RenewalOutcome, StoredSession } from '../core/services/credential-renewal';
import { renewalCounts } from '../core/usage';
import type { ProbeResult } from './busy-wait';
import type { D1Store } from './store-d1';

/** Whose session it is, and how its writes run past the response. */
interface SessionOwner {
  rt: { store: D1Store; key: MasterKey; traceUsers?: ReadonlySet<number> };
  user: UserRow;
  defer: (p: Promise<unknown>) => void;
  /** The invocation's shared budget: the check is charged to it. */
  budget?: InvocationBudget;
}

type SessionPlumbing = Pick<
  MoodleWebSessionOptions,
  'cookie' | 'sesskey' | 'onUpdate' | 'onEnded' | 'onSlow' | 'slowMs'
>;

/** Credential-health counters of one refresh or ended session (operator statistics; never activity). Never throws. */
export async function countRenewal(store: D1Store, outcome: Pick<RenewalOutcome, 'status' | 'reason'>): Promise<void> {
  const counts = renewalCounts(outcome);
  if (counts.length > 0) await store.recordCounts(Date.now(), counts).catch(() => undefined);
}

/**
 * The stored web session as a MoodleWebSession sees it: a rotated cookie or new sesskey is stored, an ended session
 * forgotten (the credential then turns invalid unless a usable token remains). `written` settles once the writes so
 * far are done (they also run past the response).
 */
export async function storedSession(
  o: SessionOwner,
  cred: CredentialRow,
  sessionEnc: string,
  mobileService: () => boolean,
): Promise<{ stored: StoredSession; plumbing: SessionPlumbing; written: () => Promise<void> }> {
  const { rt, user, defer } = o;
  const traced = rt.traceUsers?.has(user.moodleUserId) ?? false;
  const stored = new StoredSession({ store: rt.store, key: rt.key }, user.id, sessionEnc);
  const writes: Promise<void>[] = [];
  const later = (write: Promise<unknown>): Promise<void> => {
    defer(write);
    const done = write.then(
      () => undefined,
      () => undefined,
    );
    writes.push(done);
    return done;
  };
  const ended = async () => {
    if (await stored.end(mobileService())) await countRenewal(rt.store, { status: 'ended' });
  };
  const plumbing: SessionPlumbing = {
    cookie: await rt.key.decrypt(sessionEnc),
    sesskey: cred.sesskeyEnc ? await rt.key.decrypt(cred.sesskeyEnc) : null,
    onUpdate: (change) => later(stored.update(change)),
    onEnded: () => later(ended()),
    onSlow: (e) => console.warn({ kind: traced ? 'moodle_req' : 'moodle_slow', user: user.id, ...e }),
    slowMs: traced ? 0 : undefined,
  };
  return { stored, plumbing, written: () => Promise.all(writes).then(() => undefined) };
}

/**
 * One deadline over every request of a check (the per-request timeout of MoodleWebSession would start again for a
 * sesskey read or an `invalidsesskey` retry): its fetch is aborted once `timeoutMs` has passed since the start.
 */
function checkDeadline(timeoutMs: number) {
  const ac = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    ac.abort();
  }, timeoutMs);
  const doFetch: typeof fetch = (input, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, ac.signal]) : ac.signal;
    return globalThis.fetch(input, { ...init, signal });
  };
  return { fetch: doFetch, expired: () => expired, clear: () => clearTimeout(timer) };
}

/**
 * The busy session's check (busy-wait): ONE request that takes the session, so Moodle queues it behind the request
 * we gave up on and its answer means that one is done. `core_session_touch` as the keepalive sends it; without a
 * stored sesskey the page read that fetches one instead (it also stores the sesskey). An error answer from Moodle
 * counts as an answer too; the session's end (NeedsReconnect) and an unreachable Moodle are thrown. All of it within
 * `timeoutMs` (checkDeadline), charged to the invocation's budget; the stored-session writes are done when it resolves.
 */
export async function probeSession(
  o: SessionOwner,
  cred: CredentialRow,
  mobileService: () => boolean,
  timeoutMs: number,
): Promise<ProbeResult> {
  if (!cred.sessionEnc) throw new NeedsReconnect();
  const { plumbing, written } = await storedSession(o, cred, cred.sessionEnc, mobileService);
  const deadline = checkDeadline(timeoutMs);
  let timedOut = false;
  const web = new MoodleWebSession({
    ...plumbing,
    moodleUserId: o.user.moodleUserId,
    fetch: deadline.fetch,
    timeoutMs,
    charge: () => o.budget?.spendMoodle(),
    onTimeout: () => {
      timedOut = true;
      return undefined;
    },
  });
  try {
    if (plumbing.sesskey) await web.ajax('core_session_touch');
    else await web.sesskey();
    return 'answered';
  } catch (e) {
    if (timedOut || deadline.expired()) return 'timeout';
    if (e instanceof MoodleError) return 'answered';
    throw e;
  } finally {
    deadline.clear();
    await written();
  }
}
