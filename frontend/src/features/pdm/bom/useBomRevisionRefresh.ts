import { createContext, useContext, useLayoutEffect, useRef, type MutableRefObject } from 'react';
import { useSession } from '../../../context/SessionContext';

export interface BomRefreshTarget {
  instance: symbol;
  scopeKey: string;
  reload: () => void;
}

// 범위별 작업 화면이 교체되어도 브라우저 한 곳에서만 현재 조회 대상을 보관한다.
export const BomRevisionRefresh = createContext<MutableRefObject<BomRefreshTarget | null> | null>(null);

export function useBomRevisionRefresh(scopeId: string, reload: (() => void) | null) {
  const current = useContext(BomRevisionRefresh);
  const instance = useRef(Symbol());
  const { sessionEpoch, currentLogin } = useSession();
  const scopeKey = JSON.stringify([sessionEpoch, currentLogin, scopeId]);
  useLayoutEffect(() => {
    if (!current || !reload) return;
    current.current = { instance: instance.current, scopeKey, reload };
    return () => { current.current = null; };
  }, [current, scopeKey, reload]);

  // 같은 인스턴스의 응답은 useScopedMutation이 처리한다. 재생성된 화면에는 결과를 전달하지 않는다.
  return () => {
    const target = current?.current;
    if (target && target.instance !== instance.current && target.scopeKey === scopeKey) target.reload();
  };
}
