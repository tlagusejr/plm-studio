import { useLayoutEffect, useRef } from 'react';
import { ApiError } from '../../../api/client';
import { pdmApi } from '../../../api/pdm';
import type { BomSummary, BomUsageFilter, PdmPageResponse } from '../../../api/types';
import { useSession } from '../../../context/SessionContext';
import { useScopedQuery } from '../../../hooks';

/**
 * 목록이 마지막으로 알려 준 선택한 BOM의 소유자와 그때의 범위 버전. 상세는 이 값으로 소유자가 바뀐 것을 알아챈다.
 *
 * 서버는 이 조회에도 목록과 같은 범위 읽기 권한을 묻는다. 지금 선택한 BOM의 조회가 거절되면 목록이 거절된 것과 같이 알린다.
 *
 * 선택한 BOM이 다른 쪽에 있거나 검색에서 빠졌으면 같은 용도에서 그 BOM만 ID로 찾는다. 목록이 불러오는 중일 때는 앞서 안 값을 쓴다.
 */
export function useListedBomOwner({
  scopeId,
  bomId,
  usage,
  filtered,
  list,
  onReadDenied,
}: {
  scopeId: string;
  bomId: string | null;
  usage: BomUsageFilter;
  filtered: boolean;
  list: PdmPageResponse<BomSummary> | null;
  onReadDenied: () => void;
}): { id: string; version: number } | undefined {
  const { sessionEpoch, currentLogin } = useSession();
  const listed = list?.items.find((bom) => bom.id === bomId);
  // 전체를 담은 목록에 없으면 이 용도의 BOM이 아니다. 더 묻지 않는다.
  const elsewhere = !!bomId && !!list && !listed && (filtered || list.totalItems > list.items.length);
  const lookup = useScopedQuery<PdmPageResponse<BomSummary>>({
    scopeId,
    targetId: `boms:owner:${usage}:${bomId ?? ''}:${list?.scopeVersion ?? ''}`,
    enabled: elsewhere,
    load: (ctx) => pdmApi.listBomsPage(scopeId, usage, bomId!, 0, ctx),
  });
  const { error } = lookup;
  useLayoutEffect(() => {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) onReadDenied();
  }, [error, onReadDenied]);

  const key = JSON.stringify([sessionEpoch, currentLogin, scopeId, bomId]);
  const known = useRef<{ key: string; id: string; version: number } | null>(null);
  if (known.current?.key !== key) known.current = null;
  const source = listed ? list : lookup.data;
  const row = listed ?? lookup.data?.items.find((bom) => bom.id === bomId);
  if (row && source && source.scopeVersion >= (known.current?.version ?? 0)) {
    known.current = { key, id: row.ownerId, version: source.scopeVersion };
  }
  return known.current ?? undefined;
}
