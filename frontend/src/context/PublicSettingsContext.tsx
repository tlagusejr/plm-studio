import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { settingsApi } from '../api/settings';
import { useScopedQuery } from '../hooks';
import { useSession } from './SessionContext';

const DEFAULT_SIZE = 20;
const PublicSettingsContext = createContext({
  banner: '',
  uploadNotice: '',
  sessionNotice: '',
  pageSize: DEFAULT_SIZE,
  refresh: (): void => {},
});

const notice = (value: unknown, limit = 1000) =>
  typeof value === 'string' && value.length <= limit && value.trim() ? value : '';

export const PublicSettingsProvider: React.FC<React.PropsWithChildren> = ({ children }) => {
  const { currentUser, currentLogin, sessionEpoch, meLoading } = useSession();
  const identity = currentUser?.login.toLowerCase() === currentLogin.toLowerCase()
    ? JSON.stringify([sessionEpoch, currentLogin, currentUser.id, currentUser.systemRole])
    : null;
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const targetId = JSON.stringify([identity, revision]);
  const [requested, setRequested] = useState<string | null>(null);

  // 새 탭에서 로그인명이 바뀌면 세션이 곧바로 사용자를 재확인한다. 다음 렌더에서도 확인된 경우에만 조회한다.
  useEffect(() => {
    if (!meLoading) setConfirmed(identity);
  }, [identity, meLoading]);
  // 같은 계정의 재확인 중에는 기존 조회를 유지하고, 그 사이 저장된 새 버전은 확인이 끝나면 읽는다.
  useEffect(() => {
    if (!meLoading && confirmed === identity) setRequested(targetId);
  }, [meLoading, confirmed, identity, targetId]);

  const query = useScopedQuery({
    scopeId: null,
    targetId,
    enabled: identity !== null && requested === targetId,
    load: settingsApi.publicSettings,
  });
  const data = meLoading || query.error ? null : query.data;
  const size = data?.UI_DEFAULT_PAGE_SIZE;
  const value = {
    banner: notice(data?.UI_NOTICE_BANNER, 300),
    uploadNotice: notice(data?.UPLOAD_POLICY_NOTICE),
    sessionNotice: notice(data?.SESSION_IDLE_NOTICE),
    pageSize: typeof size === 'number' && Number.isInteger(size) && size >= 10 && size <= 100 ? size : DEFAULT_SIZE,
    refresh,
  };
  return <PublicSettingsContext.Provider value={value}>{children}</PublicSettingsContext.Provider>;
};

export const usePublicSettings = () => useContext(PublicSettingsContext);

/** 설정 조회가 늦어도 먼저 펼친 행은 유지한다. 다음 더 보기부터 새 건수를 쓴다. */
export function useVisibleRows<T extends HTMLElement>() {
  const { pageSize } = usePublicSettings();
  const [expanded, setExpanded] = useState(0);
  const visibleCount = Math.max(pageSize, expanded);
  const listRef = useRef<T>(null);
  const pendingFocus = useRef<{ button: HTMLButtonElement; index: number } | null>(null);

  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    pendingFocus.current = null;
    if (!pending || pending.button.isConnected || document.activeElement !== document.body) return;
    const first = listRef.current?.children.item(pending.index);
    if (first instanceof HTMLElement) {
      first.focus({ preventScroll: true });
      first.scrollIntoView?.({ block: 'start', inline: 'nearest' });
    }
  }, [expanded]);

  return {
    listRef,
    visibleCount,
    showMore: (event: React.MouseEvent<HTMLButtonElement>) => {
      if (document.activeElement === event.currentTarget) {
        pendingFocus.current = { button: event.currentTarget, index: visibleCount };
      }
      setExpanded(visibleCount + pageSize);
    },
    reset: useCallback(() => setExpanded(0), []),
  };
}
