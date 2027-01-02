import { useCallback, useEffect, useRef } from 'react';
import type { RequestContext } from '../../../api/client';

/**
 * 화면이 다음 대상을 불러오느라 버튼 부품을 내린 뒤에 온 저장의 답을 [onLateScopeChange]로 알린다.
 *
 * 부품이 남아 있을 때는 useScopedMutation이 알리므로 여기서는 부르지 않는다. 사용자가 바뀌었으면 알리지 않는다.
 */
export function useLateAnswer(onLateScopeChange: (() => void) | undefined) {
  const lateRef = useRef(onLateScopeChange);
  const mountedRef = useRef(false);
  lateRef.current = onLateScopeChange;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  return useCallback(async <R>(answer: Promise<R>, ctx: RequestContext): Promise<R> => {
    const result = await answer;
    if (!mountedRef.current && !ctx.signal?.aborted) lateRef.current?.();
    return result;
  }, []);
}
