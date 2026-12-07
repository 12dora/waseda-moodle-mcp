import type { DueItem, DueMarkState } from '../api/types';
import { type MessageKey, useI18n } from '../i18n';
import { actionState, type MarkAction, markActions } from '../lib/dueMarks';
import { Button } from './Button';

/**
 * Sets or clears a due item's mark (the caller updates the shown data and reports a refusal); `busy` holds the keys
 * with a write in flight, so a row that moved to another group (and remounted) stays disabled.
 */
export interface DueMarker {
  mark: (item: DueItem, state: DueMarkState) => Promise<void>;
  busy: ReadonlySet<string>;
}

const ACTION_LABEL: Record<MarkAction, MessageKey> = {
  done: 'due.mark.done',
  not_mine: 'due.mark.notMine',
  clear: 'due.mark.clear',
};

/** Small text buttons under a due row: mark as done / not for me, or clear the mark. */
export function DueMarkActions({ item, onMark }: { item: DueItem; onMark: DueMarker }) {
  const { t } = useI18n();
  const busy = onMark.busy.has(item.key);
  const run = (action: MarkAction) => onMark.mark(item, actionState(action));
  return (
    <div className="due-actions">
      {markActions(item).map((action) => (
        <Button
          key={action}
          variant="ghost"
          size="sm"
          disabled={busy}
          aria-label={`${t(ACTION_LABEL[action])}: ${item.name}`}
          onClick={() => run(action)}
        >
          {t(ACTION_LABEL[action])}
        </Button>
      ))}
    </div>
  );
}
