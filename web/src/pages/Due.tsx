import { useEffect, useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { getDue } from '../api/endpoints';
import type { DueItem, DueList } from '../api/types';
import { Card } from '../components/Card';
import type { DueMarker } from '../components/DueMarkActions';
import { DueRow } from '../components/DueRow';
import { EmptyState } from '../components/EmptyState';
import { ErrorBox } from '../components/ErrorBox';
import { HiddenDue } from '../components/HiddenDue';
import { PageHeader } from '../components/Layout';
import { ScopeBanner } from '../components/ScopeBanner';
import { PageLoading } from '../components/Spinner';
import { useI18n } from '../i18n';
import { activeCourse, groupDue, hiddenItems, visibleItems } from '../lib/due';
import { mapDueList } from '../lib/dueMarks';
import { formatDateTime } from '../lib/time';
import { useCachedQuery } from '../lib/useCachedQuery';
import { useDueMark } from '../lib/useDueMark';

function courseOptions(items: readonly DueItem[]): Array<[number, string]> {
  const map = new Map<number, string>();
  for (const it of items) map.set(it.courseId, it.courseName);
  return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
}

function OtherCourses({ items, onMark }: { items: DueItem[]; onMark: DueMarker }) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <Card>
      <details className="disclosure">
        <summary>{t('due.otherGroup', { count: items.length })}</summary>
        <p className="muted small">
          {t('due.otherHint')} <Link to="/settings/courses">{t('due.manage')}</Link>
        </p>
        <ul className="due-list">
          {items.map((item) => (
            <DueRow key={item.key} item={item} onMark={onMark} />
          ))}
        </ul>
      </details>
    </Card>
  );
}

function DueFooter({ list }: { list: DueList }) {
  const { t, lang } = useI18n();
  const { checked, stale, checkedAt } = list.sweep;
  return (
    <div className="due-footer">
      <span>
        {checkedAt
          ? t('due.footer', { checked, time: formatDateTime(checkedAt, lang) })
          : t('due.footerNoTime', { checked })}
      </span>
      {stale > 0 && <span>{t('due.stale', { count: stale })}</span>}
      {list.truncated && <span>{t('due.truncated')}</span>}
    </div>
  );
}

const loadDue = (refresh: boolean) => getDue(14, refresh);

export function DuePage() {
  const { t } = useI18n();
  const due = useCachedQuery(loadDue);
  const [courseId, setCourseId] = useState<number | 'all'>('all');
  const filterId = useId();

  const onMark = useDueMark(due, mapDueList);

  const courses = useMemo(() => courseOptions(visibleItems(due.data?.items ?? [])), [due.data]);
  // a course whose last visible item was just hidden is no longer an option: show (and filter by) "all"
  const filter = activeCourse(courseId, due.data?.items ?? []);
  // keep the chosen course in step with what is shown, so clearing a hidden item cannot jump back to a gone filter
  useEffect(() => {
    if (due.data && filter !== courseId) setCourseId(filter);
  }, [due.data, filter, courseId]);
  const hidden = useMemo(
    () => hiddenItems([...(due.data?.items ?? []), ...(due.data?.otherCourses ?? [])], filter),
    [due.data, filter],
  );
  const { groups } = useMemo(() => groupDue(due.data?.items ?? [], filter, Date.now()), [due.data, filter]);

  return (
    <>
      <PageHeader title={t('due.title')} desc={t('due.window')} />
      <ScopeBanner />
      {due.loading && !due.data && <PageLoading label={t('common.loading')} busy={due.busyRetrying} />}
      {due.error != null && <ErrorBox error={due.error} onRetry={due.reload} />}
      {due.data && (
        <>
          <div className="toolbar">
            <div className="field field-inline">
              <label htmlFor={filterId} className="field-label">
                {t('due.course')}
              </label>
              <select
                id={filterId}
                className="input select"
                value={String(filter)}
                onChange={(e) => setCourseId(e.target.value === 'all' ? 'all' : Number(e.target.value))}
              >
                <option value="all">{t('due.allCourses')}</option>
                {courses.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
            {due.refreshing && <span className="muted small">{t('common.updating')}</span>}
          </div>

          {groups.length === 0 ? (
            <Card>
              <EmptyState>{t('due.empty')}</EmptyState>
            </Card>
          ) : (
            groups.map(({ group, items }) => (
              <Card
                key={group}
                title={t(`due.group.${group}`)}
                className={group === 'overdue' ? 'card-danger' : undefined}
              >
                <ul className="due-list">
                  {items.map((item) => (
                    <DueRow key={item.key} item={item} showCourse={filter === 'all'} onMark={onMark} />
                  ))}
                </ul>
              </Card>
            ))
          )}
          <OtherCourses items={visibleItems(due.data.otherCourses)} onMark={onMark} />
          <HiddenDue items={hidden} onMark={onMark} />
          <DueFooter list={due.data} />
        </>
      )}
    </>
  );
}
