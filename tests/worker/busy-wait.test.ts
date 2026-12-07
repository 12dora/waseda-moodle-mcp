/**
 * Waiting out a busy web session (busy-wait.ts, migration 0018): polling, the one check per session, and the D1 work
 * of a full wait. Fake clock and sleep; the D1 store runs on SQLite with every query counted.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CredentialRow } from '../../src/core/context';
import { MoodleBusy } from '../../src/core/errors';
import { type BusyWaitDeps, PROBE_GAP_MS, type ProbeResult, waitOutBusy } from '../../src/worker/busy-wait';
import { createD1Store, type D1Store } from '../../src/worker/store-d1';
import { createTestD1 } from '../helpers/d1-sqlite';

const START = 1_800_000_000_000;
const WAIT = 20_000;
const BUSY_MS = 120_000;

let t: number;
let queries: number;
let store: D1Store;
let userId: number;
/** Runs before each fake sleep ends (another request changing the row meanwhile). */
let duringSleep: (() => Promise<void>) | null;

beforeEach(async () => {
  t = START;
  queries = 0;
  duringSleep = null;
  const { db } = createTestD1();
  const counted = {
    ...db,
    prepare: (sql: string) => {
      queries++;
      return db.prepare(sql);
    },
  } as unknown as D1Database;
  store = createD1Store(counted);
  userId = (await store.upsertUser({ moodleUserId: 1001, fullname: 'Taro Yamada', lang: 'ja' })).id;
  await store.putCredential({
    userId,
    tokenEnc: null,
    privateTokenEnc: null,
    tokenHash: null,
    tokenHint: null,
    status: 'active',
    connectedVia: 'extension',
    connectedAt: 1,
    lastOkAt: 1,
    lastError: null,
  });
  await store.updateCredentialStatus(userId, { sessionEnc: 'enc-cookie' });
});

const row = async (): Promise<CredentialRow> => {
  const cred = await store.getCredential(userId);
  if (!cred) throw new Error('no credential');
  return cred;
};

/** The mark at `t + inMs`, and optionally a check claimed `probedAgo` ms before now; returns the row as read. */
async function markBusy(inMs: number, probedAgo?: number): Promise<CredentialRow> {
  const busyProbeAt = probedAgo === undefined ? null : t - probedAgo;
  await store.updateCredentialStatus(userId, { busyUntil: t + inMs, busyProbeAt });
  return row();
}

function deps(probe: BusyWaitDeps['probe']): BusyWaitDeps {
  return {
    store,
    userId,
    busyUntil: (cred, now) => ((cred.busyUntil ?? 0) > now ? (cred.busyUntil ?? null) : null),
    probe,
    busyMs: BUSY_MS,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      await duringSleep?.();
    },
  };
}

/** A check that takes `ms` (fake time) and ends with `result`. */
const probeTaking = (ms: number | ((timeoutMs: number) => number), result: ProbeResult) =>
  vi.fn(async (_cred: CredentialRow, timeoutMs: number) => {
    t += typeof ms === 'number' ? ms : ms(timeoutMs);
    return result;
  });

