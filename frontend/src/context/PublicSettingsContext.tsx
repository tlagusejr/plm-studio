import React, { createContext, useCallback, useContext, useState } from 'react';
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
  const { currentUser, currentLogin, meLoading } = useSession();
  const query = useScopedQuery({
    scopeId: null,
    targetId: 'public-settings',
    enabled: !meLoading && currentUser?.login.toLowerCase() === currentLogin.toLowerCase(),
    load: settingsApi.publicSettings,
  });
  const data = query.error ? null : query.data;
  const size = data?.UI_DEFAULT_PAGE_SIZE;
  const value = {
    banner: notice(data?.UI_NOTICE_BANNER, 300),
    uploadNotice: notice(data?.UPLOAD_POLICY_NOTICE),
    sessionNotice: notice(data?.SESSION_IDLE_NOTICE),
    pageSize: typeof size === 'number' && Number.isInteger(size) && size >= 10 && size <= 100 ? size : DEFAULT_SIZE,
    refresh: query.reload,
  };
  return <PublicSettingsContext.Provider value={value}>{children}</PublicSettingsContext.Provider>;
};

export const usePublicSettings = () => useContext(PublicSettingsContext);

/** 설정 조회가 늦어도 먼저 펼친 행은 유지한다. 다음 더 보기부터 새 건수를 쓴다. */
export function useVisibleRows() {
  const { pageSize } = usePublicSettings();
  const [expanded, setExpanded] = useState(0);
  const visibleCount = Math.max(pageSize, expanded);
  return {
    visibleCount,
    showMore: () => setExpanded(visibleCount + pageSize),
    reset: useCallback(() => setExpanded(0), []),
  };
}
