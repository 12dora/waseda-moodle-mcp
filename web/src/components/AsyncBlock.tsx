import type { ReactNode } from 'react';
import { useT } from '../i18n';
import type { AsyncState } from '../lib/useAsync';
import { ErrorBox } from './ErrorBox';
import { PageLoading } from './Spinner';

/** Loading spinner (with the busy-Moodle hint of a cached query), error with retry, then `children(data)` once loaded. */
export function AsyncBlock<T>({
  state,
  children,
}: {
  state: AsyncState<T> & { busyRetrying?: boolean };
  children: (data: T) => ReactNode;
}) {
  const t = useT();
  return (
    <>
      {state.loading && state.data === undefined && (
        <PageLoading label={t('common.loading')} busy={state.busyRetrying} />
      )}
      {state.error != null && <ErrorBox error={state.error} onRetry={state.reload} />}
      {state.data !== undefined && children(state.data)}
    </>
  );
}
