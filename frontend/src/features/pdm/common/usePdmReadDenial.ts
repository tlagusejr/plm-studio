import { useEffect, useLayoutEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useSession } from '../../../context/SessionContext';
import { useEcnPageDenial } from '../change/ecnReadAccess';
import { useScopeOrigin } from './scopeOrigin';
import type { PdmScopeState } from './usePdmScope';

/**
 * 현재 범위의 읽기가 거절된 화면. ECN 화면과 같은 규칙으로 작업 영역 전체를 내리고 범위 목록을 다시 확인하며,
 * 사용자가 범위를 다시 읽어 새 범위 정보를 받은 뒤에만 다시 연다. 쓰기 거절과 일시적인 실패는 여기에 넣지 않는다.
 *
 * 거절된 범위가 목록에서 빠져 다른 범위가 자동으로 골라지면, 이전 선택을 주소에서 지울 때까지 `hidden`이다.
 * 그래서 이전 대상의 id를 다른 범위에 보내지 않는다. 주소가 가리킨 범위가 목록에 없어 다른 범위가 열릴 때도 같다.
 * 범위를 적지 않은 주소는 그대로 두고, 그 기록의 선택이 어느 범위에서 열렸는지만 기억한다. 검색어는 대상이 아니므로 남긴다.
 */
export function usePdmReadDenial(scopeState: PdmScopeState, selectionKeys: readonly string[]) {
  const { currentLogin, sessionEpoch } = useSession();
  const [params, setParams] = useSearchParams();
  const { origin, remember } = useScopeOrigin();
  const { scopeId } = scopeState;
  const session = JSON.stringify([currentLogin, sessionEpoch]);
  const denial = useEcnPageDenial(JSON.stringify([session, scopeId]), scopeState);
  const denied = denial.error !== null;

  const [lost, setLost] = useState<{ session: string; scopeId: string } | null>(null);
  useLayoutEffect(() => {
    if (denied && scopeId) setLost({ session, scopeId });
  }, [denied, scopeId, session]);

  const moved = lost !== null && lost.session === session && scopeId !== null && lost.scopeId !== scopeId;
  const requested = params.get('scope');
  const selected = selectionKeys.some((key) => key !== 'q' && params.has(key));
  const unscoped = !requested && selected;
  useLayoutEffect(() => {
    if (unscoped && scopeId) remember(scopeId);
  }, [unscoped, scopeId, remember]);

  const expected = requested || (unscoped ? origin : undefined);
  const astray = !!expected && scopeId !== null && expected !== scopeId;
  // 범위 목록을 다시 읽는 중이면 주소의 범위가 아직 나올 수 있으므로 선택을 지우지 않고 기다린다.
  const ready = scopeState.query.status === 'ready';
  // 거절된 범위를 다시 확인하는 동안 뒤로 가서 연 선택이 지금 범위의 것이면 그대로 둔다. 거절된 범위의 선택이 아니다.
  const stale = (astray || (moved && expected !== scopeId)) && selected;
  const clears = stale && (moved || ready);
  // 선택이 없어도 주소를 고칠 때까지 내린다. 그 전에 누른 목록은 옛 범위를 적은 주소로 옮겨 가 선택이 지워진다.
  const renames = astray && !selected && ready;
  const hidden = stale || renames;
  const settled = lost !== null && !hidden && !denied && scopeId !== null;
  useEffect(() => {
    if (settled) setLost(null);
    if (!clears && !renames) return;
    const next = new URLSearchParams(params);
    if (clears) for (const key of selectionKeys) if (key !== 'q') next.delete(key);
    next.set('scope', scopeId!);
    setParams(next, { replace: true });
  }, [clears, renames, settled, params, scopeId, selectionKeys, setParams]);

  return { ...denial, hidden };
}
