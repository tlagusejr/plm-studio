import { useEffect, useState } from 'react';
import type { ScopedQuery } from '../../hooks';
import { isStaleVersion } from '../pdm/common/pdmHelpers';

export interface LatestProps {
  loadingLatest: boolean;
  latestError: unknown;
  onLoadLatest: () => void;
}

/** 목록만 갱신할 때는 편집 기준을 바꾸지 않는다. 실패하면 재시도할 때까지 충돌을 유지한다. */
export function useConflictRecovery(
  query: ScopedQuery<unknown>,
  clearError: () => void,
  applyLatest: () => void,
) {
  const [wanted, setWanted] = useState(false);
  useEffect(() => {
    if (!wanted || query.status !== 'ready') return;
    setWanted(false);
    applyLatest();
    clearError();
  }, [wanted, query.status, applyLatest, clearError]);

  const latestProps: LatestProps = {
    loadingLatest: wanted && query.status !== 'error',
    latestError: wanted ? query.error : null,
    onLoadLatest: () => {
      setWanted(true);
      void query.reload();
    },
  };
  const reset = () => {
    setWanted(false);
    clearError();
  };
  return { latestProps, reset };
}

export function submissionState(pending: boolean, loadingLatest: boolean, error: unknown) {
  const stale = isStaleVersion(error);
  return { stale, submitBlocked: pending || loadingLatest || stale };
}
