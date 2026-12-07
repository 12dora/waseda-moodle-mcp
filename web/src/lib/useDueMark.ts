import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { putDueMark } from '../api/endpoints';
import type { DueItem, DueMarkState } from '../api/types';
import type { DueMarker } from '../components/DueMarkActions';
import { useToast } from '../components/Toast';
import { useT } from '../i18n';
import { applyMarks, type Flight, type ItemPatch, settled, settleWrite, withMark } from './dueMarks';
import { errorText } from './errors';

/** The loaded answer's handles (a `useCachedQuery` result fits). */
interface MarkTarget<T> {
  data: T | undefined;
  setData: (fn: (prev: T | undefined) => T | undefined) => void;
  reload: () => void;
}

/**
 * Marks a due item. The shown answer changes at once (and is no longer `stale`, so no extra background refresh). A
 * refused write puts the item back as it was and shows a toast, without loading anything. Once every write in flight
 * has settled, one reload follows if any of them stored a mark, so quick consecutive marks cost one load. While writes
 * are in flight, an older load that lands cannot undo a mark: the pending marks are put on it again. One write per
 * item at a time (`busy` lists the keys). After the page is gone nothing is loaded or set; a refusal still shows its
 * toast.
 */
export function useDueMark<T extends { stale: boolean }>(
  { data, setData, reload }: MarkTarget<T>,
  patch: ItemPatch<T>,
): DueMarker {
  const t = useT();
  const toast = useToast();
  const mounted = useRef(true);
  const pending = useRef(new Map<string, DueMarkState>());
  const flight = useRef<Flight>({ writes: 0, stored: false });
  const writing = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const change = useCallback(
    (key: string, fn: (it: DueItem) => DueItem) => {
      if (!mounted.current) return;
      setData((prev) => (prev === undefined ? prev : settled(patch(prev, key, fn))));
    },
    [setData, patch],
  );

  const settle = useCallback(
    (key: string, stored: boolean) => {
      writing.current.delete(key);
      if (mounted.current) setBusy(new Set(writing.current));
      const step = settleWrite(flight.current, stored, mounted.current);
      flight.current = step.flight;
      if (step.flight.writes > 0) return;
      pending.current.clear();
      if (step.reload) reload();
    },
    [reload],
  );

  useEffect(() => {
    if (data === undefined || pending.current.size === 0) return;
    const next = applyMarks(data, patch, pending.current, Date.now());
    if (next !== data) setData(() => settled(next));
  }, [data, patch, setData]);

  const mark = useCallback(
    async (item: DueItem, state: DueMarkState) => {
      if (writing.current.has(item.key)) return;
      writing.current.add(item.key);
      setBusy(new Set(writing.current));
      flight.current = { ...flight.current, writes: flight.current.writes + 1 };
      pending.current.set(item.key, state);
      const now = Date.now();
      change(item.key, (it) => withMark(it, state, now));
      let stored = true;
      try {
        await putDueMark(item.key, state);
      } catch (e) {
        stored = false;
        pending.current.delete(item.key);
        toast.show(errorText(e, t), 'error');
        change(item.key, () => item);
      }
      settle(item.key, stored);
    },
    [change, settle, toast, t],
  );

  return useMemo(() => ({ mark, busy }), [mark, busy]);
}
