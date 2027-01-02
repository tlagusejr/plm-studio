import React, { useCallback, useEffect, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import type { User } from '../../api/types';
import { Button, EmptyState, ErrorBanner, LoadingState } from '../../components/CarbonUI';
import { useSession } from '../../context/SessionContext';
import { authMessageLang, localizedAuthError, useI18n, type MessageKey } from '../../i18n/I18nContext';
import { AdminAuditPage } from './AdminAuditPage';
import { AdminCachePage } from './AdminCachePage';
import { AdminCodesPage } from './AdminCodesPage';
import { AdminMonitoringPage } from './AdminMonitoringPage';
import { AdminPermissionsPage } from './AdminPermissionsPage';
import { AdminNumberingPage } from './AdminNumberingPage';
import { AdminSettingsPage } from './AdminSettingsPage';
import { UsersPage } from './UsersPage';

const TABS: Array<{ to: string; labelKey: MessageKey }> = [
  { to: '/admin/users', labelKey: 'nav.admin.users' },
  { to: '/admin/audit', labelKey: 'nav.admin.audit' },
  { to: '/admin/monitoring', labelKey: 'nav.admin.monitoring' },
  { to: '/admin/cache', labelKey: 'nav.admin.cache' },
  { to: '/admin/codes', labelKey: 'nav.admin.codes' },
  { to: '/admin/settings', labelKey: 'nav.admin.settings' },
  { to: '/admin/permissions', labelKey: 'nav.admin.permissions' },
  { to: '/admin/numbering', labelKey: 'nav.admin.numbering' },
];

/**
 * 관리자 화면의 접근 확인과 탭. 지금 로그인한 사용자가 ADMIN이라고 확인된 뒤에만 아래 화면을 그린다.
 * 관리자 API는 아래 화면만 부르므로, 확인 전이나 ADMIN이 아닐 때는 요청이 나가지 않는다.
 */
export const AdminPage: React.FC<{ tab: 'users' | 'audit' | 'monitoring' | 'cache' | 'codes' | 'settings' | 'permissions' | 'numbering' }> = ({ tab }) => {
  const { currentUser, currentLogin, sessionEpoch, meError, refreshMe } = useSession();
  const { locale, t } = useI18n();
  // 로그인 이름이 다르면 아직 이전 사용자의 /me다.
  const me = currentUser?.login.toLowerCase() === currentLogin.toLowerCase() ? currentUser : null;
  const visit = `${sessionEpoch}:${currentLogin}:${tab}`;
  // 보는 중에 받은 403. 그때의 /me는 낡았으므로 새로 읽을 때까지 어느 탭에서도 믿지 않는다.
  // 새 /me가 ADMIN이어도 거절된 탭은 저절로 다시 부르지 않는다. 서버가 계속 거절하면 요청이 끝없이 되풀이된다.
  const [rejection, setRejection] = useState<{ me: User | null; visit: string } | null>(null);
  const deny = useCallback(() => {
    setRejection({ me, visit });
    // 메뉴와 프로젝트 목록도 바뀐 역할을 따르게 한다.
    refreshMe();
  }, [me, visit, refreshMe]);

  // 403을 받은 탭에서 다른 관리자 탭을 거쳐 최신 ADMIN 권한이 확인되면 이전 탭의 차단을 해제해 돌아올 때 다시 열리게 한다.
  useEffect(() => {
    if (
      rejection !== null &&
      rejection.visit !== visit &&
      me !== null &&
      rejection.me !== me &&
      me.systemRole === 'ADMIN'
    ) {
      setRejection(null);
    }
  }, [rejection, visit, me]);
  const rejected = rejection !== null && (rejection.visit === visit || (me !== null && rejection.me === me));
  const denied = rejected || (me !== null && me.systemRole !== 'ADMIN');

  let content: React.ReactNode;
  if (denied) {
    content = (
      <div data-testid="admin-denied">
        <EmptyState
          title={t('admin.deniedTitle')}
          action={
            <Link to="/dashboard" className="text-sm text-carbon-accent underline">
              {t('admin.goDashboard')}
            </Link>
          }
        />
      </div>
    );
  } else if (me) {
    content = (
      <>
        <nav aria-label={t('admin.tabsAriaLabel')} className="flex flex-wrap border-b border-carbon-hairline">
          {TABS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                `whitespace-nowrap px-3 sm:px-4 py-2.5 text-sm border-b-2 ${
                  isActive
                    ? 'border-carbon-accent text-carbon-ink font-semibold'
                    : 'border-transparent text-carbon-ink-muted hover:text-carbon-ink hover:bg-carbon-hover'
                }`
              }
            >
              {t(item.labelKey)}
            </NavLink>
          ))}
        </nav>
        {/* 탭 안쪽 업무 화면은 한국어로 남는다. */}
        <div lang="ko">
          {tab === 'users' ? (
            <UsersPage me={me} onForbidden={deny} />
          ) : tab === 'audit' ? (
            <AdminAuditPage key={visit} onForbidden={deny} />
          ) : tab === 'monitoring' ? (
            <AdminMonitoringPage onForbidden={deny} />
          ) : tab === 'codes' ? (
            <AdminCodesPage key={visit} onForbidden={deny} />
          ) : tab === 'settings' ? (
            <AdminSettingsPage key={visit} onForbidden={deny} />
          ) : tab === 'permissions' ? (
            <AdminPermissionsPage onForbidden={deny} />
          ) : tab === 'numbering' ? (
            <AdminNumberingPage key={visit} onForbidden={deny} />
          ) : (
            <AdminCachePage onForbidden={deny} />
          )}
        </div>
      </>
    );
  } else if (meError) {
    const shown = localizedAuthError(meError, t);
    content = (
      <div className="space-y-3">
        <div lang={shown === meError ? authMessageLang(meError.message) : undefined}>
          <ErrorBanner error={shown} messageLang={(message) => authMessageLang(message) ?? locale} />
        </div>
        <Button variant="tertiary" size="sm" onClick={refreshMe}>
          {t('admin.retry')}
        </Button>
      </div>
    );
  } else {
    content = <LoadingState label={t('admin.checkingUser')} />;
  }

  return (
    <div lang={locale} className="space-y-6" data-testid="admin-page">
      <div className="border-b border-carbon-hairline pb-4">
        <p className="text-xs text-carbon-ink-muted">{t('admin.eyebrow')}</p>
        <h1 className="text-xl font-semibold text-carbon-ink mt-0.5">{t('admin.title')}</h1>
      </div>
      {content}
    </div>
  );
};
