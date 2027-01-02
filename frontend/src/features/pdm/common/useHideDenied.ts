import { useRef } from 'react';
import type { ScopedQuery } from '../../../hooks';
import { isReadDenial } from '../change/ecnReadAccess';

/**
 * 나중의 읽기가 거절되면(401, 403) 앞서 받은 내용을 처음부터 읽지 못한 것처럼 감춘다. 일시적인 실패에는 그대로 둔다.
 *
 * 다시 읽는 동안이나 그 뒤의 일시적인 실패에도 되살리지 않고, 새로 읽어야 다시 보인다.
 */
export function useHideDenied<T>(query: ScopedQuery<T>): ScopedQuery<T> {
  const deniedRef = useRef<T | null>(null);
  if (isReadDenial(query.error)) deniedRef.current = query.data;
  if (query.data === null || query.data !== deniedRef.current) return query;
  return { ...query, data: null, status: query.status === 'refreshing' ? 'loading' : query.status };
}
