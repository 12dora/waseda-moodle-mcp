/** The requests of one tick's ajax calls (/lib/ajax/service.php batches) and how their answers are read. */

import { MoodleError } from '../../errors';
import { isObj } from '../wire';
import { READ_ONLY_IN_FLIGHT } from './request-line';

const MAX_BATCH = 25;

/**
 * Functions Waseda Moodle runs on a read-only session (no session lock), measured 2026-12-07 with 4 sequential
 * against 4 parallel calls of one session (speedup = sequential / parallel time, 1 = queued, 4 = fully parallel):
 * core_courseformat_get_state 3.4, core_message_get_conversations 4.0, core_user_get_user_preferences 3.4,
 * core_course_get_updates_since 2.2, message_popup_get_popup_notifications 2.2. Only these; every other function
 * (and every page) takes the lock. A POST holding any other function takes the lock for all of its calls.
 */
const READ_ONLY_AJAX: ReadonlySet<string> = new Set([
  'core_courseformat_get_state',
  'core_course_get_updates_since',
  'core_message_get_conversations',
  'core_user_get_user_preferences',
  'message_popup_get_popup_notifications',
]);

/**
 * Read-only calls per POST at most: service.php runs the calls of one POST one after another. With the lane's 3 POSTs
 * at once, 10 get_state calls go out in one wave of [4, 3, 3].
 */
const READ_ONLY_PER_POST = 4;

/**
 * Per-entry codes that concern the whole request (service.php checks login, sesskey and maintenance mode for each
 * call).
 */
const ENTRY_BATCH_CODES = new Set(['servicerequireslogin', 'invalidsesskey', 'sitemaintenance']);

export interface Pending {
  fn: string;
  args: Record<string, unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

/** A batch of read-only calls only (batches never mixes them with lock-taking ones): it goes on the read-only lane. */
export const readOnlyBatch = (batch: Pending[]): boolean =>
  batch.length > 0 && batch.every((p) => READ_ONLY_AJAX.has(p.fn));

/**
 * Splits one tick's calls into requests. Lock-taking calls: at most 25 per POST, every core_get_fragment alone.
 * Read-only calls: POSTs of their own, as few as hold them with at most READ_ONLY_PER_POST each but never fewer than
 * min(calls, READ_ONLY_IN_FLIGHT), sizes balanced (differing by at most one): 2 -> [1, 1], 5 -> [2, 2, 1],
 * 10 -> [4, 3, 3], 13 -> [4, 3, 3, 3]. Lock-taking batches come first, each part in call order.
 */
export function batches(pending: Pending[]): Pending[][] {
  const readOnly = pending.filter((p) => READ_ONLY_AJAX.has(p.fn));
  return [...lockedBatches(pending.filter((p) => !READ_ONLY_AJAX.has(p.fn))), ...readOnlyBatches(readOnly)];
}

function readOnlyBatches(calls: Pending[]): Pending[][] {
  if (calls.length === 0) return [];
  const n = calls.length;
  const posts = Math.max(Math.ceil(n / READ_ONLY_PER_POST), Math.min(n, READ_ONLY_IN_FLIGHT));
  const out: Pending[][] = [];
  let start = 0;
  for (let i = 0; i < posts; i++) {
    const size = Math.floor(n / posts) + (i < n % posts ? 1 : 0);
    out.push(calls.slice(start, start + size));
    start += size;
  }
  return out;
}

function lockedBatches(pending: Pending[]): Pending[][] {
  const out: Pending[][] = [];
  let current: Pending[] = [];
  for (const p of pending) {
    if (p.fn === 'core_get_fragment') {
      out.push([p]);
      continue;
    }
    if (current.length >= MAX_BATCH) current = [];
    if (current.length === 0) out.push(current);
    current.push(p);
  }
  return out;
}

function entryCode(entry: unknown): string {
  if (!isObj(entry) || entry.error !== true || !isObj(entry.exception)) return '';
  return typeof entry.exception.errorcode === 'string' ? entry.exception.errorcode : '';
}

/**
 * The code of a failure of the whole request: an error object, or an entry refused for login, sesskey or maintenance
 * (any entry: one that needs no login, such as core_get_string, answers even when the session is over).
 */
export function batchFailure(parsed: unknown): { code: string; message: string } | null {
  if (isObj(parsed)) {
    const code = typeof parsed.errorcode === 'string' ? parsed.errorcode : 'moodle_error';
    const message = typeof parsed.error === 'string' ? parsed.error : String(parsed.message ?? '');
    return { code, message };
  }
  if (!Array.isArray(parsed)) return { code: 'unavailable', message: '' };
  const code = parsed.map(entryCode).find((c) => ENTRY_BATCH_CODES.has(c));
  return code ? { code, message: '' } : null;
}

export function settle(p: Pending, entry: unknown): void {
  if (!isObj(entry)) {
    p.reject(new MoodleError('Moodle returned an incomplete answer.', 'moodle_error'));
    return;
  }
  if (entry.error !== true) {
    p.resolve(entry.data);
    return;
  }
  const ex = isObj(entry.exception) ? entry.exception : {};
  const message = typeof ex.message === 'string' && ex.message ? ex.message : 'Moodle returned an error.';
  p.reject(new MoodleError(message, entryCode(entry) || 'moodle_error'));
}
