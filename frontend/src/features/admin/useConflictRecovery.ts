import { useCallback, useState } from 'react';
import type { QueryStatus } from '../../hooks';
import { isStaleVersion } from '../pdm/common/pdmHelpers';

/** 조회 오류는 현재 요청에서 읽고, 응답이 편집 기준으로 부적합한 이유는 다음 시도까지 보관한다. */
export function useConflictRecovery<Fault extends string>() {
  const [wanted, setWanted] = useState(false);
  const [fault, setFault] = useState<Fault | null>(null);

  const request = () => {
    setFault(null);
    setWanted(true);
  };
  const finish = useCallback((failure: Fault | null = null) => {
    setWanted(false);
    setFault(failure);
  }, []);

  return { wanted, fault, request, finish, loading: (status: QueryStatus) => wanted && status !== 'error' };
}

/** `notSent`는 화면이 낡은 버전으로 확인해 보내지 않은 저장이다. 서버가 거절한 충돌과 똑같이 막고, 안내는 각 화면이 구별한다. */
export function submissionState(pending: boolean, loadingLatest: boolean, error: unknown, notSent: boolean) {
  const stale = notSent || isStaleVersion(error);
  return { stale, submitBlocked: pending || loadingLatest || stale };
}
