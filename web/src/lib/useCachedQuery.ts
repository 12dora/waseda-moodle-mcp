import { useEffect, useRef, useState } from 'react';
import { firstLoad, SKIPPED } from './firstLoad';
import { revalidateInTurn } from './revalidate';
import { type AsyncState, useAsync } from './useAsync';

export interface CachedState<T> extends AsyncState<T> {
  /** A stale (stored) answer is shown while the current one is fetched in the background. */
  refreshing: boolean;
  /** Moodle was busy for the first load; it is asked again automatically (the card shows a hint, not an error). */
  busyRetrying: boolean;
}

/** A load whose card went away or whose key changed never settles: nothing is left to show or to report. */
const abandoned = <T>(): Promise<T> => new Promise<T>(() => undefined);

/**
 * A console read the server answers from its stored copy first (`Cached` endpoints): `fetch(false, key)` shows at
 * once; a stale answer is fetched again with `fetch(true, key)` in the background, one page refresh after another
 * (revalidateInTurn), and replaces the shown one on arrival. No spinner; a failed refresh keeps the copy. A `null`
 * answer (nothing to load for this key) is never refreshed. Loads again when `key` changes, like useAsync.
 *
 * The first loads of a page run one after another (firstLoad): without a stored copy each is a compute at Moodle, and
 * one session only queues them. A `moodle_busy` answer is retried by itself (`busyRetrying` meanwhile). Leaving the
 * page, a key change or `reload()` drops the superseded load, including its pending retry.
 */
export function useCachedQuery<T extends { stale: boolean } | null, K = undefined>(
  fetch: (refresh: boolean, key: K) => Promise<T>,
  key?: K,
): CachedState<T> {
  const fetchRef = useRef(fetch);
  fetchRef.current = fetch;
  // keyed like useAsync's state: a key change never shows the previous key's hint
  const [busyFor, setBusyFor] = useState<{ key: K | undefined } | null>(null);
  const loadRef = useRef<AbortController | null>(null);
  const state = useAsync((k: K) => {
    loadRef.current?.abort();
    const load = new AbortController();
    loadRef.current = load;
    setBusyFor(null);
    const onWaiting = (waiting: boolean) => setBusyFor(waiting ? { key: k } : null);
    return firstLoad(() => fetchRef.current(false, k), load.signal, onWaiting).then((result) =>
      result === SKIPPED ? abandoned<T>() : result,
    );
  }, key);
  const { data, setData } = state;
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => () => loadRef.current?.abort(), []);

  useEffect(() => {
    if (!data?.stale) return;
    const shown = data;
    let current = true;
    setRefreshing(true);
    const refresh = () => fetchRef.current(true, key as K).then((next) => next ?? shown);
    revalidateInTurn(shown, refresh, () => current).then((next) => {
      if (!current) return;
      setRefreshing(false);
      if (next !== shown) setData(() => next);
    });
    return () => {
      current = false;
      setRefreshing(false);
    };
  }, [data, key, setData]);

  const busyRetrying = busyFor !== null && Object.is(busyFor.key, key);
  return { ...state, refreshing, busyRetrying };
}
