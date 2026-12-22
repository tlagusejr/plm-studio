import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useSession } from '../../../context/SessionContext';

/**
 * 로그인 사용자가 바뀌면 이전 사용자가 선택한 대상·검색어를 URL에서 지운다.
 * 범위(scope)는 남겨 두고, 새 사용자가 접근할 수 없으면 범위 목록이 첫 범위로 대체한다.
 */
export function useResetSelectionOnUserSwitch(keys: readonly string[]): void {
  const { currentLogin, sessionEpoch } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const identityRef = useRef(`${sessionEpoch}:${currentLogin}`);
  const keyList = keys.join('|');

  useEffect(() => {
    const identity = `${sessionEpoch}:${currentLogin}`;
    if (identityRef.current === identity) return;
    identityRef.current = identity;
    const next = new URLSearchParams(searchParams);
    let changed = false;
    for (const key of keyList.split('|')) {
      if (key && next.has(key)) {
        next.delete(key);
        changed = true;
      }
    }
    if (changed) setSearchParams(next, { replace: true });
    // searchParams는 매 렌더 새 객체일 수 있으므로 현재 값은 콜백 실행 시점의 것을 쓴다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentLogin, sessionEpoch, keyList]);
}
