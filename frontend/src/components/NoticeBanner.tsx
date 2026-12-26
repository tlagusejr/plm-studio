import React, { createContext } from 'react';
import { Megaphone } from 'lucide-react';
import { settingsApi } from '../api/settings';
import { useSession } from '../context/SessionContext';
import { useScopedQuery } from '../hooks';
import { useI18n } from '../i18n/I18nContext';

export const NoticeRefreshContext = createContext<() => void>(() => {});

export const NoticeBanner: React.FC<React.PropsWithChildren> = ({ children }) => {
  const { currentUser, currentLogin, meLoading } = useSession();
  const { t } = useI18n();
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
          <strong className="shrink-0">{t('notice.label')}</strong>
          {/* 관리자가 입력한 글은 어느 언어인지 알 수 없다. 빈 lang은 화면 언어를 물려받지 않게 한다. */}
          <span lang="" className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{message}</span>
        </div>
      )}
      {children}
    </NoticeRefreshContext.Provider>
  );
};
