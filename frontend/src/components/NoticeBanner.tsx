import React, { createContext } from 'react';
import { Megaphone } from 'lucide-react';
import { settingsApi } from '../api/settings';
import { useSession } from '../context/SessionContext';
import { useScopedQuery } from '../hooks';

export const NoticeRefreshContext = createContext<() => void>(() => {});

export const NoticeBanner: React.FC<React.PropsWithChildren> = ({ children }) => {
  const { currentUser, currentLogin, meLoading } = useSession();
  const notice = useScopedQuery({
    scopeId: null,
    targetId: 'public-settings',
    enabled: !meLoading && currentUser?.login.toLowerCase() === currentLogin.toLowerCase(),
    load: settingsApi.publicSettings,
  });
  const message = notice.error ? null : notice.data?.UI_NOTICE_BANNER;

  return (
    <NoticeRefreshContext.Provider value={notice.reload}>
      {typeof message === 'string' && message.trim() && (
        <div role="status" data-testid="notice-banner" className="flex items-start gap-3 border-l-4 border-[#0f62fe] bg-[#edf5ff] p-4 text-sm text-[#161616]">
          <Megaphone className="h-5 w-5 shrink-0 text-[#0f62fe]" aria-hidden="true" />
          <strong className="shrink-0">공지</strong>
          <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{message}</span>
        </div>
      )}
      {children}
    </NoticeRefreshContext.Provider>
  );
};