describe('waitOutBusy', () => {
  it('proceeds once another request cleared the mark, without a check while one was claimed recently', async () => {
    const cred = await markBusy(90_000, 1_000);
    let sleeps = 0;
    duringSleep = async () => {
      if (++sleeps === 2) await store.updateCredentialStatus(userId, { busyUntil: null });
    };
    const probe = probeTaking(0, 'answered');
    const out = await waitOutBusy(deps(probe), cred, WAIT);
    expect(out.busyUntil).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(t - START).toBe(5_000);
  });

  it('a check this waiter claimed and Moodle answered clears the mark (and the claim) at once', async () => {
    const cred = await markBusy(110_000);
    const probe = probeTaking(1_200, 'answered');
    const out = await waitOutBusy(deps(probe), cred, WAIT);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0]?.[1]).toBe(WAIT); // the whole wait is the check's time to answer
    expect(out).toMatchObject({ busyUntil: null, busyProbeAt: null });
    expect(t - START).toBe(1_200);
  });

  it('a check that runs out of time as well extends the mark and fails the wait', async () => {
    const cred = await markBusy(110_000);
    const probe = probeTaking((timeoutMs) => timeoutMs, 'timeout');
    const e = await waitOutBusy(deps(probe), cred, WAIT).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MoodleBusy);
    expect((e as MoodleBusy).retryAfterSec).toBe(120);
    expect((await row()).busyUntil).toBe(START + WAIT + BUSY_MS);
    expect((await row()).busyProbeAt).toBe(START);
  });

  it('two 20 s waiters: the second never sends a check while the first one is out', async () => {
    const cred = await markBusy(110_000);
    let answer: (r: ProbeResult) => void = () => undefined;
    const first = vi.fn(() => new Promise<ProbeResult>((resolve) => (answer = resolve)));
    const second = probeTaking(0, 'answered');
    const a = waitOutBusy({ ...deps(first), sleep: async () => undefined }, cred, WAIT);
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    // B read the row before A's claim: its own claim loses, and its whole wait stays within PROBE_GAP_MS
    const b = await waitOutBusy(deps(second), cred, WAIT).catch((x: unknown) => x);
    expect(b).toBeInstanceOf(MoodleBusy);
    expect(second).not.toHaveBeenCalled();
    answer('answered');
    expect((await a).busyUntil).toBeNull();
  });

  it('a check whose claim another waiter replaced does not extend the mark when it runs out of time', async () => {
    const cred = await markBusy(110_000);
    const mark = cred.busyUntil;
    let answer: (r: ProbeResult) => void = () => undefined;
    const first = vi.fn(() => new Promise<ProbeResult>((resolve) => (answer = resolve)));
    const a = waitOutBusy(deps(first), cred, WAIT).catch((x: unknown) => x);
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    await store.updateCredentialStatus(userId, { busyProbeAt: START + PROBE_GAP_MS }); // a newer claim
    t += WAIT;
    answer('timeout');
    expect(await a).toBeInstanceOf(MoodleBusy);
    expect((await row()).busyUntil).toBe(mark);
  });

  it('an answer does not clear a newer mark, and the waiter does not proceed while that one holds', async () => {
    const cred = await markBusy(110_000);
    const newer = START + 200_000;
    const probe = vi.fn(async () => {
      t += 1_000;
      await store.updateCredentialStatus(userId, { busyUntil: newer }); // another request ran out of time meanwhile
      return 'answered' as const;
    });
    await expect(waitOutBusy(deps(probe), cred, WAIT)).rejects.toBeInstanceOf(MoodleBusy);
    expect(probe).toHaveBeenCalledTimes(1);
    expect((await row()).busyUntil).toBe(newer);
    expect(t - START).toBe(WAIT);
  });

  it('a check gets at most 20 s, however long the caller may wait', async () => {
    const cred = await markBusy(110_000);
    const probe = probeTaking(0, 'answered');
    await waitOutBusy(deps(probe), cred, 60_000);
    expect(probe.mock.calls[0]?.[1]).toBe(20_000);
  });

  it('a claim older than PROBE_GAP_MS no longer holds the next waiter back', async () => {
    const recent = await markBusy(110_000, PROBE_GAP_MS - 1);
    const probe = probeTaking(0, 'answered');
    await expect(waitOutBusy(deps(probe), recent, 3_000)).rejects.toBeInstanceOf(MoodleBusy);
    expect(probe).not.toHaveBeenCalled();
    const old = await markBusy(110_000, PROBE_GAP_MS);
    await waitOutBusy(deps(probe), old, WAIT);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('sends no check with less than 3 s of the wait left', async () => {
    const cred = await markBusy(110_000);
    const probe = probeTaking(0, 'answered');
    await expect(waitOutBusy(deps(probe), cred, 2_999)).rejects.toBeInstanceOf(MoodleBusy);
    expect(probe).not.toHaveBeenCalled();
  });

  it('a mark that runs out during the wait ends it; a wait of 0 fails at once', async () => {
    const cred = await markBusy(4_000, 0);
    const out = await waitOutBusy(deps(probeTaking(0, 'answered')), cred, WAIT);
    expect(out.busyUntil).toBe(START + 4_000); // ran out: the client's first success clears it
    expect(t - START).toBe(5_000);

    const busy = await markBusy(60_000, 0);
    const before = queries;
    await expect(waitOutBusy(deps(probeTaking(0, 'answered')), busy, 0)).rejects.toBeInstanceOf(MoodleBusy);
    expect(queries).toBe(before);
  });

  it('a full 20 s wait costs at most 9 D1 queries (createMoodleClient adds 2: credential, site flag)', async () => {
    // worst case: the claim at the start loses to another waiter (1), then one read per 2.5 s (8); no second claim
    // fits in 20 s (PROBE_GAP_MS)
    const cred = await markBusy(110_000);
    await store.updateCredentialStatus(userId, { busyProbeAt: t }); // claimed by another after this row was read
    const probe = probeTaking((timeoutMs) => timeoutMs, 'timeout');
    queries = 0;
    await expect(waitOutBusy(deps(probe), cred, WAIT)).rejects.toBeInstanceOf(MoodleBusy);
    expect(probe).not.toHaveBeenCalled();
    expect(t - START).toBe(WAIT);
    expect(queries).toBeLessThanOrEqual(9);

    // the claim won: claim, extend; no reads (the check took the whole wait)
    const won = await markBusy(110_000);
    queries = 0;
    await expect(waitOutBusy(deps(probe), won, WAIT)).rejects.toBeInstanceOf(MoodleBusy);
    expect(queries).toBe(2);
  });
});
