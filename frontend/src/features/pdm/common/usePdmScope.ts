import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { pdmApi } from '../../../api/pdm';
import type { PdmScope } from '../../../api/types';
import { useScopedQuery, type ScopedQuery } from '../../../hooks';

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
 * 사용자가 바뀌면 훅의 target key가 달라져 이전 사용자의 목록이 같은 렌더에서 사라진다.
 */
export function usePdmScope(): PdmScopeState {
  const [searchParams, setSearchParams] = useSearchParams();
  const query = useScopedQuery({
    scopeId: null,
    targetId: 'pdm-scopes',
    load: (ctx) => pdmApi.listScopes(ctx),
  });

  const scopes = useMemo(() => query.data?.items ?? [], [query.data]);
  const requested = searchParams.get('scope');
  const scope = useMemo(
    () => scopes.find((item) => item.id === requested) ?? scopes[0] ?? null,
    [scopes, requested],
  );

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
