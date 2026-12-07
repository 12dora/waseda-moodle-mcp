/**
 * The stable identity of a due item, shared by the manual marks (`key`) and the calendar feed (ICS UIDs): an
 * activity's cmid, or a hash of what identifies a text mention / an item without a cmid. The due date is part of the
 * hash, so same-named weekly events stay apart whatever the list order (changing the inputs changes every feed UID).
 */

import { hash53 } from '../hash';
import type { DueItem } from '../types';

type KeyFields = Pick<DueItem, 'cmid' | 'source' | 'courseId' | 'name' | 'dueAt' | 'sourceUrl'>;

/** Text mentions share their module's cmid, so only non-text items are identified by it. */
const byCmid = (i: KeyFields): i is KeyFields & { cmid: number } => i.cmid !== null && i.source !== 'text';

/** The cmid (as text) or the hash: the part after `cm:` / `tx:` in the key, and the ICS UID's id. */
export function dueIdentity(i: KeyFields): string {
  return byCmid(i) ? String(i.cmid) : hash53(`${i.courseId}|${i.name}|${i.dueAt}|${i.source}|${i.sourceUrl}`);
}

/** `cm:<cmid>` or `tx:<hash>`. */
function dueItemKey(i: KeyFields): string {
  return `${byCmid(i) ? 'cm' : 'tx'}:${dueIdentity(i)}`;
}

/** The one place a due item gets its key (built, or its identifying fields changed): any old key is replaced. */
export function withKey(item: Omit<DueItem, 'key'> & { key?: string }): DueItem {
  return { ...item, key: dueItemKey(item) };
}

/** What a key may look like (checked before a mark is stored). */
export const DUE_KEY_PATTERN = /^(?:cm:[1-9]\d{0,15}|tx:[0-9a-z]{1,12})$/;
