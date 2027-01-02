import { useEffect, useRef, useState } from 'react';
import { isAbortError, type ApiError, type RequestContext } from '../../../api/client';
import { useScopedQuery, type ScopedQuery } from '../../../hooks';
import { isReadDenied } from '../wbs/wbsConflict';
import { toBannerError } from './bannerError';

export interface ProjectQueryOptions<T> {
  projectId: string;
  targetId: string;
  enabled?: boolean;
  /**
   * 값이 바뀌면 이미 받은 data를 둔 채 다시 읽는다. 바뀐 값의 조회가 실패하면 이전 data가 남는다.
   * targetId와 함께 바뀌는 값은 넣지 않는다. 같은 조회를 두 번 보내게 된다.
   */
  reloadKey?: string | number;
  /** 다시 읽기가 거절되면(401, 403, 404) 이미 받은 data도 버린다. 일시적인 실패에는 켜도 data가 남는다. */
  dropDenied?: boolean;
  load: (ctx: RequestContext) => Promise<T>;
  /** 화면에 반영할 응답이 올 때마다 부른다. 취소됐거나 뒤의 조회에 밀린 응답은 알리지 않는다. */
  onLoaded?: (data: T) => void;
  /** 화면에 반영할 실패를 ErrorBanner에 넘길 값으로 알린다. */
  onFailed?: (error: ApiError | string) => void;
}

export interface ProjectQuery<T> extends ScopedQuery<T> {
  /** 처음 읽을 때와 다시 읽을 때 모두 true이다. */
  loading: boolean;
}

/** 프로젝트 탭의 조회. useScopedQuery에 버전에 따른 재조회와 응답 알림을 더한다. */
export function useProjectQuery<T>({
  projectId,
  targetId,
  enabled,
  reloadKey,
  dropDenied = false,
  load,
  onLoaded,
  onFailed,
}: ProjectQueryOptions<T>): ProjectQuery<T> {
  const callbacksRef = useRef({ onLoaded, onFailed });
  callbacksRef.current = { onLoaded, onFailed };

  const query = useScopedQuery<T>({
    scopeId: projectId,
    targetId,
    enabled,
    load: async (ctx) => {
      try {
        const data = await load(ctx);
        if (!ctx.signal?.aborted) callbacksRef.current.onLoaded?.(data);
        return data;
      } catch (err) {
        if (!ctx.signal?.aborted && !isAbortError(err)) callbacksRef.current.onFailed?.(toBannerError(err));
        throw err;
      }
    },
  });

  const { reload } = query;
  const loadedKeyRef = useRef(reloadKey);
  useEffect(() => {
    if (loadedKeyRef.current === reloadKey) return;
    loadedKeyRef.current = reloadKey;
    void reload();
  }, [reloadKey, reload]);

  // 거절된 뒤의 다시 읽기가 일시적으로 실패해도 되살아나지 않게, 버린 data를 기억한다.
  const [dropped, setDropped] = useState<T | null>(null);
  const denied = dropDenied && query.status === 'error' && isReadDenied(query.error);
  if (denied && query.data !== null && query.data !== dropped) setDropped(() => query.data);
  const data = denied || query.data === dropped ? null : query.data;

  return { ...query, data, loading: query.status === 'loading' || query.status === 'refreshing' };
}
