import { useEffect, useState } from 'react';
import { ApiError, type RequestContext } from '../../../api/client';
import type { PdmPageResponse } from '../../../api/types';
import { useSession } from '../../../context/SessionContext';
import { useScopedQuery, type ScopedQuery } from '../../../hooks';

/** 마지막으로 받은 쪽의 정보. 다음 쪽을 불러오는 동안에도 이동 단추를 그대로 두는 데 쓴다. */
type PageInfo = Pick<PdmPageResponse<unknown>, 'scopeVersion' | 'page' | 'size' | 'totalItems' | 'totalPages'>;

interface View {
  /** 사용자·범위·검색어. 달라지면 첫 쪽부터 다시 본다. */
  identity: string;
  page: number;
  info: PageInfo | null;
  changed: boolean;
}

/** 받은 쪽을 반영한 상태. 같은 응답을 다시 반영해도 결과가 같다. */
function follow(view: View, data: PdmPageResponse<unknown>): View {
  const { scopeVersion, page, size, totalItems, totalPages } = data;
  // 항목이 줄어 없어진 쪽이면 남은 마지막 쪽으로 옮긴다.
  const target = Math.min(page, Math.max(0, totalPages - 1));
  const moved = target !== view.page;
  const crossed = view.info !== null && view.info.page !== page && view.info.scopeVersion !== scopeVersion;
  return {
    identity: view.identity,
    page: target,
    info: { scopeVersion, page: target, size, totalItems, totalPages },
    changed: moved || crossed || (view.info?.page === page && view.changed),
  };
}

export interface PdmPaging {
  /** 볼 수 있는 쪽 정보. 아직 받지 못했거나 읽을 권한이 없으면 null이다. */
  info: PageInfo | null;
  loading: boolean;
  /** 이 쪽을 받지 못했다. 몇 번째 항목인지 말할 수 없다. */
  failed: boolean;
  /** 다른 쪽을 본 뒤 범위가 바뀌었다. 지금 쪽은 최신이지만 앞서 본 쪽과 이어지지 않을 수 있다. */
  changed: boolean;
  goTo: (page: number) => void;
}

/**
 * 서버가 나눠 주는 목록을 한 쪽씩 본다. 쪽을 이어 붙이지 않으므로 서로 다른 scopeVersion의 항목이 섞이지 않는다.
 *
 * 쪽 번호는 주소가 아니라 화면에만 둔다. 그래서 편집 중인 초안이 있어도 이동 확인 없이 목록만 바뀐다.
 * 늦은 응답과 이전 사용자의 응답은 useScopedQuery가 버린다.
 */
export function usePdmPagedList<T>({
  scopeId,
  listId,
  load,
}: {
  scopeId: string;
  /** 종류와 검색어. 쪽 번호는 넣지 않는다. */
  listId: string;
  load: (page: number, ctx: RequestContext) => Promise<PdmPageResponse<T>>;
}): { query: ScopedQuery<PdmPageResponse<T>>; paging: PdmPaging } {
  const { sessionEpoch, currentLogin } = useSession();
  const identity = JSON.stringify([sessionEpoch, currentLogin, scopeId, listId]);
  const [stored, setView] = useState<View>({ identity, page: 0, info: null, changed: false });
  const of = (view: View): View => (view.identity === identity ? view : { identity, page: 0, info: null, changed: false });
  const view = of(stored);

  const query = useScopedQuery<PdmPageResponse<T>>({
    scopeId,
    targetId: `${listId}:page:${view.page}`,
    load: (ctx) => load(view.page, ctx),
  });
  const { data } = query;

  // 행을 그리는 바로 그 렌더에서 같은 응답의 건수를 쓴다. 이전 건수로 없는 쪽을 열 수 있는 순간을 두지 않는다.
  const live = data ? follow(view, data) : view;
  useEffect(() => {
    if (!data) return;
    setView((prev) => {
      const base = of(prev);
      // 이 응답을 저장하기 전에 사용자가 다른 쪽으로 옮겼으면 되돌리지 않는다.
      return base.page === view.page ? follow(base, data) : prev;
    });
    // of는 identity만 쓰고, view.page는 data를 받은 렌더의 값이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, identity]);

  // 없어진 쪽의 빈 응답을 "등록된 항목이 없음"으로 보이지 않게 마지막 쪽을 받을 때까지 불러오는 중으로 둔다.
  const shown: ScopedQuery<PdmPageResponse<T>> = live.page !== view.page ? { ...query, data: null, status: 'loading' } : query;
  const loading = shown.status === 'loading';
  const denied = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status);
  // 다른 쪽을 불러오다 실패해도 번호는 지금 요청한 쪽이다.
  const info = denied || !live.info ? null : { ...live.info, page: live.page };

  const goTo = (page: number) => {
    if (loading || !info || page < 0 || page >= info.totalPages || page === view.page) return;
    setView({ ...live, page, changed: false });
  };

  return { query: shown, paging: { info, loading, failed: shown.data === null && !loading, changed: live.changed && !loading, goTo } };
}
