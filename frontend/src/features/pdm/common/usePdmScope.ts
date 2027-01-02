import { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { pdmApi } from '../../../api/pdm';
import type { PdmScope } from '../../../api/types';
import { useSession } from '../../../context/SessionContext';
import { useScopedQuery, type ScopedQuery } from '../../../hooks';
import { useScopeOrigin } from './scopeOrigin';

export const PDM_ENTITY_PARAMS = [
  'part',
  'revision',
  'bom',
  'bomRev',
  'doc',
  'docRev',
  'eco',
  'ecn',
  'ecr',
  'q',
] as const;

export interface PdmScopeState {
  query: ScopedQuery<{ items: PdmScope[] }>;
  scopes: PdmScope[];
  scope: PdmScope | null;
  scopeId: string | null;
  selectScope: (scopeId: string) => void;
  reloadScopes: () => Promise<void>;
}

/**
 * 접근 가능한 PDM 범위 목록을 공통 조회 훅으로 읽고 URL의 `scope` 파라미터로 선택을 유지한다.
 * URL에 `scope`가 없더라도 같은 사용자가 직전에 보던 범위가 새 목록에 남아 있으면 그대로 두어,
 * 앞선 코드의 범위가 추가될 때 편집 중이던 화면이 바뀌지 않게 한다.
 * 떠났던 화면으로 뒤로 가면 그 주소의 선택이 열렸던 범위가 먼저다. 목록에 없으면 usePdmReadDenial이 선택을 지운다.
 * 사용자가 바뀌면 훅의 target key와 세션 키가 달라져 이전 사용자의 목록과 선택이 같은 렌더에서 사라진다.
 */
export function usePdmScope(): PdmScopeState {
  const { sessionEpoch, currentLogin } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const query = useScopedQuery({
    scopeId: null,
    targetId: 'pdm-scopes',
    load: (ctx) => pdmApi.listScopes(ctx),
  });

  const sessionKey = `${sessionEpoch}:${currentLogin}`;
  const [lastScope, setLastScope] = useState<{ sessionKey: string; scopeId: string | null }>({
    sessionKey,
    scopeId: null,
  });
  const lastScopeId = lastScope.sessionKey === sessionKey ? lastScope.scopeId : null;

  const scopes = useMemo(() => query.data?.items ?? [], [query.data]);
  const requested = searchParams.get('scope');
  const { origin } = useScopeOrigin();
  const scope = useMemo(
    () =>
      scopes.find((item) => item.id === requested) ??
      (origin ? scopes.find((item) => item.id === origin) : undefined) ??
      (lastScopeId ? scopes.find((item) => item.id === lastScopeId) : undefined) ??
      scopes[0] ??
      null,
    [scopes, requested, origin, lastScopeId],
  );

  // 주소의 scope로 고른 범위는 기억하지 않는다. scope 없는 기록으로 뒤로 가거나 메뉴를 다시 열었을 때
  // 이전의 명시적 scope가 남지 않도록, fallback으로 보여 준 범위만 세션 안에서 유지한다.
  const nextScopeId = scope !== null && scope.id === requested ? lastScopeId : (scope?.id ?? null);
  if (lastScope.sessionKey !== sessionKey || lastScope.scopeId !== nextScopeId) {
    setLastScope({ sessionKey, scopeId: nextScopeId });
  }

  const selectScope = useCallback(
    (scopeId: string) => {
      const next = new URLSearchParams(searchParams);
      for (const key of PDM_ENTITY_PARAMS) next.delete(key);
      next.set('scope', scopeId);
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  return {
    query,
    scopes,
    scope,
    scopeId: scope?.id ?? null,
    selectScope,
    reloadScopes: query.reload,
  };
}

/** 범위 소유자인지, 편집·관리 역할인지 등 화면이 쓰는 파생 권한. */
export function pdmPermissions(scope: PdmScope | null, currentUserId: string | null | undefined) {
  const role = scope?.myRole ?? null;
  const isMember = role !== null;
  const canEdit = role === 'MANAGER' || role === 'EDITOR';
  const canManage = role === 'MANAGER';
  const isOwner = (ownerId: string | null | undefined) => !!ownerId && !!currentUserId && ownerId === currentUserId;
  const canEditDraft = (ownerId: string | null | undefined) => canEdit && isOwner(ownerId);
  const canChangeOwner = (ownerId: string | null | undefined) =>
    canManage || (scope?.ownerChangeRule !== 'MANAGER_ONLY' && canEditDraft(ownerId));
  return { role, isMember, canEdit, canManage, isOwner, canEditDraft, canChangeOwner };
}
