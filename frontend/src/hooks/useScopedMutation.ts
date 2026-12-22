import { useCallback, useEffect, useRef, useState } from 'react';
import { isAbortError, type RequestContext } from '../api/client';
import { useTargetKey, type TargetParts } from './targetKey';

export type MutationOutcome<R> =
  | { kind: 'applied'; result: R }
  | { kind: 'failed'; error: unknown }
  /** 응답을 받기 전에 사용자·범위·대상을 떠났거나(되돌아온 경우 포함) 화면이 사라졌다. 화면 상태를 바꾸면 안 된다. */
  | { kind: 'discarded' }
  /** 같은 대상의 앞선 쓰기가 끝나지 않아 보내지 않았다. */
  | { kind: 'busy' };

export interface ScopedMutation<I, R> {
  run: (input: I, baseVersion: number) => Promise<MutationOutcome<R>>;
  pending: boolean;
  /** 현재 대상의 마지막 쓰기 오류. 다른 대상의 오류는 보이지 않는다. */
  error: unknown;
  clearError: () => void;
}

export interface ScopedMutationOptions<I, R> extends TargetParts {
  /** baseVersion을 If-Match로 보낸다. 화면의 최신 버전으로 바꿔 보내지 않는다. */
  send: (input: I, baseVersion: number, ctx: RequestContext) => Promise<R>;
  /**
   * 요청한 대상을 떠난 뒤 이전 쓰기가 성공했고, 지금 같은 사용자·범위를 보고 있을 때만 불린다. 같은 대상으로 되돌아온 경우도 포함한다.
   * 범위 버전이 올랐으므로 현재 대상과 목록을 재조회한다. 이전 대상의 결과를 화면에 넣지 않는다.
   */
  onLateScopeChange?: () => void;
}

/** 사용자·범위·대상별 쓰기. 자동 재시도하지 않으며 늦은 결과로 다른 대상의 화면을 바꾸지 않는다. */
export function useScopedMutation<I, R>({ scopeId, targetId, send, onLateScopeChange }: ScopedMutationOptions<I, R>): ScopedMutation<I, R> {
  const { key, keyRef, scopeKeyRef, getRequestContext } = useTargetKey({ scopeId, targetId });
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null);
  const inFlightRef = useRef(new Set<string>());
  const mountedRef = useRef(false);
  const sendRef = useRef(send);
  const lateRef = useRef(onLateScopeChange);
  sendRef.current = send;
  lateRef.current = onLateScopeChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const run = useCallback(
    async (input: I, baseVersion: number): Promise<MutationOutcome<R>> => {
      const requestKey = keyRef.current;
      const requestScope = scopeKeyRef.current;
      if (inFlightRef.current.has(requestKey)) return { kind: 'busy' };
      inFlightRef.current.add(requestKey);
      setPendingKeys(new Set(inFlightRef.current));
      setFailure(null);
      const isCurrent = () => mountedRef.current && keyRef.current === requestKey;
      try {
        const result = await sendRef.current(input, baseVersion, getRequestContext());
        if (isCurrent()) return { kind: 'applied', result };
        if (mountedRef.current && scopeKeyRef.current === requestScope) lateRef.current?.();
        return { kind: 'discarded' };
      } catch (error) {
        if (!isCurrent() || isAbortError(error)) return { kind: 'discarded' };
        setFailure({ key: requestKey, error });
        return { kind: 'failed', error };
      } finally {
        inFlightRef.current.delete(requestKey);
        if (mountedRef.current) setPendingKeys(new Set(inFlightRef.current));
      }
    },
    [getRequestContext, keyRef, scopeKeyRef],
  );

  const clearError = useCallback(() => setFailure(null), []);
  return { run, pending: pendingKeys.has(key), error: failure?.key === key ? failure.error : null, clearError };
}
