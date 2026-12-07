import type { DueItem } from '../api/types';
import { useI18n } from '../i18n';
import { formatDateTime } from '../lib/time';
import { DueMarkActions, type DueMarker } from './DueMarkActions';

/** Quiet footer line "N hidden" that opens the items marked "not for me", each with a way to clear the mark. */
export function HiddenDue({ items, onMark }: { items: DueItem[]; onMark: DueMarker }) {
  const { t, lang } = useI18n();
  if (items.length === 0) return null;
  return (
    <details className="due-hidden">
      <summary>{t('due.hidden', { count: items.length })}</summary>
      <ul className="due-list">
        {items.map((item) => (
          <li key={item.key} className="due-row">
            <div className="due-main">
              <a href={item.url} target="_blank" rel="noopener noreferrer" className="due-name">
                {item.name}
              </a>
              <div className="due-meta">
                <span className="due-course">{item.courseName}</span>
                {item.dueAt && (
                  <time dateTime={item.dueAt}>{formatDateTime(item.dueAt, lang, { deadline: true })}</time>
                )}
              </div>
            </div>
            <DueMarkActions item={item} onMark={onMark} />
          </li>
        ))}
      </ul>
    </details>
  );
}
