import { useCallback, useEffect, useRef, useState } from 'react';
import { isAbortError, type RequestContext } from '../api/client';
import { createLinkedAbortController } from '../api/dateUtils';
import { useTargetKey, type TargetParts } from './targetKey';

export type QueryStatus = 'idle' | 'loading' | 'refreshing' | 'ready' | 'error';

export interface ScopedQuery<T> {
  /** 현재 사용자·범위·대상의 데이터만 담는다. 대상이 바뀌면 같은 렌더에서 바로 null이 된다. */
  data: T | null;
  /** 마지막 조회의 오류. 재조회가 실패해도 이미 받은 data는 유지한다. */
  error: unknown;
  status: QueryStatus;
  /** 현재 대상을 다시 조회한다. 앞선 조회는 취소하고, 늦게 도착해도 버린다. */
  reload: () => Promise<void>;
}

export interface ScopedQueryOptions<T> extends TargetParts {
  /** false이면 요청하지 않고 idle로 둔다. */
  enabled?: boolean;
  load: (ctx: RequestContext) => Promise<T>;
}

interface State<T> {
  key: string | null;
  data: T | null;
  error: unknown;
  pending: boolean;
}

/**
 * 사용자·범위·대상별 조회. 응답은 요청 당시의 대상이 그대로이고 가장 마지막 요청일 때만 반영한다.
 *
 * 검색어나 고정 개정처럼 결과를 바꾸는 값은 모두 targetId에 넣는다. load 함수가 바뀌는 것만으로는 재조회하지 않는다.
 */
export function useScopedQuery<T>({ scopeId, targetId, enabled = true, load }: ScopedQueryOptions<T>): ScopedQuery<T> {
  const { key, keyRef, getRequestContext } = useTargetKey({ scopeId, targetId });
  const [state, setState] = useState<State<T>>({ key: null, data: null, error: null, pending: false });
  const loadRef = useRef(load);
  const sequenceRef = useRef(0);
  const cancelRef = useRef<(() => void) | null>(null);
  loadRef.current = load;

  const run = useCallback(async () => {
    cancelRef.current?.();
    const requestKey = keyRef.current;
    const sequence = ++sequenceRef.current;
    const base = getRequestContext();
    const { controller, cleanup } = createLinkedAbortController(base.signal);
    cancelRef.current = () => controller.abort();
    const isCurrent = () => sequenceRef.current === sequence && keyRef.current === requestKey;

    setState((prev) => ({ key: requestKey, data: prev.key === requestKey ? prev.data : null, error: null, pending: true }));
    try {
      const data = await loadRef.current({ demoUser: base.demoUser, signal: controller.signal });
      if (isCurrent()) setState({ key: requestKey, data, error: null, pending: false });
    } catch (error) {
      if (!isCurrent() || isAbortError(error)) return;
      setState((prev) => ({ ...prev, error, pending: false }));
    } finally {
      cleanup();
    }
  }, [getRequestContext, keyRef]);

  useEffect(() => {
    if (!enabled) return undefined;
    void run();
    return () => {
      // 대상 전환·비활성화·언마운트 뒤의 응답은 순번이 달라 반영되지 않는다.
      sequenceRef.current += 1;
      cancelRef.current?.();
      cancelRef.current = null;
    };
  }, [key, enabled, run]);

  const reload = useCallback(async () => {
    if (enabled) await run();
  }, [enabled, run]);

  const current = enabled && state.key === key ? state : null;
  const data = current?.data ?? null;
  const error = current?.error ?? null;
  const status: QueryStatus = !enabled
    ? 'idle'
    : !current || (current.pending && data === null)
      ? 'loading'
      : current.pending
        ? 'refreshing'
        : error !== null
          ? 'error'
          : 'ready';
  return { data, error, status, reload };
}
