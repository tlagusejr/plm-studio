import React, { useCallback, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { Button, EmptyState, ErrorBanner, LoadingState } from '../../components/CarbonUI';
import { useSession } from '../../context/SessionContext';
import { AdminAuditPage } from './AdminAuditPage';
import { UsersPage } from './UsersPage';

const TABS = [
  { to: '/admin/users', label: '사용자' },
  { to: '/admin/audit', label: '변경 기록' },
];

/**
 * 관리자 화면의 접근 확인과 탭. 지금 로그인한 사용자가 ADMIN이라고 확인된 뒤에만 아래 화면을 그린다.
 * 관리자 API는 아래 화면만 부르므로, 확인 전이나 ADMIN이 아닐 때는 요청이 나가지 않는다.
 */
export const AdminPage: React.FC<{ tab: 'users' | 'audit' }> = ({ tab }) => {
  const { currentUser, currentLogin, sessionEpoch, meError, refreshMe } = useSession();
  // 보는 중에 403을 받은 방문. 사용자나 탭을 바꾸면 다시 확인한다.
  const visit = `${sessionEpoch}:${currentLogin}:${tab}`;
  const [deniedVisit, setDeniedVisit] = useState<string | null>(null);
  const deny = useCallback(() => {
    setDeniedVisit(visit);
    // 메뉴와 프로젝트 목록도 바뀐 역할을 따르게 한다.
    refreshMe();
  }, [visit, refreshMe]);

  // 로그인 이름이 다르면 아직 이전 사용자의 /me다.
  const me = currentUser?.login.toLowerCase() === currentLogin.toLowerCase() ? currentUser : null;
  const denied = deniedVisit === visit || (me !== null && me.systemRole !== 'ADMIN');

  let content: React.ReactNode;
  if (denied) {
    content = (
      <div data-testid="admin-denied">
        <EmptyState
          title="관리자만 볼 수 있습니다"
          action={
            <Link to="/dashboard" className="text-sm text-[#0f62fe] underline">
              대시보드로 가기
            </Link>
          }
        />
      </div>
    );
  } else if (me) {
    content = (
      <>
        <nav aria-label="관리자 화면" className="flex border-b border-[#e0e0e0]">
          {TABS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                `px-4 py-2.5 text-sm border-b-2 ${
                  isActive
                    ? 'border-[#0f62fe] text-[#161616] font-semibold'
                    : 'border-transparent text-[#525252] hover:text-[#161616] hover:bg-[#f4f4f4]'
                }`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        {tab === 'users' ? <UsersPage me={me} onForbidden={deny} /> : <AdminAuditPage onForbidden={deny} />}
      </>
    );
  } else if (meError) {
    content = (
      <div className="space-y-3">
        <ErrorBanner error={meError} />
        <Button variant="tertiary" size="sm" onClick={refreshMe}>
          다시 시도
        </Button>
      </div>
    );
  } else {
    content = <LoadingState label="사용자 정보를 확인하는 중입니다..." />;
  }

  return (
    <div className="space-y-6" data-testid="admin-page">
      <div className="border-b border-[#e0e0e0] pb-4">
        <p className="text-xs text-[#525252]">시스템 관리</p>
        <h1 className="text-xl font-semibold text-[#161616] mt-0.5">관리자</h1>
      </div>
      {content}
    </div>
  );
};
