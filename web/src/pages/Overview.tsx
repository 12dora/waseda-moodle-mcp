import { Link, useNavigate } from 'react-router';
import { getDue, getTimetable, getUpdates, listActions } from '../api/endpoints';
import type { Me } from '../api/types';
import { Button } from '../components/Button';
import { Card } from '../components/Card';
import { ClassLink } from '../components/ClassLink';
import { CopyField } from '../components/CopyField';
import { DueRow } from '../components/DueRow';
import { EmptyState } from '../components/EmptyState';
import { ErrorBox } from '../components/ErrorBox';
import { PageHeader } from '../components/Layout';
import { MailRow } from '../components/MailRow';
import { ScopeBanner } from '../components/ScopeBanner';
import { Spinner } from '../components/Spinner';
import { UpdatingNote } from '../components/UpdatingNote';
import { useI18n, useT } from '../i18n';
import { lastCheckedAt } from '../lib/connection';
import { notesText } from '../lib/dayNotes';
import { outstandingItems, visibleItems } from '../lib/due';
import { mapDueList } from '../lib/dueMarks';
import { PENDING_LIMIT, pendingCountText } from '../lib/pending';
import { formatDateTime } from '../lib/time';
import { todayJst } from '../lib/timetable';
import { useAsync } from '../lib/useAsync';
import { useCachedQuery } from '../lib/useCachedQuery';
import { useDueMark } from '../lib/useDueMark';
import { useConfig, useSession } from '../session';

/** MCP URL at hand; the per-client setup lives in Settings → AI clients. */
function ClientSection() {
  const t = useT();
  const { mcpUrl } = useConfig();
  return (
    <div className="conn-section">
      <div className="conn-head">
        <h3 className="conn-title">{t('overview.conn.client')}</h3>
        <Link to="/settings/connect">{t('overview.client.guide')}</Link>
      </div>
      <CopyField label={t('client.mcpUrl')} value={mcpUrl} />
    </div>
  );
}

function ConnectionCard({ me }: { me: Me }) {
  const { t, lang } = useI18n();
  const navigate = useNavigate();
  const cred = me.credential;
  const active = cred?.status === 'active';
  const checkedAt = cred ? lastCheckedAt(cred) : null;
  return (
    <Card title={t('overview.conn.title')}>
      <div className="conn-section">
        <div className="conn-head">
          <h3 className="conn-title">{t('overview.conn.moodle')}</h3>
          <span className={`badge ${active ? 'badge-ok' : 'badge-danger'}`}>
            {active ? t('overview.conn.active') : t('overview.conn.invalid')}
          </span>
        </div>
        {!cred && <p className="alert alert-error">{t('overview.conn.none')}</p>}
        {cred && !active && cred.lastError && <p className="alert alert-error">{cred.lastError}</p>}
        <dl className="kv">
          <dt>{t('overview.conn.account')}</dt>
          <dd>{me.user.fullname}</dd>
          {cred && (
            <>
              <dt>{t('overview.conn.via')}</dt>
              <dd>{t(`via.${cred.connectedVia}`)}</dd>
              <dt>{t('overview.conn.lastCheck')}</dt>
              <dd>{checkedAt ? formatDateTime(checkedAt, lang) : '—'}</dd>
            </>
          )}
        </dl>
        <Button variant={active ? 'secondary' : 'primary'} onClick={() => navigate('/connect')}>
          {t('overview.conn.reconnect')}
        </Button>
      </div>
      {me.mail && <MailRow info={me.mail} />}
      <ClientSection />
    </Card>
  );
}

const loadDue = (refresh: boolean) => getDue(14, refresh);

