import { useT } from '../i18n';

/** Muted line under a loading indicator while a busy Moodle is waited out (useCachedQuery `busyRetrying`). */
function BusyHint() {
  const t = useT();
  return <p className="muted small">{t('common.moodleBusyRetrying')}</p>;
}

/** `busy`: Moodle is busy and the load is retried automatically; a hint line explains the longer wait. */
export function Spinner({ size = 20, label, busy }: { size?: number; label?: string; busy?: boolean }) {
  const icon = <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
  const spinner = label ? (
    <span role="status" className="spinner-wrap">
      {icon}
      <span className="sr-only">{label}</span>
    </span>
  ) : (
    icon
  );
  if (!busy) return spinner;
  return (
    <>
      {spinner}
      <BusyHint />
    </>
  );
}

export function PageLoading({ label, busy }: { label: string; busy?: boolean }) {
  return (
    <div className="page-loading">
      <Spinner size={24} label={label} />
      {busy && <BusyHint />}
    </div>
  );
}
