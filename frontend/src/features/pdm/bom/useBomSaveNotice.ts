import { useLayoutEffect, useRef, useState } from 'react';
import { useSession } from '../../../context/SessionContext';

type Listener = (version: number) => void;

/** 지금 열려 있는 BOM 화면만 담는다. 화면이 닫히면 함께 지운다. */
const listeners = new Map<string, Set<Listener>>();

/**
 * 저장을 기다리다 떠난 BOM을 다시 연 화면에, 앞선 화면이 보낸 저장이 확정됐음을 알린다.
 * 같은 로그인·세션·범위·BOM에만 전달하고, 저장 내용이 아니라 확정된 범위 버전만 넘긴다.
 *
 * 돌려주는 함수는 저장을 보낼 때의 세션과 BOM에 묶여 있어, 그 사이 화면이 닫히거나 사용자가 바뀌어도 대상이 달라지지 않는다.
 * 저장한 화면 자신은 직접 처리하므로 부르지 않는다.
 */
export function useBomSaveNotice(scopeId: string, bomId: string, onSaved: Listener): Listener {
  const { sessionEpoch, currentLogin } = useSession();
  const key = JSON.stringify([sessionEpoch, currentLogin, scopeId, bomId]);
  const latest = useRef(onSaved);
  latest.current = onSaved;
  const [listener] = useState<Listener>(() => (version: number) => latest.current(version));

  useLayoutEffect(() => {
    const open = listeners.get(key) ?? new Set<Listener>();
    listeners.set(key, open.add(listener));
    return () => {
      open.delete(listener);
      if (open.size === 0 && listeners.get(key) === open) listeners.delete(key);
    };
  }, [key, listener]);

  return (version) => {
    for (const other of [...(listeners.get(key) ?? [])]) if (other !== listener) other(version);
  };
}