function UpcomingCard() {
  const t = useT();
  const due = useCachedQuery(loadDue);
  const onMark = useDueMark(due, mapDueList);
  const items = due.data ? outstandingItems(due.data.items) : [];
  return (
    <Card title={t('overview.due.title')} actions={<Link to="/due">{t('overview.due.viewAll')}</Link>}>
      {due.loading && !due.data && <Spinner label={t('common.loading')} busy={due.busyRetrying} />}
      {due.error != null && <ErrorBox error={due.error} onRetry={due.reload} />}
      {due.data && items.length === 0 && <EmptyState>{t('due.empty')}</EmptyState>}
      {items.length > 0 && (
        <ul className="due-list">
          {items.slice(0, 5).map((item) => (
            <DueRow key={item.key} item={item} onMark={onMark} />
          ))}
        </ul>
      )}
      {due.data && visibleItems(due.data.otherCourses).length > 0 && (
        <p className="muted small">
          {t('overview.due.other', { count: visibleItems(due.data.otherCourses).length })}{' '}
          <Link to="/settings/courses">{t('due.manage')}</Link>
        </p>
      )}
      <UpdatingNote show={due.refreshing} />
    </Card>
  );
}

function TodayCard() {
  const { t, lang } = useI18n();
  const today = useCachedQuery((refresh) => getTimetable(todayJst(), 1, refresh));
  const day = today.data?.days[0];
  const note = day ? notesText(day.notes, { t, lang }) : '';
  return (
    <Card title={t('overview.today.title')} actions={<Link to="/timetable">{t('nav.timetable')}</Link>}>
      {today.loading && <Spinner label={t('common.loading')} busy={today.busyRetrying} />}
      {today.error != null && <ErrorBox error={today.error} onRetry={today.reload} />}
      {note && <p className="tt-note">{note}</p>}
      {today.data && !day?.classes.length && <EmptyState>{t('overview.today.empty')}</EmptyState>}
      {day && day.classes.length > 0 && (
        <div className="stack tt-today">
          {day.classes.map((c) => (
            <ClassLink key={`${c.courseId}-${c.start}`} c={c} date={day.date} />
          ))}
        </div>
      )}
      <UpdatingNote show={today.refreshing} />
    </Card>
  );
}

function UpdatesCard() {
  const { t, lang } = useI18n();
  const updates = useCachedQuery((refresh) => getUpdates(7, refresh));
  const items = updates.data?.updates.slice(0, 5) ?? [];
  return (
    <Card title={t('overview.updates.title')}>
      {updates.loading && <Spinner label={t('common.loading')} busy={updates.busyRetrying} />}
      {updates.error != null && <ErrorBox error={updates.error} onRetry={updates.reload} />}
      {updates.data?.updates.length === 0 && <EmptyState>{t('overview.updates.empty')}</EmptyState>}
      {items.length > 0 && (
        <ul className="rows update-list">
          {items.map((u) => (
            <li key={`${u.cmid}-${u.at}`} className="row">
              <div className="row-main">
                <a href={u.url} target="_blank" rel="noopener noreferrer" className="due-name">
                  {u.name}
                </a>
                <div className="row-meta">
                  <span className={`badge ${u.change === 'new' ? 'badge-ok' : ''}`}>
                    {t(u.change === 'new' ? 'overview.updates.new' : 'overview.updates.updated')}
                  </span>
                  <span>{u.courseName}</span>
                  <time dateTime={u.at}>{formatDateTime(u.at, lang)}</time>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      <UpdatingNote show={updates.refreshing} />
    </Card>
  );
}

export function OverviewPage() {
  const t = useT();
  const { me } = useSession();
  const pending = useAsync(() => listActions('pending', PENDING_LIMIT));
  const count = pending.data?.length ?? 0;

  return (
    <>
      <PageHeader title={t('overview.title')} />
      <ScopeBanner />
      {count > 0 && (
        <div className="alert alert-info">
          <span>{t('overview.pending', { count: pendingCountText(count) })}</span>
          <Link to="/actions">{t('overview.review')}</Link>
        </div>
      )}
      <div className="grid-2">
        <ConnectionCard me={me} />
        <UpcomingCard />
        <TodayCard />
        <UpdatesCard />
      </div>
    </>
  );
}
