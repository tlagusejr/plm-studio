import { useEffect } from 'react';
import { isForbidden } from '../../api/admin';

/** 조회나 저장이 403이면 부모에 알린다. 관리자 API의 403은 보는 중에 ADMIN이 아니게 됐다는 뜻이다. */
export function useForbidden(onForbidden: () => void, ...errors: unknown[]): void {
  const forbidden = errors.some(isForbidden);
  useEffect(() => {
    if (forbidden) onForbidden();
  }, [forbidden, onForbidden]);
}
