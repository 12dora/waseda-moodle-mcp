import { describe, expect, it, vi } from 'vitest';
import { tracePath } from '../../../src/core/moodle/web/request-line';
import { MoodleWebSession } from '../../../src/core/moodle/web/session';

const BASE = 'https://moodle.example.com';

describe('request tracing', () => {
  it('tracePath keeps the query but drops the sesskey', () => {
    expect(tracePath(`${BASE}/lib/ajax/service.php?sesskey=Secret123&info=core_courseformat_get_state`)).toBe(
      '/lib/ajax/service.php?info=core_courseformat_get_state',
    );
    expect(tracePath(`${BASE}/course/overview.php?id=99&expand[]=assign`)).toBe(
      '/course/overview.php?id=99&expand%5B%5D=assign',
    );
  });

  it('slowMs 0 reports every request with its traced path; the default reports only slow ones', async () => {
    const fetch = vi.fn(
      async () => new Response('<p>ok</p>', { status: 200, headers: { 'content-type': 'text/html' } }),
    );
    const traced = vi.fn();
    const quiet = vi.fn();
    const make = (onSlow: typeof traced, slowMs?: number) =>
      new MoodleWebSession({
        cookie: 'MoodleSession=abc',
        sesskey: 'Secret123',
        moodleUserId: 1001,
        baseUrl: BASE,
        fetch,
        charge: () => undefined,
        onSlow,
        slowMs,
      });
    await make(traced, 0).page('/course/view.php?id=99');
    await make(quiet).page('/course/view.php?id=99');
    expect(traced).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/course/view.php?id=99', method: 'GET', status: 200, timedOut: false }),
    );
    expect(quiet).not.toHaveBeenCalled();
  });
});
