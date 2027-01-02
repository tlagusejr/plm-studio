import { useEffect, useState } from 'react';
import { ApiError, type RequestContext } from '../../../api/client';
import { PDM_LIST_PAGE_SIZE } from '../../../api/pdm';
import type { PdmSliceResponse } from '../../../api/types';
import { useSession } from '../../../context/SessionContext';
import { useScopedQuery, type ScopedQuery } from '../../../hooks';

interface View {
  /** 사용자·범위·목록 종류. 달라지면 처음부터 다시 본다. */
  identity: string;
  /** 지금까지 연 묶음의 시작 위치. 첫 묶음은 빈 문자열이고 마지막 값이 지금 묶음이다. */
  starts: string[];
  /** 지금 따라가는 목록의 범위 버전. 아직 받지 못했으면 null이다. */
  version: number | null;
  /** 이동 단추가 필요한 목록인지. 불러오는 동안에도 단추와 초점을 지키는 데 쓴다. */
  multiple: boolean;
  changed: boolean;
}

export interface PdmSlicing {
  /** 보여 줄 위치. 아직 받지 못했거나, 비었거나, 읽을 권한이 없으면 null이다. 받지 못한 묶음은 range가 null이다. */
  info: { page: number; range: { from: number; to: number } | null; multiple: boolean } | null;
  loading: boolean;
  /** 그사이 범위가 바뀌어 처음으로 돌아왔다. */
  changed: boolean;
  hasNext: boolean;
  first: () => void;
  previous: () => void;
  next: () => void;
}

/**
 * 전체 건수를 세지 않는 목록을 한 묶음씩 본다. 다음 위치는 화면에 보이는 마지막 항목에서만 얻고, 이전 위치는 화면에만 기억한다.
 *
 * 위치는 같은 scopeVersion 안에서만 이어진다. 버전이 달라지면 섞지 않고 처음부터 다시 본다. 선택과 초안은 건드리지 않는다.
 */
export function usePdmSliceList<T>({
  scopeId,
  listId,
  startAfter,
  load,
}: {
  scopeId: string;
  listId: string;
  /** 이 항목 다음부터 보게 하는 값. */
  startAfter: (item: T) => string;
  load: (after: string, ctx: RequestContext) => Promise<PdmSliceResponse<T>>;
}): { query: ScopedQuery<PdmSliceResponse<T>>; slicing: PdmSlicing } {
  const { sessionEpoch, currentLogin } = useSession();
  const identity = JSON.stringify([sessionEpoch, currentLogin, scopeId, listId]);
  const initial: View = { identity, starts: [''], version: null, multiple: false, changed: false };
  const [stored, setView] = useState<View>(initial);
  const of = (view: View): View => (view.identity === identity ? view : initial);
  const view = of(stored);
  const index = view.starts.length - 1;
  const after = view.starts[index];

  const query = useScopedQuery<PdmSliceResponse<T>>({
    scopeId,
    targetId: `${listId}:after:${index}:${after}`,
    load: (ctx) => load(after, ctx),
  });
  const { data } = query;
  // 뒤 묶음이 앞과 이어지지 않는다. hasNext가 없으면 after를 모르는 서버의 전체 목록이라 위치를 말할 수 없다.
  const broken =
    data !== null && index > 0 && (data.scopeVersion !== view.version || data.hasNext === undefined || data.items.length === 0);

  const follow = (base: View): View => {
    if (!data) return base;
    if (broken) return { identity, starts: [''], version: data.scopeVersion, multiple: true, changed: true };
    return { ...base, version: data.scopeVersion, multiple: index > 0 || data.hasNext === true };
  };
  // 행을 그리는 바로 그 렌더에서 같은 응답의 위치와 단추를 쓴다.
  const live = follow(view);
  useEffect(() => {
    if (data) setView((prev) => follow(of(prev)));
    // of는 identity만 쓴다. broken과 index는 data를 받은 렌더의 값이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, identity]);

  const shown: ScopedQuery<PdmSliceResponse<T>> = broken ? { ...query, data: null, status: 'loading' } : query;
  const loading = shown.status === 'loading';
  const denied = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status);
  const count = shown.data?.items.length ?? null;
  const from = index * PDM_LIST_PAGE_SIZE + 1;
  const info =
    denied || live.version === null || count === 0
      ? null
      : { page: index, range: count === null ? null : { from, to: from + count - 1 }, multiple: live.multiple };
  const hasNext = shown.data?.hasNext === true;

  const move = (starts: string[]) => setView((prev) => ({ ...of(prev), starts, changed: false }));
  return {
    query: shown,
    slicing: {
      info,
      loading,
      changed: live.changed && !loading,
      hasNext,
      first: () => {
        if (!loading && index > 0) move(['']);
      },
      previous: () => {
        if (!loading && index > 0) move(view.starts.slice(0, -1));
      },
      next: () => {
        if (loading || !shown.data || !hasNext) return;
        move([...view.starts, startAfter(shown.data.items[shown.data.items.length - 1])]);
      },
    },
  };
}
