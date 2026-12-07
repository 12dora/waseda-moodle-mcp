/**
 * Waiting out a busy web session (MoodleBusy; migrations 0017, 0018). Moodle serialises the requests of one session
 * and keeps running a request we gave up on, but it usually finishes it within seconds, while the stored mark lasts
 * minutes. A request that may wait reads the mark again every BUSY_POLL_MS; one waiter at a time sends a single cheap
 * request that queues behind the abandoned one (the check): its answer means the session is free, so the mark is
 * cleared for everyone; running out of time as well extends the mark.
 */

import type { CredentialRow, Store } from '../core/context';
import { MoodleBusy, NeedsReconnect } from '../core/errors';

/**
 * How often a waiter reads the credential row again. Workers Free allows 50 D1 queries per invocation: a 20 s wait
 * costs at most 9 here (8 reads, one claim).
 */
const BUSY_POLL_MS = 2_500;
/**
 * A check is given at most this long to answer: the longest wait of any caller (MCP tools, file routes: 20 s), so
 * a check never outlives its claim (PROBE_GAP_MS).
 */
const PROBE_MAX_MS = 20_000;
/**
 * One check per session in this time, longer than any check can run (PROBE_MAX_MS plus a margin): a second waiter
 * never stacks another request behind a check still on its way, and a 20 s wait claims at most once.
 */
export const PROBE_GAP_MS = PROBE_MAX_MS + 2_000;
/** A check is only sent with this much of the wait left: Moodle could hardly answer one in less. */
const PROBE_MIN_MS = 3_000;

/** 'answered': Moodle answered the check (the session is free); 'timeout': it ran out of time too. */
export type ProbeResult = 'answered' | 'timeout';

export interface BusyWaitDeps {
  store: Pick<Store, 'getCredential' | 'updateCredentialIf'>;
  userId: number;
  /** The mark as it applies to this credential at `now` (context busyUntilOf); null = not busy. */
  busyUntil: (cred: CredentialRow, now: number) => number | null;
  /**
   * Sends the check through the stored session of `cred` with `timeoutMs` to answer. Throws what is not an answer or
   * a timeout (the session ended: NeedsReconnect; Moodle unreachable: MoodleUnavailable).
   */
  probe: (cred: CredentialRow, timeoutMs: number) => Promise<ProbeResult>;
  /** How long the session counts as busy after the check ran out of time as well. */
  busyMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** No check was claimed since the mark was cleared, or the last one is PROBE_GAP_MS old. */
const probeDue = (cred: CredentialRow, now: number): boolean =>
  cred.busyProbeAt == null || now - cred.busyProbeAt >= PROBE_GAP_MS;

/**
 * Waits at most `waitMs` for the busy session of `cred` to come free. Resolves with the current credential row once
 * it is not busy (cleared, ran out, or the check was answered); throws MoodleBusy with the current mark when the wait
 * is over or the check ran out of time.
 */
export async function waitOutBusy(deps: BusyWaitDeps, cred: CredentialRow, waitMs: number): Promise<CredentialRow> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const deadline = now() + waitMs;
  let row = cred;
  for (;;) {
    const at = now();
    const mark = deps.busyUntil(row, at);
    if (mark === null) return row;
    const left = deadline - at;
    if (left <= 0) throw new MoodleBusy(mark, at);
    if (left >= PROBE_MIN_MS && probeDue(row, at) && (await claim(deps, row, mark, at))) {
      await check(deps, row, { mark, claimedAt: at, timeoutMs: Math.min(left, PROBE_MAX_MS) });
    } else {
      await sleep(Math.min(BUSY_POLL_MS, left));
    }
    const next = await deps.store.getCredential(deps.userId);
    if (!next) throw new NeedsReconnect();
    row = next;
  }
}

/**
 * One conditional write: the check is this waiter's only while the mark is still the one it saw and no other waiter
 * claimed one since the row was read (the stored claim time is compared as read).
 */
function claim(deps: BusyWaitDeps, row: CredentialRow, mark: number, at: number): Promise<boolean> {
  const expect = { busyUntil: mark, busyProbeAt: row.busyProbeAt ?? null };
  return deps.store.updateCredentialIf(deps.userId, expect, { busyProbeAt: at });
}

interface Claimed {
  /** The mark the check was claimed for. */
  mark: number;
  /** The claim time stored in busy_probe_at. */
  claimedAt: number;
  timeoutMs: number;
}

/**
 * Sends the claimed check. An answer clears the mark it was sent for (a newer one stays). A timeout extends the mark
 * and fails the wait; only while the claim is still this waiter's, so a check another waiter's newer claim replaced
 * never overwrites what that one finds.
 */
async function check(deps: BusyWaitDeps, row: CredentialRow, c: Claimed) {
  const now = deps.now ?? Date.now;
  const result = await deps.probe(row, c.timeoutMs);
  if (result === 'answered') {
    await deps.store.updateCredentialIf(deps.userId, { busyUntil: c.mark }, { busyUntil: null, busyProbeAt: null });
    return;
  }
  const at = now();
  const until = at + deps.busyMs;
  const expect = { busyUntil: c.mark, busyProbeAt: c.claimedAt };
  await deps.store.updateCredentialIf(deps.userId, expect, { busyUntil: until });
  throw new MoodleBusy(until, at);
}
